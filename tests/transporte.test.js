import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readPublic } from './cliente.js'

// Objects from the page context have different prototypes; compare only data.
const plain = x => JSON.parse(JSON.stringify(x))
const track = (id, kind = 'audio') => ({ id, kind })
const stream = id => ({ id })

class Sender {
  constructor(track, stream) { Object.assign(this, { track, stream, trocas: [], params: { encodings: [{}] } }) }
  async replaceTrack(t) { this.trocas.push(t); this.track = t }
  getParameters() { return structuredClone(this.params) }
  async setParameters(p) { this.params = p }
}

class PC {
  constructor(cfg) {
    Object.assign(this, { cfg, senders: [], connectionState: 'new', iceConnectionState: 'new',
                          signalingState: 'stable', localDescription: null, remoteDescription: null })
    PC.criadas.push(this)
  }
  createDataChannel(nome, opcoes) { this.canal = { nome, opcoes }; return { readyState: 'connecting' } }
  addTrack(t, s) { const sd = new Sender(t, s); this.senders.push(sd); return sd }
  removeTrack(sd) { sd.track = null }
  getSenders() { return this.senders }
  async getStats() { return new Map([['r', { id: 'r', type: 'transport' }]]) }
  close() { this.connectionState = 'closed' }
  restartIce() {}
  async createOffer() { return { type: 'offer', sdp: 'a=rtpmap:111 opus/48000/2' } }
  async createAnswer() { return { type: 'answer', sdp: '' } }
  async setLocalDescription(d) { this.localDescription = d; this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable' }
  async setRemoteDescription(d) { this.remoteDescription = d; this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable' }
}

function fixture({ eu = 'aaaa0001' } = {}) {
  PC.criadas = []
  const ctx = { RTCPeerConnection: PC, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, structuredClone }
  for (const nome of ['transporte.js', 'fontes.js', 'transporte-mesh.js']) runInNewContext(readPublic(nome), ctx)
  const fontes = runInNewContext('disgalmFontes.criarRegistro()', ctx)
  const chamadas = [], sinais = [], logs = [], eventos = []
  const nomes = new Map()
  const registrar = nome => (...a) => chamadas.push([nome, ...a])
  const app = {
    meuId: () => eu, nome: id => nomes.get(id), ice: () => [], soRelay: () => false,
    sinalizar: (para, data) => sinais.push({ para, data }), sinalizacaoAberta: () => true,
    fontes, log: (...a) => logs.push(a.join(' ')), telemetria: (evento, fields) => eventos.push({ evento, ...fields }),
    pessoaConectando: (id, nome) => { nomes.set(id, nome); chamadas.push(['conectando', id, nome]) },
    pessoaDesconectando: registrar('desconectando'), pessoaDesconectada: registrar('desconectada'),
    pessoaReconectada: registrar('reconectada'), trackRecebida: registrar('track'),
    conexaoMudou: registrar('conexaoMudou'), amostrar: async () => {}, relayUsado: registrar('relay'),
  }
  const t = ctx.criarTransporteMesh(app)
  return { ctx, t, app, fontes, chamadas, sinais, logs, eventos }
}

test('contract lists methods and rejects an incomplete transport', () => {
  const { ctx, t } = fixture()
  const { METODOS, validar } = ctx.disgalmTransporte
  for (const m of ['entrar', 'sair', 'publicar', 'substituir', 'parar', 'assinar', 'stats'])
    assert.ok(METODOS.includes(m), m)
  for (const m of METODOS) assert.equal(typeof t[m], 'function', m)
  assert.equal(validar(t), t)
  const parcial = { nome: 'parcial', entrar() {}, sair() {}, publicar() {} }
  assert.throws(() => validar(parcial), /transporte parcial sem pessoaEntrou, .*substituir.*stats/)
})

test('transport rejects a room without hooks', () => {
  const { ctx, app } = fixture()
  const { fontes, trackRecebida, ...withoutSome } = app
  assert.throws(() => ctx.criarTransporteMesh(withoutSome), /sala sem os ganchos trackRecebida, fontes/)
})

test('a new connection receives published sources, voice first, and telemetry channel id 0', () => {
  const f = fixture()
  const tela = stream('tela'), id = f.fontes.novaTela()
  f.fontes.abrir('camera', track('cam', 'video'), stream('cam'))
  f.fontes.abrir('tela-video', track('tv', 'video'), tela, { tela: id })
  f.fontes.abrir('tela-audio', track('ta'), tela, { tela: id })
  f.fontes.abrir('mic', track('mic'), stream('voz'))
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const [pc] = PC.criadas
  assert.deepEqual(pc.senders.map(s => s.track.id), ['mic', 'tv', 'ta', 'cam'])
  assert.deepEqual(pc.senders.map(s => s.stream.id), ['voz', 'tela', 'tela', 'cam'])
  assert.deepEqual(plain(pc.canal), { nome: 'telemetria', opcoes: { negotiated: true, id: 0 } })
  assert.equal(pc.cfg.iceTransportPolicy, 'all')
  const criado = f.eventos.find(e => e.evento === 'par_criado')
  assert.deepEqual({ ...criado, evento: undefined }, { evento: undefined, par: 'bbbb0002', polite: true, soRelay: false,
    enviaCam: true, enviaTelas: 1, enviaMic: true })
  assert.deepEqual(f.chamadas[0], ['conectando', 'bbbb0002', 'B'])
})

test('publish, replace and stop affect only the requested source across connections', async () => {
  const f = fixture()
  const mic = f.fontes.abrir('mic', track('mic'), stream('voz'))
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }, { id: 'cccc0003', nome: 'C' }])
  const cam = f.fontes.abrir('camera', track('cam', 'video'), stream('cam'))
  f.t.publicar(cam)
  for (const pc of PC.criadas) assert.deepEqual(pc.senders.map(s => s.track.id), ['mic', 'cam'])

