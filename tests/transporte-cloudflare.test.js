import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { readPublic } from './cliente.js'
import { loadWorker } from './worker.js'

// Browser adapter against the real gateway (worker/src/sfu.js) with a simulated
// SFU API. Each client runs in its own context like a tab; requests pass through
// JSON as they would over the network.
const { pasta } = await loadWorker()
const { operar, novoEstado, catalogo } = await import(join(pasta, 'sfu.mjs'))

const estado = c => JSON.parse(JSON.stringify(c.t.estado()))
const viaNetwork = x => x === undefined ? undefined : JSON.parse(JSON.stringify(x))
const mids = sdp => [...String(sdp).matchAll(/^a=mid:(\d+) (audio|video)$/gm)].map(m => [m[1], m[2]])

// ---------- simulated SFU API ----------
// Respond as https://developers.cloudflare.com/realtime/sfu/api/ documents:
// publish returns answer; subscribe returns offer with
// requiresImmediateRenegotiation and subscriber mids; close answers an offer.
function createCloudflare() {
  const cf = { chamadas: [], sessoes: new Map(), seq: 0, emVoo: new Map(), maxEmVoo: 0, vazias: new Set() }
  cf.chamar = async (metodo, caminho, corpo) => {
    cf.chamadas.push({ metodo, caminho, corpo })
    // Creating a session does not mutate an existing session.
    const sid = caminho === '/sessions/new' ? `nova-${cf.chamadas.length}` : caminho.split('/')[2]
    // One session never receives two simultaneous mutations.
    const n = (cf.emVoo.get(sid) ?? 0) + 1
    cf.emVoo.set(sid, n)
    cf.maxEmVoo = Math.max(cf.maxEmVoo, n)
    await new Promise(r => setImmediate(r))
    cf.emVoo.set(sid, n - 1)
    const ok = json => ({ status: 200, ok: true, json })
    if (caminho === '/sessions/new') {
      const id = `sessao${String(++cf.seq).padStart(26, '0')}`
      cf.sessoes.set(id, { proximoMid: 50, pubs: new Map() })
      return { status: 201, ok: true, json: { sessionId: id } }
    }
    const s = cf.sessoes.get(sid)
    if (caminho.endsWith('/tracks/new') && corpo.sessionDescription) {
      for (const t of corpo.tracks) s.pubs.set(t.trackName, t.mid)
      return ok({ requiresImmediateRenegotiation: false, sessionDescription: { type: 'answer', sdp: 'a=rtpmap:111 opus/48000/2' },
        tracks: corpo.tracks.map(t => ({ trackName: t.trackName, mid: t.mid })) })
    }
    if (caminho.endsWith('/tracks/new')) {
      const tracks = corpo.tracks.map(t => {
        if (!cf.sessoes.get(t.sessionId)?.pubs.has(t.trackName)) return { ...t, errorCode: 'not_found_track_error' }
        if (cf.vazias.delete(t.trackName)) return { ...t, errorCode: 'empty_track_error' }
        return { ...t, mid: String(s.proximoMid++) }
      })
      const tipo = nome => /mic|audio/.test(nome) ? 'audio' : 'video'
      const novos = tracks.filter(t => t.mid).map(t => `a=mid:${t.mid} ${tipo(t.trackName)}`).join('\n')
      return ok({ requiresImmediateRenegotiation: true, sessionDescription: { type: 'offer', sdp: `a=rtpmap:111 opus/48000/2\n${novos}` }, tracks })
    }
    if (caminho.endsWith('/renegotiate')) return ok({})
    if (caminho.endsWith('/tracks/close')) {
      for (const [nome, mid] of s.pubs) if (corpo.tracks.some(t => t.mid === mid)) s.pubs.delete(nome)
      return ok({ requiresImmediateRenegotiation: false, tracks: corpo.tracks.map(t => ({ mid: t.mid })),
        ...(corpo.sessionDescription && { sessionDescription: { type: 'answer', sdp: 'v=0' } }) })
    }
    return { status: 404, ok: false, json: { errorCode: 'not_found' } }
  }
  return cf
}

