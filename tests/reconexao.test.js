import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { runClient } from './cliente.js'


class PC {
  constructor() {
    Object.assign(this, { connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
                          localDescription: null, reinicios: 0, remotas: [] })
  }
  createDataChannel() { return { readyState: 'connecting' } }
  addTrack() {}
  getSenders() { return [] }
  close() { this.connectionState = 'closed' }
  restartIce() { this.reinicios++ }
  async setRemoteDescription(d) { this.remotas.push(d); this.remoteDescription = d; this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable' }
  async createOffer() { return { type: 'offer', sdp: '' } }
  async createAnswer() { return { type: 'answer', sdp: '' } }
  async setLocalDescription(d) { this.localDescription = d; this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable' }
}

function fixture() {
  const elements = new Map()
  const $ = id => {
    if (!elements.has(id))
      elements.set(id, { textContent: '', value: '', hidden: true, innerHTML: '', classList: { toggle() {} }, remove() {} })
    return elements.get(id)
  }
  const sockets = [], timers = [], events = new Map()
  class WS {
    constructor(url) { this.url = new URL(url); this.readyState = 0; this.enviadas = []; sockets.push(this) }
    send(m) { this.enviadas.push(JSON.parse(m)) }
    close(code, reason) { this.fechadoCom = [code, reason]; this.readyState = 3 }
  }
  const sessao = new Map()
  let uuid = 0
  const state = {
    document: { getElementById: $, querySelector: () => null, addEventListener() {} },
    addEventListener: (e, f) => events.set(e, f), setInterval() {}, clearInterval() {},
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length }, clearTimeout() {},
    WebSocket: WS, RTCPeerConnection: PC, MediaStream: class { getVideoTracks() { return [] } getTracks() { return [] } },
    disgalmAuth: { currentToken: () => 'teste', accessToken: async () => 'teste', isGuest: () => false,
                   member: () => true, guestInvite: () => null },
    location: { protocol: 'https:', host: 'disgalm.test' }, URLSearchParams, URL,
    sessionStorage: { getItem: k => sessao.get(k) ?? null, setItem: (k, v) => sessao.set(k, v) },
    crypto: { randomUUID: () => `aba-${++uuid}` }, alert() {},
  }
  $('logbox').open = true
  runClient(state)
  for (const f of ['desenharTile', 'focar', 'classificar', 'classificarVideo', 'atualizarParticipantes', 'aplicarQualidade'])
    state[f] = () => {}
  const run = code => runInNewContext(code, state)
  run("sala = { cod: 'galm', nome: 'Eu' }")
  const ws = () => sockets.at(-1)
  const abrir = () => { ws().readyState = 1; ws().onopen?.() }
  const chega = obj => ws().onmessage({ data: JSON.stringify(obj) })
  const entrar = (id, peers = []) => { run('conectar()'); abrir(); chega({ t: 'welcome', id, peers }) }
  const sinais = (para, s = ws()) => s.enviadas.filter(m => m.t === 'signal' && m.to === para).map(m => m.data)
  // Page listeners (online, token renewal, buttons) exist only after this event.
  const pageReady = () => {
    state.document.querySelectorAll = () => []
    state.navigator = {}
    state.disgalmRuido = { modo: () => '' }
    for (const name of ['controle', 'applyAudioSettings', 'iniciar', 'updateLayout']) state[name] = () => {}
    events.get('DOMContentLoaded')()
  }
  return { state, run, $, events, pageReady, sockets, timers, ws, abrir, chega, entrar, sinais }
}

test('reconnection requests the same id and tab; resumption preserves connection and resends pending offer', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  const primeira = f.ws()
  assert.equal(primeira.url.searchParams.get('aba'), 'aba-1')
  assert.equal(primeira.url.searchParams.has('id'), false)
  // Renegotiation: the first exchange already happened, so the polite peer also offers.
  f.run("pares.get('bbbb0002').pc.remoteDescription = { type: 'answer' }")
  await f.run("pares.get('bbbb0002').pc.onnegotiationneeded()")
  const par = f.run("pares.get('bbbb0002')")
  assert.equal(par.pc.signalingState, 'have-local-offer')

  primeira.readyState = 3
  primeira.onclose({ code: 1006, reason: '', wasClean: false })
  assert.equal(f.timers.at(-1).ms, 1000)
  f.timers.at(-1).f()
  assert.equal(f.ws().url.searchParams.get('id'), 'aaaa0001')
  assert.equal(f.ws().url.searchParams.get('aba'), 'aba-1')
  f.abrir()
  f.chega({ t: 'welcome', id: 'aaaa0001', retomada: true, peers: [{ id: 'bbbb0002', name: 'B' }] })

  assert.equal(f.run("pares.get('bbbb0002')"), par)
  const resent = f.sinais('bbbb0002').find(d => d.description)
  assert.equal(resent.description.type, 'offer')
  assert.equal(resent.de, par.conexao)
  assert.ok(f.sinais('bbbb0002').some(d => d.estado))
  assert.equal(f.$('connection-alert').hidden, true)
})