  const nova = track('mic2')
  await f.t.substituir(mic, nova)
  f.fontes.substituir(mic, nova)
  for (const pc of PC.criadas) {
    assert.deepEqual(pc.senders[0].trocas, [nova])
    assert.deepEqual(pc.senders[1].trocas, [])
  }

  f.t.parar(cam)
  for (const pc of PC.criadas) assert.deepEqual(pc.senders.map(s => s.track?.id ?? null), ['mic2', null])
})

for (const rollbackFails of [false, true]) test('partial mic switch restores voice and allows retry, rollback fails: ' + rollbackFails, async () => {
  const { t, fontes } = fixture()
  const original = track('original'), rejected = track('rejected'), retry = track('retry')
  const mic = fontes.abrir('mic', original, stream('voz'))
  t.entrar([{ id: 'b', nome: 'B' }, { id: 'c', nome: 'C' }])
  const [b, c] = PC.criadas.map(pc => pc.senders[0])
  if (rollbackFails) b.replaceTrack = async function (next) {
    if (next === original) throw Error('rollback')
    this.track = next
  }
  c.replaceTrack = async function (next) {
    if (next === rejected) {
      assert.equal(b.track, rejected)
      throw Error('second sender')
    }
    this.track = next
  }
  const sent = () => [...t.pares.values()].map(p => p.pc.senders[0].track)
  await assert.rejects(t.substituir(mic, rejected), /second sender/)
  assert.deepEqual(sent(), [original, original])
  await t.substituir(mic, retry)
  assert.deepEqual(sent(), [retry, retry])
})