// ---------- room: state the DO would store, and catalog broadcast ----------
function createRoom() {
  const cf = createCloudflare()
  const sala = { cf, clientes: new Map(), est: novoEstado('sfu', 'chamada-1'), eventos: [] }
  sala.contexto = id => ({
    autor: { id, exp: Math.floor(Date.now() / 1000) + 600 },
    presentes: new Set(sala.clientes.keys()),
    carregar: async () => structuredClone(sala.est),
    salvar: async e => { sala.est = structuredClone(e) },
    api: cf.chamar,
    registrar: (evento, fields) => sala.eventos.push({ evento, ...fields }),
    difundir: e => { for (const c of sala.clientes.values()) c.t.atualizarCatalogo(viaNetwork({ versao: e.versao, fontes: catalogo(e) })) },
    agora: () => Date.now(),
    orcamento: { autorizar: async p => ({ ok: true, refs: (p.reservas ?? []).map(r => r.ref) }), liberar: async () => 0 },
  })
  sala.ocioso = async () => {
    for (let i = 0; i < 5; i++) await Promise.all([...sala.clientes.values()].map(c => c.t.ocioso()))
  }
  return sala
}

// ---------- simulated browser ----------
let trackSeq = 0
const track = (kind, nome = kind) => ({ id: `${nome}-${++trackSeq}`, kind, eventos: [],
  dispatchEvent(e) { this.eventos.push(e.type) } })

class Transceiver {
  constructor(track, direction, streams) {
    Object.assign(this, { mid: null, direction, streams, stopped: false })
    this.sender = { track, trocas: 0, params: { encodings: [{}] },
      async replaceTrack(t) { this.track = t; this.trocas++ },
      getParameters() { return structuredClone(this.params) }, async setParameters(p) { this.params = p } }
    this.receiver = { track: direction === 'recvonly' ? track : null }
  }
  stop() { this.stopped = true; this.direction = 'stopped' }
}

function createPC(registry) {
  return class PC {
    constructor(cfg) {
      Object.assign(this, { cfg, trs: [], proximoMid: 0, signalingState: 'stable', iceGatheringState: 'complete',
        connectionState: 'new', iceConnectionState: 'new', localDescription: null, remoteDescription: null })
      registry.push(this)
    }
    addTransceiver(t, { direction, streams }) { const tr = new Transceiver(t, direction, streams); this.trs.push(tr); return tr }
    getTransceivers() { return this.trs }
    async createOffer() { return { type: 'offer', sdp: 'a=rtpmap:111 opus/48000/2' } }
    async createAnswer() { return { type: 'answer', sdp: 'a=rtpmap:111 opus/48000/2' } }
    addEventListener(nome, fn) { (this.ouvintes ??= []).push([nome, fn]) }
    removeEventListener(nome, fn) { this.ouvintes = (this.ouvintes ?? []).filter(o => o[1] !== fn) }
    // The first completed exchange connects one tick later, like ICE.
    conectar() {
      if (this.connectionState !== 'new') return
      this.connectionState = 'connecting'
      setImmediate(() => {
        this.connectionState = 'connected'
        for (const [nome, fn] of this.ouvintes ?? []) if (nome === 'connectionstatechange') fn()
        this.onconnectionstatechange?.()
      })
    }
    async setLocalDescription(d) {
      if (d.type === 'rollback') { this.signalingState = 'stable'; return }
      if (d.type === 'offer') {
        for (const t of this.trs) if (t.mid === null && !t.stopped) t.mid = String(this.proximoMid++)
        this.signalingState = 'have-local-offer'
      } else { this.signalingState = 'stable'; this.conectar() }
      this.localDescription = { type: d.type, sdp: d.sdp }
    }
    async setRemoteDescription(d) {
      this.remoteDescription = d
      if (d.type === 'answer') { this.signalingState = 'stable'; this.conectar(); return }
      this.signalingState = 'have-remote-offer'
      for (const [mid, kind] of mids(d.sdp)) {
        if (this.trs.some(t => t.mid === mid)) continue
        const tr = new Transceiver(track(kind, `recebida-${mid}`), 'recvonly', [])
        tr.mid = mid
        this.trs.push(tr)
        this.ontrack?.({ track: tr.receiver.track, transceiver: tr, streams: [{ id: 'id-que-o-sfu-inventou' }] })
      }
    }
    async getStats() {
      const st = new Map()
      for (const t of this.trs) if (t.mid !== null && !t.stopped)
        st.set(t.mid, t.direction === 'sendonly' ? { type: 'outbound-rtp', mid: t.mid, bytesSent: 1000 * (+t.mid + 1) }
          : { type: 'inbound-rtp', mid: t.mid, bytesReceived: 500 })
      return st
    }
    close() { this.connectionState = 'closed' }
  }
}

