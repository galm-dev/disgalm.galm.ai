import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readPublic, runClient } from './cliente.js'

const plain = x => JSON.parse(JSON.stringify(x))

function registry() {
  const ctx = {}
  runInNewContext(readPublic('fontes.js'), ctx)
  return { ctx, r: runInNewContext('disgalmFontes.criarRegistro()', ctx) }
}

test('a source has logical id, type, owner and generation; replacing the track keeps its id', () => {
  const { ctx, r } = registry()
  assert.deepEqual(plain(ctx.disgalmFontes.TIPOS), ['mic', 'camera', 'tela-video', 'tela-audio'])
  const voz = { id: 'voz' }, t1 = { id: 't1' }, t2 = { id: 't2' }
  const mic = r.abrir('mic', t1, voz)
  assert.deepEqual(plain(mic), { id: 'mic-1', tipo: 'mic', dono: null, geracao: 1, track: t1, stream: voz })

  r.definirDono('aaaa0001')
  assert.equal(mic.dono, 'aaaa0001')
  assert.equal(r.abrir('camera', { id: 'c' }, { id: 'cs' }).dono, 'aaaa0001')

  const otherStream = { id: 'voz2' }
  assert.equal(r.substituir(mic, t2, otherStream), mic)
  assert.equal(mic.id, 'mic-1')
  assert.equal(mic.geracao, 2)
  assert.equal(mic.stream, otherStream)
  assert.equal(r.porTrack(t2), mic)
  assert.equal(r.porTrack(t1), null)

  // A closed source does not return: reopening creates another source.
  assert.equal(r.fechar(mic), true)
  assert.equal(r.fechar(mic), false)
  assert.equal(r.substituir(mic, t1), null)
  assert.notEqual(r.abrir('mic', t1, voz).id, 'mic-1')
})

test('video and audio from the same screen are associated by screen id', () => {
  const { r } = registry()
  const s1 = { id: 's1' }, s2 = { id: 's2' }
  const screen1 = r.novaTela(), screen2 = r.novaTela()
  assert.notEqual(screen1, screen2)
  const v1 = r.abrir('tela-video', { id: 'v1' }, s1, { tela: screen1 })
  const a1 = r.abrir('tela-audio', { id: 'a1' }, s1, { tela: screen1 })
  const v2 = r.abrir('tela-video', { id: 'v2' }, s2, { tela: screen2 })
  assert.equal(v1.tela, screen1)
  assert.equal(a1.tela, screen1)
  assert.equal(r.associada(v1), a1)
  assert.equal(r.associada(a1), v1)
  assert.equal(r.associada(v2), null)              // screen without audio
  assert.deepEqual(plain(r.daTela(screen1)), plain({ video: v1, audio: a1 }))
  assert.deepEqual(plain(r.doStream(s1).map(f => f.id)), [v1.id, a1.id])
  assert.equal(r.associada(r.abrir('mic', { id: 'm' }, { id: 'ms' })), null)
})

test('list orders voice, screens and camera; catalog carries neither track nor owner', () => {
  const { r } = registry()
  r.definirDono('eu')
  const tela = r.novaTela()
  r.abrir('camera', { id: 'c' }, { id: 'cs' })
  r.abrir('tela-video', { id: 'v' }, { id: 'ts' }, { tela })
  r.abrir('mic', { id: 'm' }, { id: 'ms' })
  r.abrir('tela-audio', { id: 'a' }, { id: 'ts' }, { tela })
  assert.deepEqual(plain(r.lista().map(f => f.tipo)), ['mic', 'tela-video', 'tela-audio', 'camera'])
  assert.deepEqual(plain(r.catalogo()), [
    { id: 'mic-3', tipo: 'mic', geracao: 1, stream: 'ms' },
    { id: `${tela}/video`, tipo: 'tela-video', geracao: 1, stream: 'ts', tela },
    { id: `${tela}/audio`, tipo: 'tela-audio', geracao: 1, stream: 'ts', tela },
    { id: 'camera-2', tipo: 'camera', geracao: 1, stream: 'cs' },
  ])
})

test('registry rejects an unknown type, a source without track and a screen without id', () => {
  const { r } = registry()
  assert.throws(() => r.abrir('tela', { id: 't' }, {}), /tipo de fonte desconhecido: tela/)
  assert.throws(() => r.abrir('mic', null, {}), /fonte mic sem track/)
  assert.throws(() => r.abrir('tela-video', { id: 't' }, {}), /tela-video sem id de tela/)
  assert.throws(() => r.abrir('camera', { id: 't' }, {}, { tela: 'tela-1' }), /camera não pertence a uma tela/)
  r.abrir('tela-video', { id: 't' }, {}, { tela: 'tela-9' })
  assert.throws(() => r.abrir('tela-video', { id: 'u' }, {}, { tela: 'tela-9' }), /fonte repetida: tela-9\/video/)
})