test('mesh budget divides by copy and screen; limits follow source type', async () => {
  const f = fixture()
  assert.deepEqual(plain(f.t.planejarEnvio({ kbpsTela: 4000, telas: 1 })), { copias: 1, kbpsPorCopia: 4000, kbpsPorTela: 4000 })
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }, { id: 'cccc0003', nome: 'C' }, { id: 'dddd0004', nome: 'D' }])
  assert.deepEqual(plain(f.t.planejarEnvio({ kbpsTela: 4000, orcamentoKbps: 6000, telas: 2 })),
    { copias: 3, kbpsPorCopia: 2000, kbpsPorTela: 1000 })
  assert.equal(f.t.planejarEnvio({ kbpsTela: 1500, orcamentoKbps: 60000, telas: 1 }).kbpsPorCopia, 1500)

  const id = f.fontes.novaTela()
  f.t.publicar(f.fontes.abrir('tela-video', track('tv', 'video'), stream('t'), { tela: id }))
  f.t.publicar(f.fontes.abrir('camera', track('cam', 'video'), stream('c')))
  f.t.publicar(f.fontes.abrir('tela-audio', track('ta'), stream('t'), { tela: id }))
  await f.t.aplicarEnvio(fonte => fonte.tipo === 'camera' ? { maxBitrate: 800000, maxFramerate: 30 }
    : { maxBitrate: 1000000, maxFramerate: 60, degradacao: 'maintain-resolution' })
  const [tv, cam, ta] = PC.criadas[0].senders
  assert.deepEqual(tv.params, { encodings: [{ maxBitrate: 1000000, maxFramerate: 60 }], degradationPreference: 'maintain-resolution' })
  assert.deepEqual(cam.params, { encodings: [{ maxBitrate: 800000, maxFramerate: 30 }] })
  assert.deepEqual(ta.params, { encodings: [{}] })      // audio does not receive video limits
})

test('transport messages carry connection id; subscribe returns false without a path', async () => {
  const f = fixture({ eu: 'zzzz0009' })                  // impolite with B: offers first
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const [pc] = PC.criadas
  await pc.onnegotiationneeded()
  const oferta = f.sinais.find(s => s.data.description)
  assert.equal(oferta.para, 'bbbb0002')
  assert.equal(oferta.data.de, f.t.pares.get('bbbb0002').conexao)
  assert.match(oferta.data.description.sdp, /stereo=1;sprop-stereo=1;maxaveragebitrate=128000;useinbandfec=1/)
  assert.equal(f.t.assinar('bbbb0002', 'tela-1/video'), true)
  assert.equal(f.t.assinar('cccc0003', 'mic-1'), false)
})

test('room lifecycle: a disconnect keeps media alive; exit closes all and notifies before and after', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }, { id: 'cccc0003', nome: 'C' }])
  f.t.pares.get('bbbb0002').pc.connectionState = 'connected'
  assert.equal(f.t.pessoaSaiu('bbbb0002', { volta: true }), false)
  assert.equal(f.t.pessoaSaiu('cccc0003', { volta: true }), true)
  assert.deepEqual(f.chamadas.filter(c => c[0] !== 'conectando').map(c => c.slice(0, 2)),
    [['desconectando', 'cccc0003'], ['desconectada', 'cccc0003']])

  f.t.relatarUso()
  assert.deepEqual(f.chamadas.filter(c => c[0] === 'relay').map(c => c[1]), ['bbbb0002'])
  const stats = await f.t.stats()
  assert.deepEqual(plain(stats.map(s => s.pessoa)), ['bbbb0002'])
  assert.equal(stats[0].relatorio.get('r').type, 'transport')

  const pc = f.t.pares.get('bbbb0002').pc
  f.t.sair()
  assert.equal(pc.connectionState, 'closed')
  assert.equal(f.t.pares.size, 0)
})

test('pessoaVoltou recreates only when media is dead', () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const vivo = f.t.pares.get('bbbb0002')
  assert.equal(f.t.pessoaVoltou('bbbb0002', 'B'), false)
  assert.equal(f.t.pares.get('bbbb0002'), vivo)
  vivo.pc.connectionState = 'failed'
  assert.equal(f.t.pessoaVoltou('bbbb0002', 'B'), true)
  assert.notEqual(f.t.pares.get('bbbb0002'), vivo)
})

test('an offer from a new remote instance recreates the connection and notifies the room', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  await f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })
  await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'offer', sdp: '' } })
  assert.equal(f.t.pares.get('bbbb0002').remota, 'nova')
  assert.ok(f.chamadas.some(c => c[0] === 'reconectada' && c[1] === 'bbbb0002'))
  assert.equal(f.sinais.at(-1).data.description.type, 'answer')
})