function cliente(sala, id, { relay = false } = {}) {
  const pcs = [], timers = [], intervals = []
  const ctx = { RTCPeerConnection: createPC(pcs), setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {},
    setInterval: (fn, ms) => intervals.push({ fn, ms }), clearInterval() {}, Event: class { constructor(type) { this.type = type } }, structuredClone }
  for (const nome of ['transporte.js', 'fontes.js', 'transporte-mesh.js', 'transporte-cloudflare.js'])
    runInNewContext(readPublic(nome), ctx)
  const fontes = runInNewContext('disgalmFontes.criarRegistro()', ctx)
  fontes.definirDono(id)
  const c = { id, pcs, timers, fontes, recebidas: [], saidas: [], eventos: [], pedidos: [], logs: [], pessoas: new Set() }
  const app = {
    meuId: () => id, nome: () => null, ice: () => [{ urls: 'stun:stun.cloudflare.com:3478' }], soRelay: () => relay,
    sinalizar() {}, sinalizacaoAberta: () => true, fontes,
    log: (...a) => c.logs.push(a.join(' ')), telemetria: (evento, fields) => c.eventos.push({ evento, ...fields }),
    pessoaConectando: pid => c.pessoas.add(pid), pessoaDesconectando: (pid, conexao) => c.saidas.push([pid, conexao.pc.connectionState]),
    pessoaDesconectada: pid => c.pessoas.delete(pid), pessoaReconectada() {},
    trackRecebida: (dono, t, stream) => c.recebidas.push({ dono, kind: t.kind, stream: stream.id, track: t }),
    conexaoMudou() {}, amostrar: async () => {}, relayUsado() {},
  }
  const api = async (op, corpo) => {
    c.pedidos.push({ op, ...viaNetwork(corpo) })
    const r = await operar(sala.contexto(id), op, viaNetwork(corpo))
    if (r.status >= 400) throw Object.assign(new Error(r.corpo.erro), { status: r.status })
    return viaNetwork(r.corpo)
  }
  Object.assign(c, { intervals, app, PC: ctx.RTCPeerConnection })
  c.t = ctx.criarTransporteCloudflare(app, { api })
  c.pc = () => pcs.at(-1)
  // Capture in room format: mic, screen with audio, camera.
  c.mic = () => fontes.abrir('mic', track('audio', 'mic'), { id: `voz-${id}` })
  c.tela = () => {
    const stream = { id: `tela-${id}-${trackSeq}` }, tela = fontes.novaTela()
    return [fontes.abrir('tela-video', track('video', 'tela'), stream, { tela }), fontes.abrir('tela-audio', track('audio', 'som'), stream, { tela })]
  }
  c.camera = () => fontes.abrir('camera', track('video', 'cam'), { id: `cam-${id}-${trackSeq}` })
  // Join as welcome specifies: existing people and catalog.
  c.entrar = () => {
    const presentes = [...sala.clientes.keys()].map(p => ({ id: p, nome: p }))
    for (const outro of sala.clientes.values()) outro.t.pessoaEntrou(id, id)
    sala.clientes.set(id, c)
    c.t.entrar(presentes)
    c.t.atualizarCatalogo(viaNetwork({ versao: sala.est.versao, fontes: catalogo(sala.est) }))
  }
  return c
}

const publications = cf => cf.chamadas.filter(c => c.caminho.endsWith('/tracks/new') && c.corpo.sessionDescription)

test('adapter satisfies the contract and requires the gateway API', () => {
  const sala = createRoom()
  cliente(sala, 'aaaa0001').entrar()
  const { t } = sala.clientes.get('aaaa0001')
  assert.equal(t.nome, 'sfu')
  assert.equal(t.pares.size, 0)
  const ctx = {}
  for (const nome of ['transporte.js', 'fontes.js', 'transporte-mesh.js', 'transporte-cloudflare.js']) runInNewContext(readPublic(nome), ctx)
  assert.throws(() => runInNewContext('criarTransporteCloudflare({})', ctx), /sala sem os ganchos/)
})