test('resumption does not drop someone not yet returned with live media', () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }, { id: 'cccc0003', name: 'C' }])
  f.run("pares.get('bbbb0002').pc.connectionState = 'connected'")
  f.run("pares.get('cccc0003').pc.connectionState = 'failed'")
  // After Durable Object restart, the first person returning sees an empty room.
  f.entrar('aaaa0001', [])
  assert.equal(f.run("pares.has('bbbb0002')"), true)
  f.run('limparAusentes()')
  assert.equal(f.run("pares.has('bbbb0002')"), true)
  assert.equal(f.run("pares.has('cccc0003')"), false)
})

test('a new id rebuilds all connections', () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  const velho = f.run("pares.get('bbbb0002')")
  f.entrar('ffff0009', [{ id: 'bbbb0002', name: 'B' }])
  assert.equal(velho.pc.connectionState, 'closed')
  assert.notEqual(f.run("pares.get('bbbb0002')"), velho)
  assert.equal(f.run("pares.get('bbbb0002').polite"), false)   // 'ffff0009' > 'bbbb0002'
})

test('roles come from id order on both sides', () => {
  const f = fixture()
  f.entrar('bbbb0002', [{ id: 'aaaa0001', name: 'A' }])
  f.chega({ t: 'peer-join', id: 'cccc0003', name: 'C' })
  assert.equal(f.run("pares.get('aaaa0001').polite"), false)
  assert.equal(f.run("pares.get('cccc0003').polite"), true)
})

test('disconnect keeps live media; real departure removes it; absent dead media is removed', () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }, { id: 'cccc0003', name: 'C' }])
  f.run("pares.get('bbbb0002').pc.connectionState = 'connected'")
  f.run("pares.get('cccc0003').pc.connectionState = 'connected'")
  f.chega({ t: 'peer-left', id: 'bbbb0002', volta: true })
  f.chega({ t: 'peer-left', id: 'cccc0003', volta: false })
  assert.equal(f.run("pares.has('bbbb0002')"), true)
  assert.equal(f.run("pares.has('cccc0003')"), false)

  f.run("pares.get('bbbb0002').pc.connectionState = 'disconnected'")
  f.run("pares.get('bbbb0002').pc.onconnectionstatechange()")
  assert.equal(f.run("pares.has('bbbb0002')"), false)
  assert.match(f.$('log').textContent, /B não está na sala e a conexão está disconnected/)
})

test('a peer returning with the same id receives the pending offer again', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  f.chega({ t: 'peer-join', id: 'bbbb0002', name: 'B' })
  // Renegotiation: the first exchange already happened, so the polite peer also offers.
  f.run("pares.get('bbbb0002').pc.remoteDescription = { type: 'answer' }")
  await f.run("pares.get('bbbb0002').pc.onnegotiationneeded()")
  const antes = f.sinais('bbbb0002').filter(d => d.description).length
  f.chega({ t: 'peer-back', id: 'bbbb0002', name: 'B' })
  assert.equal(f.sinais('bbbb0002').filter(d => d.description).length, antes + 1)
})

test('an offer from another instance recreates the connection; remaining old-instance signals are ignored', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  await f.run("receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })")
  const velho = f.run("pares.get('bbbb0002')")
  assert.equal(velho.remota, 'velha')

  await f.run("receberSinal('bbbb0002', { de: 'nova', description: { type: 'offer', sdp: '' } })")
  const novo = f.run("pares.get('bbbb0002')")
  assert.notEqual(novo, velho)
  assert.equal(velho.pc.connectionState, 'closed')
  assert.equal(novo.remota, 'nova')
  assert.equal(f.run("pessoas.get('bbbb0002').nome"), 'B')
  assert.equal(novo.pc.remotas[0].type, 'offer')

  await f.run("receberSinal('bbbb0002', { de: 'velha', candidate: { candidate: 'x' } })")
  assert.equal(f.run("pares.get('bbbb0002')"), novo)
})