// After an outage, one side resends an offer pending on its live connection
// while the other has already recreated its own.
test('an answer from a recreated remote connection recreates ours instead of leaving the offer pending', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  await f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })
  const orphan = f.t.pares.get('bbbb0002')
  await orphan.pc.onnegotiationneeded()
  f.t.pessoaVoltou('bbbb0002', 'B')
  assert.equal(f.sinais.at(-1).data.description.type, 'offer')

  await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'answer', sdp: '' } })
  const fresh = f.t.pares.get('bbbb0002')
  assert.notEqual(fresh, orphan)
  assert.equal(orphan.pc.connectionState, 'closed')
  assert.equal(fresh.pc.remoteDescription, null)
  assert.equal(fresh.remota, null)
  assert.equal(f.eventos.some(e => e.evento === 'resposta_ignorada'), false)
  assert.ok(f.chamadas.some(c => c[0] === 'reconectada' && c[1] === 'bbbb0002'))
})

test('an ignored offer or stray candidate from the replaced connection does not block the new one', async () => {
  const f = fixture({ eu: 'cccc0003' })
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const p = f.t.pares.get('bbbb0002')
  assert.equal(p.polite, false)
  await p.pc.onnegotiationneeded()
  await f.t.receberSinal('bbbb0002', { de: 'velha', candidate: { candidate: 'x' } })
  await f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })
  assert.equal(p.pc.remoteDescription, null)
  assert.equal(p.remota, null)

  await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'answer', sdp: '' } })
  assert.equal(f.t.pares.get('bbbb0002'), p)
  assert.equal(p.pc.remoteDescription.type, 'answer')
  assert.equal(p.pc.signalingState, 'stable')
})

test('an old answer that arrives while offering, or is rejected, does not block the new connection', async () => {
  for (const when of ['offering', 'rejected']) {
    const f = fixture({ eu: 'cccc0003' })
    f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
    const p = f.t.pares.get('bbbb0002')
    const apply = p.pc.setRemoteDescription
    p.pc.setRemoteDescription = async () => { throw new Error('does not match the offer') }
    const offering = p.pc.onnegotiationneeded()
    if (when === 'rejected') await offering
    await f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'answer', sdp: '' } })
    await offering
    p.pc.setRemoteDescription = apply

    await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'answer', sdp: '' } })
    assert.equal(f.t.pares.get('bbbb0002'), p, when)
    assert.equal(p.remota, 'nova', when)
    assert.equal(p.pc.signalingState, 'stable', when)
  }
})

test('renewed TURN credential updates all configurations and restarts ICE only for relay peers', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }, { id: 'cccc0003', nome: 'C' }])
  const [relay, direto] = PC.criadas
  for (const [pc, tipo] of [[relay, 'relay'], [direto, 'srflx']]) {
    pc.reinicios = 0
    pc.restartIce = () => pc.reinicios++
    pc.getConfiguration = () => ({ ...pc.cfg })
    pc.setConfiguration = c => { pc.cfg = c }
    pc.getStats = async () => new Map([
      ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l' }],
      ['l', { id: 'l', type: 'local-candidate', candidateType: tipo }]])
  }
  const novo = [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u2', credential: 'c2' }]
  assert.equal(await f.t.atualizarIce(novo), 1)
  for (const pc of [relay, direto]) assert.equal(pc.cfg.iceServers[0].username, 'u2')
  assert.deepEqual([relay.reinicios, direto.reinicios], [1, 0])
  // Budget denied relay: update the list, but ICE restart would not find a relay.
  assert.equal(await f.t.atualizarIce([{ urls: 'stun:stun.cloudflare.com:3478' }]), 0)
  assert.equal(relay.reinicios, 1)
})

test('stereo Opus in every audio section, including screen audio and uppercase OPUS', () => {
  const { ctx } = fixture()
  const sdp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:1', 'a=rtpmap:96 VP8/90000',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:2', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:3', 'a=rtpmap:111 OPUS/48000/2'].join('\r\n')
  const saida = ctx.criarTransporteMesh.opusEstereo(sdp).split('\r\n')
  const fmtp = saida.filter(l => l.startsWith('a=fmtp:111'))
  assert.equal(fmtp.length, 3)
  assert.ok(fmtp.every(l => l.includes('stereo=1;sprop-stereo=1;maxaveragebitrate=128000')))
  // The section without fmtp receives one after rtpmap and before any other section.
  assert.equal(saida[saida.indexOf('a=rtpmap:111 OPUS/48000/2') + 1].startsWith('a=fmtp:111 '), true)
  assert.ok(!saida.filter((l, i) => i < saida.indexOf('a=mid:1')).join().includes('a=mid:3'))
  // Idempotent.
  assert.equal(ctx.criarTransporteMesh.opusEstereo(saida.join('\r\n')), saida.join('\r\n'))
})