test('2 → 4 clients: each source is published once and everyone receives the publisher’s stream', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001')
  const mic = a.mic()
  const [video, som] = a.tela()
  a.entrar()
  await sala.ocioso()
  // One publish call for three sources, offer with stereo Opus.
  assert.equal(publications(sala.cf).length, 1)
  assert.deepEqual(publications(sala.cf)[0].corpo.tracks.map(t => t.trackName), ['aaaa0001_mic-1', 'aaaa0001_tela-2_video', 'aaaa0001_tela-2_audio'])
  assert.match(publications(sala.cf)[0].corpo.sessionDescription.sdp, /stereo=1;sprop-stereo=1;maxaveragebitrate=128000/)
  assert.match(a.pc().remoteDescription.sdp, /stereo=1/)
  assert.deepEqual(a.pc().trs.map(t => [t.direction, t.mid]), [['sendonly', '0'], ['sendonly', '1'], ['sendonly', '2']])

  for (const id of ['bbbb0002', 'cccc0003', 'dddd0004']) { cliente(sala, id).entrar(); await sala.ocioso() }
  // More people do not cause republishing: A's upload does not grow with the room.
  assert.equal(publications(sala.cf).length, 1)
  assert.equal(a.pcs.length, 1)
  for (const id of ['bbbb0002', 'cccc0003', 'dddd0004']) {
    const c = sala.clientes.get(id)
    assert.equal(c.pcs.length, 1, id)
    assert.deepEqual(c.recebidas.map(r => [r.dono, r.kind, r.stream]).sort(), [
      ['aaaa0001', 'audio', mic.stream.id], ['aaaa0001', 'audio', som.stream.id], ['aaaa0001', 'video', video.stream.id]].sort(), id)
    assert.deepEqual([...c.pessoas].sort(), [...sala.clientes.keys()].filter(p => p !== id).sort())
    // SFU offers and the client answers via /renegotiate, with stereo in the answer.
    const reneg = c.pedidos.filter(p => p.op === 'renegociar')
    assert.equal(reneg.length, 1)
    assert.match(reneg[0].sdp.sdp, /stereo=1/)
  }
  // Nobody subscribes to themselves or requests an SFU locator.
  for (const c of sala.clientes.values())
    for (const p of c.pedidos) {
      assert.ok(!p.alvos?.some(x => x.dono === c.id))
      if (p.op !== 'sessao') assert.equal(p.sessao, estado(c).sessao)
    }
  assert.equal(sala.cf.maxEmVoo, 1)
})

test('publishing, stopping and replacing 20 times leaves no publication, subscription or track', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.mic()
  a.entrar(); b.entrar()
  await sala.ocioso()
  for (let i = 0; i < 20; i++) {
    const cam = a.camera()
    a.t.publicar(cam)
    await sala.ocioso()
    const nova = track('video', 'cam-nova')
    await a.t.substituir(cam, nova)
    a.fontes.substituir(cam, nova)
    a.t.parar(cam)
    a.fontes.fechar(cam)
    await sala.ocioso()
  }
  assert.deepEqual(estado(a).publicadas, ['mic-1'])
  assert.deepEqual(estado(b).assinadas.map(s => s.fonte), ['mic-1'])
  assert.deepEqual(catalogo(sala.est).map(f => f.fonte), ['mic-1'])
  // One connection, and no live camera transceiver on either side.
  assert.equal(a.pcs.length, 1)
  assert.equal(b.pcs.length, 1)
  assert.equal(a.pc().trs.filter(t => !t.stopped).length, 1)
  assert.equal(b.pc().trs.filter(t => !t.stopped).length, 1)
  // Each received camera was ended for the room (no ghost frame).
  const cams = b.recebidas.filter(r => r.kind === 'video')
  assert.equal(cams.length, 20)
  assert.ok(cams.every(r => r.track.eventos.includes('ended')))
  // substituir does not renegotiate.
  assert.equal(a.pedidos.filter(p => p.op === 'publicar').length, 21)
  assert.equal(a.pc().trs.filter(t => t.sender.trocas === 1).length, 20)
  // Every published camera was closed in SFU on both sides.
  assert.equal(sala.cf.chamadas.filter(c => c.caminho.endsWith('/tracks/close')).length, 40)
  assert.deepEqual(Object.values(sala.est.sessoes).map(s => Object.keys(s.mids).length).sort(), [1, 1])
  assert.equal(sala.cf.maxEmVoo, 1)
})