test('state applies even from a new instance before its offer', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  await f.run("receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })")
  await f.run("receberSinal('bbbb0002', { de: 'nova', estado: { compartilhando: true } })")
  assert.equal(f.run("pessoas.get('bbbb0002').estado.compartilhando"), true)
})

test('a new instance’s offer does not erase state it announced earlier', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  await f.run("receberSinal('bbbb0002', { de: 'velha', description: { type: 'offer', sdp: '' } })")
  const velho = f.run("pares.get('bbbb0002')")
  await f.run("receberSinal('bbbb0002', { de: 'nova', estado: { compartilhando: false, mudo: true } })")
  await f.run("receberSinal('bbbb0002', { de: 'nova', description: { type: 'offer', sdp: '' } })")
  assert.notEqual(f.run("pares.get('bbbb0002')"), velho)
  assert.equal(f.run("pessoas.get('bbbb0002').estado.mudo"), true)
})

test('a joiner announces its state to existing room members', () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  assert.ok(f.sinais('bbbb0002').some(d => d.estado))
})

test('heartbeat pings; 45 s of silence discards the socket and reconnects immediately', () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const s = f.ws()
  f.run('bater()')
  assert.deepEqual(s.enviadas.at(-1), { t: 'ping' })
  f.run('ultimoSinal = Date.now() - 46000')
  f.run('bater()')
  assert.deepEqual(s.fechadoCom, [4000, 'sem batimento'])
  assert.notEqual(f.ws(), s)
  assert.equal(f.ws().url.searchParams.get('id'), 'aaaa0001')
  // A late onclose from the discarded socket does not schedule another reconnect.
  const timers = f.timers.length
  s.onclose({ code: 4000, reason: '', wasClean: false })
  assert.equal(f.timers.length, timers)
})

test('reconnect backs off up to 15 s and resets on join; a full room stops retries', () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const waits = []
  for (let i = 0; i < 6; i++) {
    f.ws().onclose({ code: 1006, reason: '', wasClean: false })
    waits.push(f.timers.at(-1).ms)
    f.timers.at(-1).f()
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000, 15000])
  f.abrir()
  f.chega({ t: 'welcome', id: 'aaaa0001', peers: [] })
  f.ws().onclose({ code: 1006, reason: '', wasClean: false })
  assert.equal(f.timers.at(-1).ms, 1000)
  f.timers.at(-1).f()
  f.abrir()
  f.chega({ t: 'cheia' })
  const n = f.timers.length
  f.ws().onclose({ code: 1013, reason: 'sala cheia', wasClean: true })
  assert.equal(f.timers.length, n)
})

test('a network failure renewing the token keeps retrying; a rejected session stops', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const auth = f.state.disgalmAuth
  let member = true
  Object.assign(auth, { currentToken: () => null, member: () => member,
                        accessToken: async () => { throw new TypeError('Failed to fetch') } })
  f.ws().onclose({ code: 1006, reason: '', wasClean: false })
  const waits = []
  for (let i = 0; i < 3; i++) {
    const n = f.timers.length
    f.timers.at(-1).f()
    await new Promise(setImmediate)
    assert.equal(f.timers.length, n + 1)
    waits.push(f.timers.at(-1).ms)
  }
  assert.deepEqual(waits, [2000, 4000, 8000])

  member = false
  const n = f.timers.length
  f.timers.at(-1).f()
  await new Promise(setImmediate)
  assert.equal(f.timers.length, n)
})

test('overlapping attempts that fail renewing the token leave one timer, and none after leaving', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const cleared = new Set()
  f.state.clearTimeout = id => cleared.add(id)
  const pending = () => f.timers.filter((t, i) => t.f.name === 'conectar' && !cleared.has(i + 1)).length
  const refresh = Promise.withResolvers()
  Object.assign(f.state.disgalmAuth, { currentToken: () => null, accessToken: () => refresh.promise })
  f.run('conectar(); conectar()')
  refresh.reject(new TypeError('Failed to fetch'))
  await new Promise(setImmediate)
  assert.equal(pending(), 1)

  const late = Promise.withResolvers()
  f.state.disgalmAuth.accessToken = () => late.promise
  f.run("conectar(); sairDaSala(); sala = { cod: 'outra', nome: 'Eu' }")
  f.run('atualizarSinalizacao(true)')
  late.reject(new TypeError('Failed to fetch'))
  await new Promise(setImmediate)
  assert.equal(pending(), 0)
  assert.equal(f.$('connection-alert').hidden, true)
})