// The browser queues setRemoteDescription, setLocalDescription and
// addIceCandidate on one connection; an unqueued stub hid the race. Here the
// answer applies only when the test releases it.
function queueWithStuckResponse(pc) {
  let fila = Promise.resolve(), liberar
  const presa = new Promise(r => { liberar = r })
  const aplicadas = []
  for (const nome of ['setRemoteDescription', 'setLocalDescription']) {
    const original = pc[nome].bind(pc)
    pc[nome] = d => (fila = fila.then(async () => {
      if (nome === 'setRemoteDescription' && d.type === 'answer') await presa
      await original(d)
      if (nome === 'setRemoteDescription') aplicadas.push(d.type)
    }))
  }
  return { aplicadas, liberar }
}

for (const [papel, eu] of [['impolite', 'zzzz0009'], ['polite', 'aaaa0001']])
  test(`an offer arriving while the answer is pending is accepted (${papel})`, async () => {
    const f = fixture({ eu })
    f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
    const p = f.t.pares.get('bbbb0002'), { pc } = p
    assert.equal(p.polite, papel === 'polite')
    await pc.setLocalDescription(await pc.createOffer())
    const { aplicadas, liberar } = queueWithStuckResponse(pc)
    const resposta = f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'answer', sdp: '' } })
    const oferta = f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'offer', sdp: '' } })
    await new Promise(r => setTimeout(r))
    liberar()
    await Promise.all([resposta, oferta])
    assert.deepEqual(aplicadas, ['answer', 'offer'])
    assert.ok(!f.eventos.some(e => e.evento === 'oferta_ignorada'))
    assert.equal(f.sinais.at(-1).data.description.type, 'answer')
    assert.equal(pc.signalingState, 'stable')
    assert.equal(p.respostaPendente, false)
  })

test('real collision: impolite ignores the offer, polite rolls back and answers', async () => {
  for (const [eu, ignoresOffer] of [['zzzz0009', true], ['aaaa0001', false]]) {
    const f = fixture({ eu })
    f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
    const { pc } = f.t.pares.get('bbbb0002')
    await pc.setLocalDescription(await pc.createOffer())
    await f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'offer', sdp: '' } })
    assert.equal(f.eventos.some(e => e.evento === 'oferta_ignorada'), ignoresOffer, eu)
    assert.equal(pc.signalingState, ignoresOffer ? 'have-local-offer' : 'stable', eu)
    assert.equal(f.sinais.some(s => s.data.description?.type === 'answer'), !ignoresOffer, eu)
  }
})

test('connection recreated during negotiation: the old continuation does not signal', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const velha = f.t.pares.get('bbbb0002')
  let liberar
  const presa = new Promise(r => { liberar = r })
  const srd = velha.pc.setRemoteDescription.bind(velha.pc)
  velha.pc.setRemoteDescription = async d => { await presa; return srd(d) }
  const antiga = f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })
  await new Promise(r => setTimeout(r))
  await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'offer', sdp: '' } })
  const nova = f.t.pares.get('bbbb0002')
  assert.notEqual(nova, velha)
  const enviados = f.sinais.length
  liberar()
  await antiga
  assert.equal(f.sinais.length, enviados)
  assert.equal(velha.pc.localDescription, null)
  assert.equal(nova.remota, 'nova')
})