// ---------- in the page: capture → registry → transport → announcement ----------

let n = 0
const faixa = kind => ({ id: `${kind}-${++n}`, kind, stop() { this.parada = true },
  getSettings: () => ({ width: 1920, height: 1080, frameRate: 30 }), applyConstraints: async () => {} })
class Stream {
  constructor(tracks = []) { this.id = `stream-${++n}`; this.tracks = [...tracks] }
  getTracks() { return [...this.tracks] }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video') }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio') }
  addTrack(t) { this.tracks.push(t) }
  removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t) }
}
class Sender {
  constructor(track) { this.track = track }
  async replaceTrack(t) { this.track = t }
}
class PC {
  constructor() { Object.assign(this, { senders: [], connectionState: 'new', signalingState: 'stable' }) }
  createDataChannel() { return { readyState: 'connecting' } }
  addTrack(t) { this.senders.push(new Sender(t)) }
  removeTrack(s) { s.track = null }
  getSenders() { return this.senders }
  close() { this.connectionState = 'closed' }
}

function openPage(globals = {}) {
  const elements = new Map()
  const $ = id => {
    if (!elements.has(id))
      elements.set(id, { textContent: '', value: '', hidden: true, innerHTML: '', classList: { toggle() {} }, remove() {} })
    return elements.get(id)
  }
  const enviadas = []
  let captura
  const state = {
    document: { getElementById: $, querySelector: () => null, addEventListener() {} },
    addEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    RTCPeerConnection: PC, MediaStream: Stream,
    navigator: { mediaDevices: { getDisplayMedia: async () => captura() } },
    ...globals,
  }
  runClient(state)
  for (const f of ['desenharTile', 'focar', 'atualizarBotoesTela', 'aplicarQualidade', 'atualizarParticipantes', 'classificar', 'classificarVideo'])
    state[f] = () => {}
  const run = code => runInNewContext(code, state)
  state.wsFalso = { readyState: 1, send: m => enviadas.push(JSON.parse(m)) }
  run("ws = wsFalso; meuId = 'aaaa0001'; fontes.definirDono(meuId)")
  run("transporte.entrar([{ id: 'bbbb0002', nome: 'B' }])")
  const anuncios = () => enviadas.filter(m => m.data.estado).map(m => m.data.estado)
  return { state, run, anuncios, pc: () => run("pares.get('bbbb0002').pc"), capturar: f => { captura = f } }
}

test('a shared screen becomes video and audio sources announced with existing fields', async () => {
  const p = openPage()
  const v = faixa('video'), a = faixa('audio')
  p.capturar(() => new Stream([v, a]))
  await p.run('adicionarTela()')
  const [fv, fa] = p.run('fontes.lista()')
  assert.equal(fv.tipo, 'tela-video')
  assert.equal(fa.tipo, 'tela-audio')
  assert.equal(fv.tela, fa.tela)
  assert.equal(fv.dono, 'aaaa0001')
  assert.deepEqual(p.pc().senders.map(s => s.track), [v, a])

  const est = p.anuncios().at(-1)
  const tela = p.run('telas[0]')
  assert.deepEqual(est.idsTelas, [tela.id])
  assert.equal(est.streamId, tela.id)
  assert.equal(est.temAudio, true)
  assert.deepEqual(est.fontes.map(f => [f.id, f.tipo, f.geracao, f.stream, f.tela]),
    [[fv.id, 'tela-video', 1, tela.id, fv.tela], [fa.id, 'tela-audio', 1, tela.id, fv.tela]])
})

test('a screen chosen after leaving the room is released and not published in the next one', async () => {
  for (const next of [null, { cod: 'outra', nome: 'Eu' }]) {
    const p = openPage()
    p.state.proxima = next
    p.state.disgalmAuth = { guestInvite: () => null }
    p.run("sala = { cod: 'galm', nome: 'Eu' }")
    const v = faixa('video'), a = faixa('audio'), picker = Promise.withResolvers()
    p.capturar(() => picker.promise)
    const open = p.run('adicionarTela()')
    p.run('sairDaSala(); sala = proxima')
    picker.resolve(new Stream([v, a]))
    await open
    assert.deepEqual([v.parada, a.parada], [true, true])
    assert.equal(p.run('telas.length'), 0)
    assert.equal(p.run('fontes.lista().length'), 0)
  }
})