test('simultaneous camera and screen pass through the queue without concurrent session mutation', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.mic(); a.entrar(); b.entrar()
  const cam = a.camera(), [video, som] = a.tela()
  a.t.publicar(cam); a.t.publicar(video); a.t.publicar(som)
  // B enables the camera at the same time.
  const camB = b.camera()
  b.t.publicar(camB)
  await sala.ocioso()
  assert.equal(sala.cf.maxEmVoo, 1)
  assert.deepEqual(estado(a).publicadas.sort(), ['camera-2', 'mic-1', 'tela-3/audio', 'tela-3/video'])
  assert.deepEqual(estado(b).assinadas.map(s => s.fonte).sort(), ['camera-2', 'mic-1', 'tela-3/audio', 'tela-3/video'])
  assert.deepEqual(estado(a).assinadas.map(s => s.fonte), ['camera-1'])
  assert.equal(new Set(estado(b).assinadas.map(s => s.mid)).size, 4)
})

test('a late joiner receives existing publications; exit cleans subscriptions', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.mic(); a.tela()
  a.entrar(); b.entrar()
  await sala.ocioso()
  const d = cliente(sala, 'dddd0004')
  d.entrar()
  await sala.ocioso()
  assert.equal(d.recebidas.length, 3)
  assert.equal(publications(sala.cf).length, 1)
  // A leaves permanently: remaining peers lose that person and subscriptions.
  sala.clientes.delete('aaaa0001')
  for (const c of sala.clientes.values()) c.t.pessoaSaiu('aaaa0001', { volta: false })
  const est = structuredClone(sala.est)
  for (const [k, p] of Object.entries(est.pubs)) if (p.dono === 'aaaa0001') delete est.pubs[k]
  est.versao++
  sala.est = est
  for (const c of sala.clientes.values()) c.t.atualizarCatalogo(viaNetwork({ versao: est.versao, fontes: catalogo(est) }))
  await sala.ocioso()
  for (const c of [b, d]) {
    assert.deepEqual(estado(c).assinadas, [])
    assert.ok(c.recebidas.every(r => r.track.eventos.includes('ended')))
    assert.deepEqual(c.saidas.map(s => s[0]), ['aaaa0001'])
  }
})

test('resumable outage tears down nothing; old catalog is ignored', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.mic(); a.entrar(); b.entrar()
  await sala.ocioso()
  assert.equal(b.t.pessoaSaiu('aaaa0001', { volta: true }), false)
  assert.equal(b.t.pessoaVoltou('aaaa0001', 'aaaa0001'), false)
  b.t.atualizarCatalogo({ versao: 1, fontes: [] })
  await sala.ocioso()
  assert.deepEqual(estado(b).assinadas.map(s => s.fonte), ['mic-1'])
})

test('subscription to a source without packets retries a few times', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  sala.cf.vazias.add('aaaa0001_mic-1')
  a.mic(); a.entrar(); b.entrar()
  await sala.ocioso()
  assert.deepEqual(estado(b).assinadas, [])
  const falha = b.eventos.find(e => e.evento === 'sfu_assinou')
  assert.deepEqual([falha.ok, falha.erro], [false, 'empty_track_error'])
  assert.equal(b.timers.length, 1)
  b.timers.shift().fn()
  await sala.ocioso()
  assert.deepEqual(estado(b).assinadas.map(s => s.fonte), ['mic-1'])
})

test('API failure on publish rolls back the offer and the queue continues', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001')
  a.entrar()
  await sala.ocioso()
  const chamar = sala.cf.chamar
  sala.cf.chamar = async (m, caminho, corpo) => caminho.endsWith('/tracks/new')
    ? { status: 406, ok: false, json: { errorCode: 'invalid_session_description' } } : chamar(m, caminho, corpo)
  const cam = a.camera()
  a.t.publicar(cam)
  await sala.ocioso()
  assert.equal(a.pc().signalingState, 'stable')
  assert.ok(a.pc().trs.every(t => t.stopped))
  assert.ok(a.eventos.some(e => e.evento === 'sfu_erro' && e.op === 'publicar' && e.status === 502))
  sala.cf.chamar = chamar
  a.t.publicar(cam)
  await sala.ocioso()
  assert.deepEqual(estado(a).publicadas, ['camera-1'])
})