test('a rejected answer clears the marker: the next offer in have-local-offer is a collision', async () => {
  const f = fixture({ eu: 'zzzz0009' })                  // impolite
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const p = f.t.pares.get('bbbb0002'), { pc } = p
  await pc.setLocalDescription(await pc.createOffer())
  pc.setRemoteDescription = async () => { throw new Error('resposta inválida') }
  await f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'answer', sdp: '' } })
  assert.equal(p.respostaPendente, false)
  assert.ok(f.eventos.some(e => e.evento === 'sinal_erro'))
  await f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'offer', sdp: '' } })
  assert.ok(f.eventos.some(e => e.evento === 'oferta_ignorada'))
  assert.equal(pc.signalingState, 'have-local-offer')
})

// Hold the current connection's setLocalDescription until the test releases it.
function slStuck(pc) {
  let liberar
  const presa = new Promise(r => { liberar = r })
  const sld = pc.setLocalDescription.bind(pc)
  pc.setLocalDescription = async d => { await presa; return sld(d) }
  return () => liberar()
}

for (const [testCase, preparar] of [
  ['the offer itself', async (f, velha) => { velha.remota = 'velha'; return velha.pc.onnegotiationneeded() }],
  ['the answer', async f => f.t.receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })],
])
  test(`connection recreated while applying ${testCase}: old description is not sent with new id`, async () => {
    const f = fixture({ eu: 'zzzz0009' })                // impolite: offers without waiting
    f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
    const velha = f.t.pares.get('bbbb0002')
    const liberar = slStuck(velha.pc)
    const pendente = preparar(f, velha)
    await new Promise(r => setTimeout(r))
    await f.t.receberSinal('bbbb0002', { de: 'nova', description: { type: 'offer', sdp: '' } })
    const nova = f.t.pares.get('bbbb0002')
    assert.notEqual(nova, velha)
    const enviados = f.sinais.length
    liberar()
    await pendente
    assert.ok(velha.pc.localDescription)                 // old connection finished silently
    assert.equal(f.sinais.length, enviados)
  })

test('Opus separates mic (48k mono voice + DTX) from screen audio (128k stereo), including by msid', () => {
  const { ctx, fontes } = fixture()
  const tMic = track('mic-track'), tSound = track('som-track')
  fontes.abrir('mic', tMic, stream('s-mic'))
  const screenId = fontes.novaTela()
  fontes.abrir('tela-audio', tSound, stream('s-tela'), { tela: screenId })
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0', 'a=msid:s-mic mic-track',
    'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:2', 'a=msid:s-tela som-track',
    'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n')
  const saida = ctx.disgalmTransporte.ajustarOpus(sdp, null, fontes).split('\r\n')
  const fmtp = saida.filter(l => l.startsWith('a=fmtp:111'))
  assert.equal(fmtp.length, 2)
  assert.match(fmtp[0], /stereo=0;sprop-stereo=0;maxaveragebitrate=48000;usedtx=1/)
  assert.match(fmtp[1], /stereo=1;sprop-stereo=1;maxaveragebitrate=128000/)
  assert.doesNotMatch(fmtp[1], /usedtx=1/)
  const pcMock = { getTransceivers: () => [{ mid: '0', sender: { track: tMic } }, { mid: '2', sender: { track: null } }] }
  const profiles = ctx.disgalmTransporte.perfisOpusDoPc(pcMock, fontes, saida.join('\r\n'))
  assert.equal(profiles.get('0'), 'voz')
  assert.equal(profiles.get('2'), 'estereo')
  const stereoOfferAtZero = sdp.replace('a=fmtp:111 minptime=10;useinbandfec=1', 'a=fmtp:111 stereo=1;sprop-stereo=1;maxaveragebitrate=128000')
  const reuseProfiles = ctx.disgalmTransporte.perfisOpusDoPc(pcMock, fontes, stereoOfferAtZero)
  assert.equal(reuseProfiles.get('0'), 'estereo')
})

test('ordenarCodecsVideo prioritizes VP9 (profile-id=0) → H264 → AV1 → VP8 while retaining RTX/RED/ULPFEC', () => {
  const { ctx } = fixture()
  const entrada = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/rtx' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42001f' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=2' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/AV1', sdpFmtpLine: 'level-idx=5' },
    { mimeType: 'video/red' },
    { mimeType: 'video/ulpfec' },
  ]
  const res = ctx.disgalmTransporte.ordenarCodecsVideo(entrada)
  assert.deepEqual(plain(res.map(c => c.mimeType)), [
    'video/VP9', 'video/VP9', 'video/H264', 'video/AV1', 'video/VP8', 'video/rtx', 'video/red', 'video/ulpfec',
  ])
  assert.equal(res[0].sdpFmtpLine, 'profile-id=0')
})