test('leaving while the audio for a screen is being opened releases it without asking for more', async () => {
  const leave = "sairDaSala(); sala = { cod: 'outra', nome: 'Eu' }"
  for (const wait of ['native', 'loopback']) {
    const p = openPage(wait === 'native' ? { disgalmDesktop: { audioSemDiscord: { disponivel: true } } } : {})
    p.state.disgalmAuth = { guestInvite: () => null }
    p.run("sala = { cod: 'galm', nome: 'Eu' }")
    const v = faixa('video'), a = faixa('audio'), audio = Promise.withResolvers()
    let pickers = 0
    p.capturar(() => { pickers++; return new Stream([v]) })
    if (wait === 'native') {
      p.run("$('semdiscord').checked = true")
      p.state.audioSemDiscord = () => audio.promise
    } else {
      p.run("$('loopdev').value = 'loop'")
      p.state.navigator.mediaDevices.getUserMedia = () => audio.promise
    }
    const open = p.run('adicionarTela()')
    await new Promise(setImmediate)
    p.run(leave)
    audio.resolve(wait === 'native' ? a : new Stream([a]))
    await open
    assert.equal(pickers, wait === 'native' ? 0 : 1)
    assert.equal(a.parada, true)
    assert.equal(v.parada, wait === 'native' ? undefined : true)
    assert.equal(p.run('fontes.lista().length'), 0)
  }
})

test('recapture replaces tracks without changing source id and increments generation', async () => {
  const p = openPage()
  const v = faixa('video'), a = faixa('audio')
  p.capturar(() => new Stream([v, a]))
  await p.run('adicionarTela()')
  const ids = p.run('fontes.lista()').map(f => f.id)
  const v2 = faixa('video'), a2 = faixa('audio')
  p.capturar(() => new Stream([v2, a2]))
  await p.run('recapturar()')
  const depois = p.run('fontes.lista()')
  assert.deepEqual(plain(depois.map(f => f.id)), plain(ids))
  assert.deepEqual(plain(depois.map(f => f.geracao)), [2, 2])
  assert.deepEqual([...depois.map(f => f.track)], [v2, a2])
  assert.deepEqual(p.pc().senders.map(s => s.track), [v2, a2])
  assert.equal(v.parada, true)
  assert.equal(a.parada, true)
  assert.deepEqual(p.anuncios().at(-1).fontes.map(f => f.geracao), [2, 2])
})

test('stopping the screen removes both sources from transport and announcement', async () => {
  const p = openPage()
  p.capturar(() => new Stream([faixa('video'), faixa('audio')]))
  await p.run('adicionarTela()')
  p.capturar(() => new Stream([faixa('video')]))
  await p.run('adicionarTela()')
  assert.equal(p.run('fontes.lista()').length, 3)
  p.run('pararTela(telas[0])')
  const remaining = p.run('fontes.lista()')
  assert.deepEqual(plain(remaining.map(f => f.tipo)), ['tela-video'])
  assert.deepEqual(p.pc().senders.map(s => s.track?.id ?? null).filter(Boolean), [remaining[0].track.id])
  const est = p.anuncios().at(-1)
  assert.deepEqual(est.fontes.map(f => f.id), [remaining[0].id])
  assert.deepEqual(est.idsTelas, [p.run('telas[0].id')])
})

// ---------- receiver side: track against announcement ----------

function receptor() {
  const state = {
    document: { getElementById: () => ({ textContent: '', value: '', hidden: true, classList: { toggle() {} }, remove() {} }),
                querySelector: () => null, addEventListener() {} },
    addEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    RTCPeerConnection: PC, MediaStream: Stream,
  }
  runClient(state)
  for (const f of ['desenharTile', 'focar', 'atualizarParticipantes', 'aplicarQualidade']) state[f] = () => {}
  const run = code => runInNewContext(code, state)
  run("novaPessoa('bbbb0002', 'B')")
  const pessoa = () => run("pessoas.get('bbbb0002')")
  // stop() is irreversible, as in the browser, and is counted.
  const nova = () => {
    const t = { ...faixa('video'), readyState: 'live', paradas: 0, ouvintes: [] }
    t.stop = () => { t.paradas++; t.readyState = 'ended' }
    t.addEventListener = (ev, fn) => { if (ev === 'ended') t.ouvintes.push(fn) }
    return t
  }
  const video = (sid, t = nova()) => { state.receberTrack('bbbb0002', t, { id: sid }); return t }
  const anuncio = estado => state.receberSinal('bbbb0002', { estado: { compartilhando: false, idsTelas: [], idCam: null, ...estado } })
  return { pessoa, video, anuncio, novaPessoa: () => run("novaPessoa('bbbb0002', 'B')") }
}