test('forced relay applies to the SFU connection; usage reports bytes per source without names', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001', { relay: true }), b = cliente(sala, 'bbbb0002')
  a.mic(); a.tela()
  a.entrar(); b.entrar()
  await sala.ocioso()
  assert.equal(a.pc().cfg.iceTransportPolicy, 'relay')
  assert.equal(b.pc().cfg.iceTransportPolicy, 'all')
  assert.equal(a.pc().cfg.bundlePolicy, 'max-bundle')
  // One copy regardless of viewer count.
  assert.deepEqual(JSON.parse(JSON.stringify(a.t.planejarEnvio({ kbpsTela: 4000, orcamentoKbps: 3000, telas: 2 }))),
    { copias: 1, kbpsPorCopia: 3000, kbpsPorTela: 1500 })
  // Sample and report.
  a.t.parar(a.fontes.porId('tela-2/video'))
  await sala.ocioso()
  a.t.relatarUso(); b.t.relatarUso()
  const envio = a.eventos.filter(e => e.evento === 'sfu_bytes')
  assert.deepEqual(envio.map(e => [e.fonte, e.direcao, e.bytes]),
    [['tela-2/video', 'envio', 2000], ['mic-1', 'envio', 1000], ['tela-2/audio', 'envio', 3000]])
  const recebe = b.eventos.filter(e => e.evento === 'sfu_bytes')
  assert.equal(recebe.length, 3)
  assert.ok(recebe.every(e => e.direcao === 'recebe' && e.dono === 'aaaa0001' && e.bytes === 500))
  for (const e of [...a.eventos, ...b.eventos]) assert.ok(!('nome' in e) && !JSON.stringify(e).includes('segredo'))
})

test('exit closes the connection and announces each person’s departure', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.mic(); a.entrar(); b.entrar()
  await sala.ocioso()
  b.t.sair()
  assert.equal(b.pc().connectionState, 'closed')
  assert.deepEqual(b.saidas.map(s => s[0]), ['aaaa0001'])
  assert.deepEqual(estado(b), { sessao: null, versao: 0, publicadas: [], assinadas: [], conexao: null, transceivers: 0 })
})

test('renewed TURN credential: only SFU relay connections rebuild the session', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001', { relay: true }), b = cliente(sala, 'bbbb0002')
  a.mic(); a.entrar(); b.entrar()
  await sala.ocioso()
  for (const [c, tipo] of [[a, 'relay'], [b, 'host']]) {
    const pc = c.pc()
    pc.getConfiguration = () => ({ ...pc.cfg })
    pc.setConfiguration = cfg => { pc.cfg = cfg }
    pc.getStats = async () => new Map([['p', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'l' }],
      ['l', { type: 'local-candidate', candidateType: tipo }]])
  }
  const novo = [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u2', credential: 'c2' }]
  const sessionA = estado(a).sessao
  assert.equal(await b.t.atualizarIce(novo), 0)
  assert.equal(b.pc().cfg.iceServers[0].username, 'u2')
  assert.equal(await a.t.atualizarIce(novo), 1)
  await sala.ocioso()
  // New session, old one closed, source republished and B still receiving.
  assert.equal(a.pcs.length, 2)
  assert.notEqual(estado(a).sessao, sessionA)
  assert.ok(a.pedidos.some(p => p.op === 'encerrar' && p.sessao === sessionA))
  assert.deepEqual(estado(a).publicadas, ['mic-1'])
  assert.deepEqual(estado(b).assinadas.map(s => s.fonte), ['mic-1'])
})

test('send limits set before publishing to SFU apply as soon as publication completes', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001')
  const mic = a.mic()
  a.entrar()
  await a.t.aplicarEnvio(f =>
    f.tipo === 'mic' ? { audio: true, maxBitrate: 48000, networkPriority: 'high' }
    : f.tipo === 'tela-video' ? { maxBitrate: 12000000, maxFramerate: 60, degradacao: 'maintain-resolution', scalabilityMode: 'L1T2' }
    : null)
  const [video] = a.tela()
  a.t.publicar(video)
  await sala.ocioso()
  const trMic = a.pc().trs.find(t => t.sender.track === mic.track)
  const trVid = a.pc().trs.find(t => t.sender.track === video.track)
  assert.equal(trMic.sender.params.encodings[0].maxBitrate, 48000)
  assert.equal(trMic.sender.params.encodings[0].networkPriority, 'high')
  assert.equal(trVid.sender.params.encodings[0].maxBitrate, 12000000)
  assert.equal(trVid.sender.params.encodings[0].maxFramerate, 60)
  assert.equal(trVid.sender.params.encodings[0].scalabilityMode, 'L1T2')
  assert.equal(trVid.sender.params.degradationPreference, 'maintain-resolution')
})