test('reconnecting with an expired token opens a single socket', async () => {
  const f = fixture()
  f.pageReady()
  f.entrar('aaaa0001')
  let token = null
  Object.assign(f.state.disgalmAuth, { currentToken: () => token, accessToken: async () => {
    token = 'novo'
    f.events.get('disgalm-token-refreshed')()     // auth.js announces before resolving
    return token
  } })
  const n = f.sockets.length
  f.run('conectar()')
  await new Promise(setImmediate)
  assert.equal(f.sockets.length, n + 1)
})

test('a socket replaced by another tab does not reconnect automatically', () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const n = f.timers.length
  f.ws().onclose({ code: 1000, reason: 'substituída', wasClean: true })
  assert.equal(f.timers.length, n)
  assert.equal(f.$('connection-alert').hidden, false)
})

test('online and token renewal do not take the session back from the other tab; the button does', () => {
  const f = fixture()
  f.pageReady()
  f.entrar('aaaa0001')
  f.ws().readyState = 3
  f.ws().onclose({ code: 1000, reason: 'substituída', wasClean: true })
  assert.match(f.$('connection-detail').textContent, /outra aba/)
  const n = f.sockets.length
  f.events.get('disgalm-token-refreshed')()
  f.events.get('online')()
  assert.equal(f.sockets.length, n)

  f.$('b-rejoin').onclick()
  assert.equal(f.sockets.length, n + 1)
  f.abrir()
  f.chega({ t: 'welcome', id: 'aaaa0001', peers: [] })
  f.events.get('disgalm-token-refreshed')()
  assert.equal(f.sockets.length, n + 2)
  f.ws().onclose({ code: 1006, reason: '', wasClean: false })
  assert.match(f.$('connection-detail').textContent, /Reconectando sozinho/)
})

test('a page replaced by its own earlier socket reconnects', () => {
  const f = fixture()
  f.entrar('aaaa0001')
  f.ws().onclose({ code: 1000, reason: 'reconectada', wasClean: true })
  assert.equal(f.timers.at(-1).ms, 1000)
  assert.match(f.$('connection-detail').textContent, /Reconectando sozinho/)

  // Every socket of the page carries the same id; the tab id is another one.
  const before = f.ws().url.searchParams
  f.timers.at(-1).f()
  const after = f.ws().url.searchParams
  assert.ok(after.get('pagina'))
  assert.equal(after.get('pagina'), before.get('pagina'))
  assert.notEqual(after.get('pagina'), after.get('aba'))
})

test('another tab taking over cancels a reconnect already scheduled', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const cleared = new Set()
  f.state.clearTimeout = id => cleared.add(id)
  Object.assign(f.state.disgalmAuth, { currentToken: () => null, accessToken: async () => { throw new TypeError('Failed to fetch') } })
  f.run('conectar()')
  await new Promise(setImmediate)
  const scheduled = f.timers.length
  f.ws().readyState = 3
  f.ws().onclose({ code: 1000, reason: 'substituída', wasClean: true })
  assert.equal(f.timers.length, scheduled)
  assert.ok(cleared.has(scheduled))
})

test('a tab replaced while its token renewal is failing does not reconnect', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  const refresh = Promise.withResolvers()
  Object.assign(f.state.disgalmAuth, { currentToken: () => null, accessToken: () => refresh.promise })
  f.run('conectar()')
  f.ws().onclose({ code: 1000, reason: 'substituída', wasClean: true })
  const n = f.timers.length
  refresh.reject(new TypeError('Failed to fetch'))
  await new Promise(setImmediate)
  assert.equal(f.timers.length, n)
})

test('a full room exits and warns without alert', () => {
  const f = fixture()
  f.entrar('aaaa0001')
  f.chega({ t: 'cheia' })
  assert.equal(f.run('sala'), null)
  assert.equal(f.$('ui-notice').textContent, 'Sala cheia (limite de 4).')
})