test('a camera arriving before its announcement waits and disappears only when removed from it', async () => {
  const r = receptor()
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'] })
  r.video('tela')
  assert.deepEqual([...r.pessoa().telas.keys()], ['tela'])

  // alternarCam publishes before announcing: the track may arrive first.
  const cam = r.video('cam')
  assert.equal(r.pessoa().cam.getVideoTracks().length, 0)
  assert.deepEqual([...r.pessoa().telas.keys()], ['tela'])
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'], idCam: 'cam' })
  assert.deepEqual(r.pessoa().cam.getVideoTracks(), [cam])

  // Stopping does not end the receiver's track: the announcement controls it.
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'] })
  assert.equal(r.pessoa().cam.getVideoTracks().length, 0)
  assert.equal(r.pessoa().videos.has('cam'), false)
  await r.anuncio({ compartilhando: false })
  assert.equal(r.pessoa().telas.size, 0)
  assert.equal(r.pessoa().videos.has('tela'), false)
})

test('before the first announcement all video appears as screen; announcement separates camera', async () => {
  const r = receptor()
  const cam = r.video('cam')
  assert.deepEqual([...r.pessoa().telas.keys()], ['cam'])
  await r.anuncio({ idCam: 'cam' })
  assert.deepEqual(r.pessoa().cam.getVideoTracks(), [cam])
  assert.equal(r.pessoa().telas.size, 0)
})

test('video removed from an announcement is discarded even if its track arrives later; the stream can return', async () => {
  const r = receptor()
  // Announced and removed before the track arrives.
  await r.anuncio({ compartilhando: true, idsTelas: ['tarde'] })
  await r.anuncio({ compartilhando: false })
  r.video('tarde')
  assert.equal(r.pessoa().videos.has('tarde'), false)
  assert.equal(r.pessoa().telas.size, 0)

  // Announced, received, removed; another track from the same stream arrives late.
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'] })
  r.video('tela')
  await r.anuncio({ compartilhando: false })
  r.video('tela')
  assert.equal(r.pessoa().videos.has('tela'), false)

  // Readmission: the current announcement wins, even with the id in history.
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'] })
  const volta = r.video('tela')
  assert.deepEqual(r.pessoa().telas.get('tela').getVideoTracks(), [volta])

  // Video never announced waits and becomes a screen when announced.
  r.video('nova')
  assert.equal(r.pessoa().telas.has('nova'), false)
  await r.anuncio({ compartilhando: true, idsTelas: ['tela', 'nova'] })
  assert.ok(r.pessoa().telas.has('nova'))
})

test('a new person starts without the previous connection’s video history', async () => {
  const r = receptor()
  await r.anuncio({ compartilhando: true, idsTelas: ['tela'] })
  await r.anuncio({ compartilhando: false })
  assert.ok(r.pessoa().videosAnunciados.has('tela'))
  r.novaPessoa()
  assert.equal(r.pessoa().videosAnunciados, undefined)
  // Without an announcement from the new connection, the prior one saved by
  // the room still applies; video waits instead of falling through old history.
  r.video('tela')
  assert.equal(r.pessoa().videos.has('tela'), true)
})

// Same connection, same stream: the browser can redeliver the same
// receiver.track, and the readmitted track can arrive before the announcement.
for (const [fonte, anunciar] of [['tela', on => ({ compartilhando: on, idsTelas: on ? ['S'] : [] })],
                                 ['câmera', on => ({ idCam: on ? 'S' : null })]]) {
  const shown = (r, t) => fonte === 'tela' ? r.pessoa().telas.get('S')?.getVideoTracks()[0] === t
                                             : r.pessoa().cam.getVideoTracks()[0] === t
  const noTile = r => fonte === 'tela' ? r.pessoa().telas.size === 0 : r.pessoa().cam.getVideoTracks().length === 0

  test(`${fonte} readmitted with the same id: track before announcement reappears without stop()`, async () => {
    const r = receptor()
    await r.anuncio(anunciar(true))
    const t = r.video('S')
    assert.ok(shown(r, t))
    await r.anuncio(anunciar(false))
    assert.ok(noTile(r))
    assert.equal(r.pessoa().videos.has('S'), false)
    // Readmission: the same track arrives again before the announcement.
    r.video('S', t)
    assert.ok(noTile(r))
    assert.equal(r.pessoa().videos.has('S'), false)
    await r.anuncio(anunciar(true))
    assert.ok(shown(r, t))
    assert.equal(t.paradas, 0)
    assert.equal(t.readyState, 'live')
  })

  test(`${fonte} readmitted with the same id: announcement before track, removal does not stop it`, async () => {
    const r = receptor()
    await r.anuncio(anunciar(true))
    const t = r.video('S')
    await r.anuncio(anunciar(false))
    assert.ok(noTile(r))
    // Without a new track event, the announcement alone promotes the saved track.
    await r.anuncio(anunciar(true))
    assert.ok(shown(r, t))
    await r.anuncio(anunciar(false))
    await r.anuncio(anunciar(true))
    r.video('S', t)
    assert.ok(shown(r, t))
    assert.equal(t.paradas, 0)
  })
}