test('aplicarParametrosSender applies extras and cleanly falls back if the browser rejects scalabilityMode', async () => {
  const { ctx } = fixture()
  const chamadas = []
  let estado = { encodings: [{}] }
  const sender = {
    track: { kind: 'video' },
    getParameters: () => structuredClone(estado),
    async setParameters(p) {
      chamadas.push(structuredClone(p))
      if (p.encodings[0].scalabilityMode) throw new Error('OperationError: scalabilityMode unsupported')
      estado = p
    },
  }
  await ctx.disgalmTransporte.aplicarParametrosSender(sender, {
    maxBitrate: 8000000, maxFramerate: 60, degradacao: 'maintain-resolution',
    networkPriority: 'medium', scalabilityMode: 'L1T2',
  })
  assert.equal(chamadas.length, 2)
  assert.equal(chamadas[0].encodings[0].scalabilityMode, 'L1T2')
  assert.equal(estado.encodings[0].maxBitrate, 8000000)
  assert.equal(estado.encodings[0].scalabilityMode, undefined)
  assert.equal(estado.degradationPreference, 'maintain-resolution')
})

test('dropping networkPriority on the audio fallback is logged with the original reason', async () => {
  const { ctx } = fixture()
  const sender = new Sender(track('voz'))
  sender.setParameters = async function (p) {
    if (p.encodings[0].networkPriority) throw Error('priority unsupported')
    this.params = p
  }
  const logs = []
  const apply = networkPriority => ctx.disgalmTransporte.aplicarParametrosSender(
    sender, { audio: true, maxBitrate: 48000, networkPriority }, (...a) => logs.push(a.join(' ')))
  await apply()
  assert.deepEqual(logs, [])
  await apply('high')
  assert.deepEqual(logs, ['setParameters (audio) recusado, repetindo sem networkPriority: priority unsupported'])
  assert.deepEqual(plain(sender.params.encodings), [{ maxBitrate: 48000 }])
})

test('a late answer in stable state is ignored without sinal_erro', async () => {
  const f = fixture()
  f.t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  await f.t.receberSinal('bbbb0002', { de: 'b1', description: { type: 'answer', sdp: '' } })
  assert.ok(f.eventos.some(e => e.evento === 'resposta_ignorada'))
  assert.ok(!f.eventos.some(e => e.evento === 'sinal_erro'))
})

test('automatic codec order caches one probe per advertised media codec and keeps a synchronous fallback', async () => {
  const sw = ['video/vp9', 'video/h264', 'video/av1', 'video/vp8']
  for (const hardware of [null, [], ['video/h264'], ['video/vp9', 'video/h264'], ['video/av1']]) {
    const { ctx } = fixture()
    const codecs = ['video/VP9', 'video/VP9', 'video/H264', 'video/AV1', 'video/rtx'].map(mimeType => ({ mimeType }))
    ctx.RTCRtpSender = { getCapabilities: () => ({ codecs }) }
    const probes = []
    if (hardware) ctx.navigator = { mediaCapabilities: { async encodingInfo(config) {
      probes.push(plain(config))
      const type = config.video.contentType
      if (!hardware.length && type === 'video/av1') throw new Error('unsupported query')
      return { supported: hardware.length > 0, powerEfficient: !hardware.length || hardware.includes(type) }
    } } }
    const { resolverOrdemCodecsVideo, CODECS_VIDEO_PADRAO } = ctx.disgalmTransporte
    const pending = resolverOrdemCodecsVideo()
    assert.equal(pending, resolverOrdemCodecsVideo())
    assert.deepEqual(plain(CODECS_VIDEO_PADRAO), sw)
    const hw = hardware ?? []
    assert.deepEqual(plain(await pending), { hardware: hw, ordem: [...hw, ...sw.filter(c => !hw.includes(c))] })
    assert.deepEqual(probes, (hardware ? ['video/av1', 'video/vp9', 'video/h264'] : []).map(contentType => ({
      type: 'webrtc', video: { contentType, width: 1920, height: 1080, bitrate: 4000000, framerate: 30 },
    })))
  }
})