test('remote announced name and photo replace join values; photo requires https', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  await f.run("receberSinal('bbbb0002', { estado: { nome: '  Gabriel Fernandes Silva Costa  ', foto: 'https://lh3.example/a.png' } })")
  assert.equal(f.run("pessoas.get('bbbb0002').nome"), 'Gabriel Fernandes Silva')
  assert.equal(f.run("pessoas.get('bbbb0002').foto"), 'https://lh3.example/a.png')
  await f.run("receberSinal('bbbb0002', { estado: { foto: 'javascript:alert(1)' } })")
  assert.equal(f.run("pessoas.get('bbbb0002').nome"), 'Gabriel Fernandes Silva')
  assert.equal(f.run("pessoas.get('bbbb0002').foto"), null)
})

test('TURN renewal that gave up during an outage resumes with signaling', async () => {
  const f = fixture()
  f.entrar('aaaa0001')
  let online = false, requests = 0
  f.state.fetch = async url => {
    if (!url.startsWith('/ice')) return { ok: true }
    requests++
    if (!online) throw new TypeError('Failed to fetch')
    return { ok: true, headers: new Headers({ 'x-disgalm-ice-validade': '600' }),
             json: async () => [{ urls: 'turn:novo' }] }
  }
  for (let i = 0; i < 10; i++) await f.run('renewIce()')
  assert.equal(requests, 10)

  online = true
  f.chega({ t: 'welcome', id: 'aaaa0001', retomada: true, peers: [] })
  await new Promise(setImmediate)
  assert.equal(requests, 11)
  assert.equal(f.run('ice[0].urls'), 'turn:novo')
  assert.equal(f.timers.at(-1).ms, 540_000)

  f.chega({ t: 'welcome', id: 'aaaa0001', retomada: true, peers: [] })
  await new Promise(setImmediate)
  assert.equal(requests, 11)
})

test('announcement carries current name; renaming notifies existing members', () => {
  const f = fixture()
  f.run("perfil.nome = 'Marcus'")
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  f.run("salvarPerfil('Marquinhos')")
  const estados = f.sinais('bbbb0002').filter(d => d.estado)
  assert.equal(estados.at(-1).estado.nome, 'Marquinhos')
  assert.equal(f.run('sala.nome'), 'Marquinhos')
})

test('leaving closes signaling as a real departure without reconnecting', () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  const s = f.ws()
  const n = f.timers.length
  f.run('sairDaSala()')
  assert.deepEqual(s.fechadoCom, [1000, 'saiu'])
  assert.equal(f.run('pares.size'), 0)
  assert.equal(f.run('meuId'), null)
  assert.equal(f.timers.length, n)
  assert.equal(f.$('connection-alert').hidden, true)
})

test('telemetry identifies peers by id, never by name', () => {
  const f = fixture()
  f.run("perfil.nome = 'Fulana'")
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'Beltrana' }])
  f.chega({ t: 'peer-join', id: 'cccc0003', name: 'Ciclana' })
  const eventos = JSON.parse(f.run('JSON.stringify(filaTelemetria)'))
  const created = eventos.filter(e => e.evento === 'par_criado').map(e => e.par)
  assert.deepEqual(created, ['bbbb0002', 'cccc0003'])
  assert.equal(eventos.at(-1).eu, 'aaaa0001')
  const texto = JSON.stringify(eventos)
  for (const nome of ['Fulana', 'Beltrana', 'Ciclana']) assert.ok(!texto.includes(nome), nome)
})

test('the impolite peer offers first; polite waits and offers alone only after 3 s', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }, { id: '00000003', name: 'C' }])
  const n = f.timers.length
  await f.run("pares.get('bbbb0002').pc.onnegotiationneeded()")      // polite with B
  await f.run("pares.get('bbbb0002').pc.onnegotiationneeded()")
  assert.equal(f.sinais('bbbb0002').filter(d => d.description).length, 0)
  const espera = f.timers.slice(n).filter(t => t.ms === 3000)
  assert.equal(espera.length, 1)
  await f.run("pares.get('00000003').pc.onnegotiationneeded()")      // impolite with C
  assert.equal(f.sinais('00000003').filter(d => d.description?.type === 'offer').length, 1)

  // B's offer arrives before the deadline: answer and do not offer again on timeout.
  f.chega({ t: 'signal', from: 'bbbb0002', data: { description: { type: 'offer', sdp: '' } } })
  await new Promise(r => setTimeout(r, 0))
  espera[0].f()
  await new Promise(r => setTimeout(r, 0))
  const enviadas = f.sinais('bbbb0002').filter(d => d.description).map(d => d.description.type)
  assert.deepEqual([...enviadas], ['answer'])
})