test('a saved track disappears when ended and when the same track returns with another stream', async () => {
  const r = receptor()
  await r.anuncio({ compartilhando: true, idsTelas: ['A'] })
  const t = r.video('A')
  await r.anuncio({ compartilhando: false })
  assert.equal(r.pessoa().videos.has('A'), false)
  // The reused transceiver delivers the same track with another screen's stream.
  await r.anuncio({ compartilhando: true, idsTelas: ['B'] })
  r.video('B', t)
  await r.anuncio({ compartilhando: true, idsTelas: ['A', 'B'] })
  assert.equal(r.pessoa().telas.has('A'), false)
  assert.equal(r.pessoa().telas.get('B').getVideoTracks()[0], t)

  const u = r.video('C')
  await r.anuncio({ compartilhando: true, idsTelas: ['C'] })
  await r.anuncio({ compartilhando: false })
  for (const fn of u.ouvintes) fn()
  await r.anuncio({ compartilhando: true, idsTelas: ['C'] })
  assert.equal(r.pessoa().telas.has('C'), false)
})

// One association per track: a reused transceiver can deliver the same track
// with another stream before the announcement removes the previous one.
test('a track arriving with another stream before removal does not leave the old stream as an alias', async () => {
  for (const [old, isCam] of [['S1', false], ['C1', true]]) {
    const r = receptor()
    const outra = { compartilhando: true, idsTelas: ['S3'] }
    await r.anuncio(isCam ? { ...outra, idCam: old } : { compartilhando: true, idsTelas: [old, 'S3'] })
    const t = r.video(old), u = r.video('S3')
    r.video('S2', t)                                     // before announcement removes the old one
    assert.deepEqual([...r.pessoa().videos.keys()].sort(), ['S2', 'S3'], old)
    await r.anuncio({ compartilhando: true, idsTelas: ['S2', 'S3'] })
    assert.equal(r.pessoa().videosRetirados.has(old), false, old)
    // Readmitting the old stream does not resurrect the same track in two places.
    await r.anuncio(isCam ? { compartilhando: true, idsTelas: ['S2', 'S3'], idCam: old }
                          : { compartilhando: true, idsTelas: [old, 'S2', 'S3'] })
    assert.equal(r.pessoa().telas.has(old), false, old)
    assert.equal(r.pessoa().cam.getVideoTracks().length, 0, old)
    assert.equal(r.pessoa().telas.get('S2').getVideoTracks()[0], t, old)
    assert.equal(r.pessoa().telas.get('S3').getVideoTracks()[0], u, old)  // the independent one remains
  }
})

test('the same track delivered repeatedly has one ended listener and one association', async () => {
  const r = receptor()
  const t = r.video('S0')
  for (let i = 1; i <= 100; i++) {
    await r.anuncio({ compartilhando: true, idsTelas: [`S${i - 1}`] })
    r.video(`S${i}`, t)
    await r.anuncio({ compartilhando: false })
  }
  assert.equal(t.ouvintes.length, 1)
  assert.equal(r.pessoa().videos.size + r.pessoa().videosRetirados.size, 1)
  for (const fn of t.ouvintes) fn()
  assert.equal(r.pessoa().videos.size + r.pessoa().videosRetirados.size, 0)
})

test('late ended from a replaced track does not remove the current stream occupant', async () => {
  const r = receptor()
  await r.anuncio({ compartilhando: true, idsTelas: ['X'] })
  const a = r.video('X'), b = r.video('X')
  for (const fn of a.ouvintes) fn()
  assert.equal(r.pessoa().telas.get('X')?.getVideoTracks()[0], b)
  assert.equal(r.pessoa().videos.get('X'), b)
})