test('codec detection probes sdpFmtpLine profiles and prioritizes HW Main/Baseline H.264 over High 5.2 and SW', async () => {
  const { ctx } = fixture()
  const caps = [
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f' },
    { mimeType: 'video/rtx' },
  ]
  ctx.RTCRtpSender = { getCapabilities: () => ({ codecs: caps }) }
  ctx.navigator = { mediaCapabilities: { async encodingInfo({ video: { contentType } }) {
    // Reproduces Apple Silicon VideoToolbox: bare video/h264 and packetization-mode=0
    // return powerEfficient=false while packetization-mode=1 42001f/4d001f/640034 return true.
    const hw = /packetization-mode=1/.test(contentType) && /profile-level-id=(?:42001f|4d001f|640034)/.test(contentType)
    return { supported: true, powerEfficient: hw }
  } } }
  const { resolverOrdemCodecsVideo, ordenarCodecsVideo } = ctx.disgalmTransporte
  const { hardware, ordem } = await resolverOrdemCodecsVideo()
  assert.deepEqual(plain(hardware), ['video/h264'])
  assert.equal(ordem[0], 'video/h264')
  const sorted = ordenarCodecsVideo(caps, ordem)
  const h264Profiles = sorted.filter(c => c.mimeType === 'video/H264').map(c => c.sdpFmtpLine)
  assert.deepEqual(plain(h264Profiles), [
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034',
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f',
  ])
})

test('aplicarPreferenciaCodec only configures transceivers with a local video sender', () => {
  const { ctx } = fixture()
  ctx.RTCRtpSender = { getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP9' }, { mimeType: 'video/H264' }] }) }
  const calls = []
  const makeTr = (kind, hasSenderTrack, stopped = false) => ({
    stopped,
    sender: { track: hasSenderTrack ? { kind } : null },
    receiver: { track: { kind } },
    setCodecPreferences(pref) { calls.push({ kind, hasSenderTrack, first: pref[0].mimeType }) },
  })
  const pc = {
    getTransceivers: () => [
      makeTr('audio', true),
      makeTr('video', false),       // receive-only: must NOT overwrite remote sender codec
      makeTr('video', true, true),  // stopped: must skip
      makeTr('video', true),        // active local video sender: must apply
    ],
  }
  assert.equal(ctx.disgalmTransporte.aplicarPreferenciaCodec(pc, ['video/h264', 'video/vp9']), true)
  assert.deepEqual(calls, [{ kind: 'video', hasSenderTrack: true, first: 'video/H264' }])
})

test('ICE errors group by code and URL, flush on completion, late burst and close', () => {
  const { t, ctx, eventos, logs } = fixture()
  let flush
  ctx.setTimeout = fn => { flush = fn; return 1 }
  t.entrar([{ id: 'bbbb0002', nome: 'B' }])
  const [pc] = PC.criadas
  const errors = () => eventos.filter(e => e.evento === 'ice_erro')
  const fail = (errorText, url = 'turn:a', errorCode = 701) => pc.onicecandidateerror({ url, errorCode, errorText })
  for (let i = 0; i < 50; i++) fail(String(i % 4))
  fail('other', 'turn:b')
  fail('different', 'turn:a', 500)
  assert.equal(errors().length, 0)
  pc.iceGatheringState = 'complete'
  pc.onicecandidate({ candidate: null })
  assert.deepEqual(errors().map(e => [e.contagem, e.texto]), [[50, '0 | 1 | 2'], [1, 'other'], [1, 'different']])
  assert.equal(logs.filter(l => l.includes('ICE erro')).length, 3)
  fail('late')
  fail('late')
  flush()
  assert.equal(errors()[3].contagem, 2)
  fail('last')
  t.sair()
  assert.equal(errors()[4].texto, 'last')
})