test('SFU samples locally every 2 s and drains a short subscription exactly once on exit', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  a.camera(); a.entrar(); b.entrar()
  await sala.ocioso()
  const pedidos = b.pedidos.length
  assert.equal(b.t.pares.size, 0)
  const tick = b.intervals[0]
  assert.equal(tick.ms, 2000)
  let reads = 0, samples = 0
  const pc = b.pc(), getStats = pc.getStats.bind(pc)
  pc.getStats = () => { reads++; return getStats() }
  b.app.amostrar = (id, p, prev, snapshot) => {
    assert.equal(p, pc)
    assert.equal(id, 'sfu')
    assert.equal(snapshot.midias.get('50').dono, a.id)
    assert.equal(snapshot.relatorio.get('50').bytesReceived, 500)
    samples++
  }
  await tick.fn()
  assert.equal(samples, 1)
  assert.equal(reads, 1)
  assert.equal(b.pedidos.length, pedidos)
  pc.getStats = async () => new Map([['in', { type: 'inbound-rtp', mid: '50', bytesReceived: 701 }]])
  await b.t.sair()
  await b.t.sair()
  assert.deepEqual(b.eventos.filter(e => e.evento === 'sfu_bytes').map(e => e.bytes), [701])
})

for (const failure of ['setRemoteDescription', 'createAnswer', 'renegociar']) {
  test(`SFU rebuilds after ${failure} fails and releases the failed session's reservations`, async () => {
    const sala = createRoom(), refs = new Set()
    const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
    const contexto = sala.contexto
    sala.contexto = id => ({ ...contexto(id), orcamento: {
      async autorizar({ reservas = [] }) {
        for (const r of reservas) refs.add(r.ref)
        return { ok: true, refs: reservas.map(r => r.ref) }
      },
      async liberar({ prefixo }) {
        if (prefixo) for (const ref of refs) if (ref.startsWith(prefixo)) refs.delete(ref)
      },
    } })
    if (failure === 'renegociar') {
      const call = sala.cf.chamar
      sala.cf.chamar = async (...args) => {
        if (!args[1].endsWith('/renegotiate')) return call(...args)
        sala.cf.chamar = call
        return { ok: false, status: 500, json: { errorCode: 'failed' } }
      }
    } else {
      const proto = b.PC.prototype, original = proto[failure]
      proto[failure] = async () => { proto[failure] = original; throw new Error(failure) }
    }
    a.camera(); a.entrar(); b.entrar()
    await sala.ocioso()
    const old = b.pedidos.find(r => r.op === 'assinar').sessao
    assert.equal(b.pcs[0].connectionState, 'closed')
    assert.equal(sala.est.sessoes[old], undefined)
    const current = estado(b)
    assert.notEqual(current.sessao, old)
    assert.equal(current.assinadas.length, 1)
    assert.equal(sala.est.sessoes[current.sessao].pend, null)
    assert.deepEqual([...refs], [`sfu:${current.sessao}:${a.id}/camera-1`])
    assert.equal(b.recebidas.at(-1).track.eventos.length, 0)
    if (failure !== 'setRemoteDescription') assert.deepEqual(b.recebidas[0].track.eventos, ['ended'])
  })
}

test('persistent SFU answer failure stops after three rebuilds without a catalog feedback loop', async () => {
  const sala = createRoom()
  const a = cliente(sala, 'aaaa0001'), b = cliente(sala, 'bbbb0002')
  b.PC.prototype.createAnswer = async () => { throw new Error('invalid offer') }
  a.camera(); a.entrar(); b.entrar()
  for (let n = 0; n < 3; n++) await sala.ocioso()
  assert.equal(b.pcs.length, 4)
  assert.equal(estado(b).sessao, null)
  assert.deepEqual(estado(b).assinadas, [])
  assert.ok(Object.values(sala.est.sessoes).every(s => s.dono === a.id))
})