test('polite peer offers on timeout if no offer arrives', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  const n = f.timers.length
  await f.run("pares.get('bbbb0002').pc.onnegotiationneeded()")
  f.timers.slice(n).find(t => t.ms === 3000).f()
  await new Promise(r => setTimeout(r, 0))
  assert.equal(f.sinais('bbbb0002').filter(d => d.description?.type === 'offer').length, 1)
})

test('welcome always uses mesh, the client announces no capability, and a full room says so', () => {
  const f = fixture()
  f.run('conectar()')
  assert.equal(f.ws().url.searchParams.get('cap'), null)
  f.abrir()
  // A server field from an older deployment does not change transport.
  f.chega({ t: 'welcome', id: 'aaaa0001', protocolo: 1, modo: 'sfu', peers: [{ id: 'bbbb0002', name: 'B' }] })
  assert.equal(f.run('transporte.nome'), 'mesh')
  assert.equal(f.run("pares.has('bbbb0002')"), true)
  f.chega({ t: 'cheia', motivo: 'versao' })
  assert.equal(f.$('ui-notice').textContent, 'Sala cheia (limite de 4).')
})

test('TURN credential renews one minute before expiry; relay denial warns once without retrying', async () => {
  const f = fixture()
  f.entrar('aaaa0001', [{ id: 'bbbb0002', name: 'B' }])
  const responses = [], pedidos = []
  f.state.fetch = async (url, init) => {
    pedidos.push({ url, auth: init.headers.authorization })
    const r = responses.shift()
    if (r instanceof Error) throw r
    return { ok: true, json: async () => r.lista, headers: { get: n => r.cabecalhos[n] ?? null } }
  }
  const updatedOnes = []
  f.run('transporte').atualizarIce = async lista => { updatedOnes.push(lista); return 1 }
  const turn = [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' }]
  const lastTimer = () => f.timers.at(-1)

  f.run('agendarIce(300)')
  assert.equal(lastTimer().ms, 240_000)
  responses.push({ lista: turn, cabecalhos: { 'x-disgalm-ice-validade': '300' } })
  await lastTimer().f()
  assert.deepEqual(pedidos.at(-1), { url: '/ice?sala=galm', auth: 'Bearer teste' })
  assert.equal(f.run('ice'), turn)
  assert.deepEqual(updatedOnes, [turn])
  assert.equal(lastTimer().ms, 240_000)

  // Network down: retry in 20 s without warning.
  responses.push(new Error('offline'))
  await lastTimer().f()
  assert.equal(lastTimer().ms, 20_000)
  assert.equal(f.$('ui-notice').textContent, '')

  // Budget denied: STUN only, one warning, next query in 9 min.
  const stun = [{ urls: 'stun:stun.cloudflare.com:3478' }]
  for (let i = 0; i < 2; i++) {
    responses.push({ lista: stun, cabecalhos: { 'x-disgalm-ice-validade': '600', 'x-disgalm-relay': 'negado;limite' } })
    await lastTimer().f()
    assert.equal(lastTimer().ms, 540_000)
  }
  assert.match(f.$('ui-notice').textContent, /^Relay indisponível: cota gratuita reservada/)
  const fila = JSON.parse(f.run('JSON.stringify(filaTelemetria)'))
  assert.equal(fila.filter(e => e.evento === 'aviso_cota').length, 1)
  assert.deepEqual(fila.filter(e => e.evento === 'ice_renovado').map(e => [e.comTurn, e.negado]),
    [[true, null], [false, 'limite'], [false, 'limite']])
  assert.ok(fila.some(e => e.evento === 'ice_renovacao_falhou'))
  assert.doesNotMatch(JSON.stringify(fila), /"u"|credential|"c"/)

  // Left the room: pending renewal does not run.
  f.run('sala = null')
  const antes = pedidos.length
  await lastTimer().f()
  assert.equal(pedidos.length, antes)
})

