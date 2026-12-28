import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readPublic, runClient } from './cliente.js'

// In mesh, stopping screen calls removeTrack on the sender: the track here only
// becomes silent, without 'ended'. The announcement says screen audio ended.
// Received <audio> elements do not enter the DOM, so the stub releases media
// only with pause() and srcObject = null; remove() outside the DOM does nothing,
// as in the browser.

class PC {
  constructor() { Object.assign(this, { connectionState: 'new', signalingState: 'stable', localDescription: null }) }
  createDataChannel() { return { readyState: 'connecting' } }
  addTrack() {}
  getSenders() { return [] }
  close() { this.connectionState = 'closed' }
}

// With `tiles`, desenharTile is real: the tile gets voice and screen sliders as
// inputs with dataset.tipo, and the test manipulates them like a user.
function fixture({ tiles = false, localStorage } = {}) {
  const elements = new Map()
  const $ = id => {
    if (!elements.has(id)) {
      const classes = new Set()
      let html = '', entradas = []
      elements.set(id, { textContent: '', value: '', hidden: true, remove() {},
        style: { setProperty() {} }, setAttribute() {}, append() {},
        get innerHTML() { return html },
        set innerHTML(h) {
          html = h
          entradas = [...h.matchAll(/data-tipo="([^"]+)"/g)].map(m => ({ dataset: { tipo: m[1] }, value: '' }))
        },
        querySelector: () => null,
        querySelectorAll: s => s === '.vols input' ? entradas : [],
        classList: { classes, toggle: (c, on) => on ? classes.add(c) : classes.delete(c), remove: c => classes.delete(c),
                     contains: c => classes.has(c) } })
    }
    return elements.get(id)
  }
  const audios = []
  const createElement = tag => {
    let src = null
    const el = { tag, paused: true, volume: 1, remove() {}, track: null,
                 get srcObject() { return src },
                 set srcObject(s) { src = s; if (s) this.track = s.getAudioTracks()[0] },   // de qual track ele nasceu
                 pause() { this.paused = true }, play() { this.paused = false; return Promise.resolve() } }
    if (tag === 'audio') audios.push(el)
    return el
  }
  // Meter: each sample's level comes from the track feeding the context.
  const contextos = []
  class AudioContext {
    constructor() { this.closed = false; contextos.push(this) }
    resume() {}
    close() { this.closed = true }
    createAnalyser() {
      return { fftSize: 0, getFloatTimeDomainData(buf) {
        const track = this.stream.getAudioTracks()[0]
        buf.fill(track?.nivel ?? 0)
        if (track?.silentTail) buf.fill(0, -track.silentTail)
      } }
    }
    createMediaStreamSource(stream) {
      this.fonte = { stream, desconectada: false, connect(an) { an.stream = stream }, disconnect() { this.desconectada = true } }
      return this.fonte
    }
  }
  // Meter ticks go into `frames`; other client timers do not run.
  let frames = new Map(), next = 0, medidorMs = null, rafs = 0
  const sockets = []
  class WS {
    constructor(url) { this.url = new URL(url); this.readyState = 0; this.enviadas = []; sockets.push(this) }
    send(m) { this.enviadas.push(JSON.parse(m)) }
    close() { this.readyState = 3 }
  }
  let uuid = 0
  const state = {
    document: { getElementById: $, querySelector: () => null, addEventListener() {}, createElement },
    addEventListener() {}, setInterval() {}, clearInterval() {},
    setTimeout: (f, ms) => { if (ms !== medidorMs) return 0; frames.set(++next, f); return next },
    clearTimeout: n => frames.delete(n),
    requestAnimationFrame: () => ++rafs, cancelAnimationFrame() {},
    AudioContext, WebSocket: WS, RTCPeerConnection: PC,
    MediaStream: class { constructor(t = []) { this.t = t } getVideoTracks() { return [] } getAudioTracks() { return this.t } getTracks() { return this.t } },
    disgalmAuth: { currentToken: () => 'teste', accessToken: async () => 'teste', isGuest: () => false,
                   member: () => true, guestInvite: () => null },
    location: { protocol: 'https:', host: 'disgalm.test' }, URLSearchParams, URL,
    sessionStorage: { getItem: () => null, setItem() {} }, localStorage,
    crypto: { randomUUID: () => `aba-${++uuid}` }, alert() {},
  }
  runClient(state)
  medidorMs = runInNewContext('typeof MEDIDOR_MS === "number" ? MEDIDOR_MS : null', state)
  for (const f of [...tiles ? [] : ['desenharTile'], 'focar', 'classificarVideo', 'atualizarParticipantes',
                   'aplicarQualidade', 'redividir'])
    state[f] = () => {}
  const run = code => runInNewContext(code, state)
  run("sala = { cod: 'galm', nome: 'Eu' }")
  run('conectar()')
  const ws = sockets.at(-1)
  ws.readyState = 1; ws.onopen?.()
  ws.onmessage({ data: JSON.stringify({ t: 'welcome', id: 'aaaa0001', peers: [{ id: 'bbbb0002', name: 'B' }] }) })

  const par = 'bbbb0002'
  const track = (nivel = 0, kind = 'audio') => {
    const ouvintes = {}
    const t = { kind, muted: false, readyState: 'live', nivel, stops: 0, stop() { t.stops++ },
                addEventListener: (tipo, f) => { (ouvintes[tipo] ??= []).push(f) },
                encerrar: () => { for (const f of ouvintes.ended ?? []) f() },
                ouvintesFim: () => (ouvintes.ended ?? []).length }
    return t
  }
  const receber = (t, streamId) => {
    state.__track = t
    run(`receberTrack('${par}', __track, { id: '${streamId}' })`)
  }
  const doStream = t => audios.findLast(el => el.track === t)   // o <audio> mais novo da track
  const anunciar = estado => run(`receberSinal('${par}', ${JSON.stringify({ de: 'x', estado })})`)
  const tipos = () => run(`[...pessoas.get('${par}').audios].map(([sid, a]) => sid + ':' + a.tipo).join(',')`)
  const tamanho = () => run(`pessoas.get('${par}').audios.size`)
  const ligado = el => !!el.srcObject && !el.paused
  const vivos = () => audios.filter(ligado)
  const quadro = () => { const fs = [...frames.values()]; frames = new Map(); for (const f of fs) f() }
  const pendentes = () => [...frames.keys()]
  const rodarQuadro = n => { const f = frames.get(n); frames.delete(n); f() }
  const falando = () => $('t-' + par).classList.classes.has('falando')
  const abertos = () => contextos.filter(c => !c.closed)
  const recriar = () => run(`removerPessoa('${par}'); novaPessoa('${par}', 'B')`)
  // Where the track is associated, playing or removed.
  const associacoes = t => {
    state.__alvo = t
    return JSON.parse(run(`JSON.stringify((p => [...[...p.audios].filter(([, a]) => a.track === __alvo).map(([sid]) => sid),
                       ...[...p.retirados].filter(([, x]) => x === __alvo).map(([sid]) => 'retirado:' + sid)])(pessoas.get('${par}')))`))
  }
  const vivosDe = t => audios.filter(el => el.track === t && ligado(el)).length
  // Tile voice or screen slider as left by desenharTile.
  const slider = tipo => $('t-' + par).querySelectorAll('.vols input').find(i => i.dataset.tipo === tipo)
  return { state, run, receber, anunciar, tipos, tamanho, vivos, ligado, doStream, audios, track, $, slider,
           quadro, pendentes, rodarQuadro, frames: () => frames.size, rafs: () => rafs, medidorMs, falando, contextos, abertos, recriar, associacoes, vivosDe }
}

test('stopping screen without ended turns off its audio and keeps voice', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.track(), tela = f.track()
  f.receber(voz, 'voz')
  f.receber(tela, 'tela-1')
  assert.equal(f.tipos(), 'voz:voz,tela-1:tela')
  const screenEl = f.doStream(tela), voiceEl = f.doStream(voz)

  await f.anunciar({ compartilhando: false, idsTelas: [] })
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(screenEl.paused, true)
  assert.equal(screenEl.srcObject, null)
  assert.equal(f.ligado(voiceEl), true)
  assert.deepEqual(f.vivos(), [voiceEl])
})

test('20 screen on/off cycles do not accumulate audio', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  f.receber(f.track(), 'voz')
  for (let i = 1; i <= 20; i++) {
    await f.anunciar({ compartilhando: true, idsTelas: [`tela-${i}`] })
    f.receber(f.track(), `tela-${i}`)
    assert.equal(f.tamanho(), 2)
    await f.anunciar({ compartilhando: false, idsTelas: [] })
    assert.equal(f.tamanho(), 1)
    assert.equal(f.vivos().length, 1)
  }
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.audios.length, 21)
  assert.equal(f.abertos().length, 1)
})

test('without an announcement, or with an old one without screen, voice remains', async () => {
  const f = fixture()
  f.receber(f.track(), 'voz')
  f.receber(f.track(), 'outro')
  assert.equal(f.tipos(), 'voz:voz,outro:voz')
  await f.anunciar({ compartilhando: false })        // old client: no idsTelas
  assert.equal(f.tipos(), 'voz:voz,outro:voz')
  assert.equal(f.vivos().length, 2)
})

test('a new track in the same stream turns off the old one; deafen silences voice', async () => {
  const f = fixture()
  const velha = f.track()
  f.receber(velha, 'voz')
  const oldEl = f.doStream(velha)
  const nova = f.track()
  f.receber(nova, 'voz')
  assert.equal(f.tamanho(), 1)
  assert.equal(oldEl.srcObject, null)
  assert.equal(oldEl.paused, true)
  assert.deepEqual(f.vivos(), [f.doStream(nova)])
  f.run("surdo = true; aplicarVolumes('bbbb0002')")
  assert.deepEqual(f.vivos().filter(el => el.volume !== 0), [])
  // A late 'ended' from the old track does not remove the new one.
  velha.encerrar()
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.ligado(f.doStream(nova)), true)
})

test('ended turns off audio', () => {
  const f = fixture()
  const t = f.track()
  f.receber(t, 'voz')
  t.encerrar()
  assert.equal(f.tamanho(), 0)
  assert.equal(f.doStream(t).paused, true)
  assert.equal(f.doStream(t).srcObject, null)
  assert.equal(f.abertos().length, 0)
})

test('removing a person turns off all their audio', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['tela-1'] })
  f.receber(f.track(), 'voz')
  f.receber(f.track(), 'tela-1')
  f.recriar()
  assert.equal(f.tamanho(), 0)
  assert.equal(f.audios.length, 2)
  for (const el of f.audios) {
    assert.equal(el.paused, true)
    assert.equal(el.srcObject, null)
  }
  assert.equal(f.abertos().length, 0)
})

test('a recreated person without screen in the announcement forgets the former screen stream', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  f.recriar()
  const voz = f.track()
  f.receber(voz, 'S')                                // new generation: S is now just a stream
  assert.equal(f.tipos(), 'S:voz')
  assert.equal(f.ligado(f.doStream(voz)), true)
})

// Voice level fluctuates around the threshold; without slack the ring flashed
// several times per second and each change animated the tile: half the CPU of
// a voice-only call.
test('the ring lights immediately and clears only after the silence hold', () => {
  const f = fixture()
  const voz = f.track(0)
  f.receber(voz, 'voz')
  const trocas = []
  for (let i = 0; i < 40; i++) {
    voz.nivel = i % 2 ? 0 : 1                        // oscillates at each measurement
    f.quadro()
    if (trocas.at(-1) !== f.falando()) trocas.push(f.falando())
  }
  assert.deepEqual(trocas, [true])                   // lit once and stayed on
  voz.nivel = 1
  f.quadro()
  voz.nivel = 0
  const ticks = f.run('SEGURA_MS / MEDIDOR_MS')
  for (let i = 1; i < ticks; i++) { f.quadro(); assert.equal(f.falando(), true, `apagou no tick ${i}`) }
  f.quadro()
  assert.equal(f.falando(), false)
})

test('the speech meter still hears voice preceding a 20 ms gap at 48 kHz', () => {
  const f = fixture()
  const voice = f.track(0.1)
  voice.silentTail = 960
  f.receber(voice, 'voz')
  f.quadro()
  assert.equal(f.falando(), true)
})

test('the speech meter samples by timer without following vsync', () => {
  const f = fixture()
  f.receber(f.track(1), 'voz')
  for (let i = 0; i < 5; i++) f.quadro()
  assert.equal(f.falando(), true)
  assert.equal(f.rafs(), 0)
  assert.equal(f.frames(), 1)
  assert.ok(f.medidorMs >= 50, `medidor a cada ${f.medidorMs} ms`)
})

test('the old person’s meter stops when another takes the id', () => {
  const f = fixture()
  f.receber(f.track(0), 'voz')
  const [old] = f.pendentes()
  const oldSource = f.contextos[0].fonte
  // Replace the person without removerPessoa: nobody calls the canceller.
  f.run("pessoas.delete('bbbb0002'); novaPessoa('bbbb0002', 'B')")
  f.receber(f.track(1), 'voz')
  assert.equal(f.falando(), true)
  f.rodarQuadro(old)
  assert.equal(f.contextos.length, 1)
  assert.equal(oldSource.desconectada, true)
  assert.equal(f.frames(), 1)
  assert.equal(f.abertos().length, 1)
  assert.equal(f.falando(), true)                    // old person does not clear the new ring
})

test('screen audio arriving after announcement removal is discarded; readmission restores it', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  f.receber(f.track(), 'voz')
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  const late = f.track()
  f.receber(late, 'S')                             // first S arrival, already outside announcement
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.doStream(late), undefined)        // nem chega a tocar

  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  const nova = f.track()
  f.receber(nova, 'S')
  assert.equal(f.tipos(), 'voz:voz,S:tela')
  late.encerrar()                                  // old ended does not remove the readmitted track
  assert.equal(f.tipos(), 'voz:voz,S:tela')
  assert.equal(f.vivos().length, 2)
})

test('old announcement (streamId, idTela2): stopped screen does not return as voice', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, streamId: 's1', idTela2: 's2' })
  f.receber(f.track(), 'voz')
  f.receber(f.track(), 's1')
  f.receber(f.track(), 's2')
  assert.equal(f.tipos(), 'voz:voz,s1:tela,s2:tela')
  await f.anunciar({ compartilhando: true, streamId: 's2' })   // the second becomes the first
  assert.equal(f.tipos(), 'voz:voz,s2:tela')
  f.receber(f.track(), 's1')
  assert.equal(f.tipos(), 'voz:voz,s2:tela')
  assert.equal(f.vivos().length, 2)
})

test('a recreated person knows the current announcement’s screens', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  f.recriar()
  f.receber(f.track(), 'voz')
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  f.receber(f.track(), 'S')
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.vivos().length, 1)
})

test('the ring follows voice even when screen arrives first', async () => {
  const f = fixture()
  const tela = f.track(1), voz = f.track(0)          // tela alta, voz calada
  f.receber(tela, 'S')                               // no announcement yet: looks like voice
  f.receber(voz, 'voz')
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  assert.equal(f.abertos().length, 1)
  assert.equal(f.contextos[0].closed, true)
  assert.equal(f.contextos[0].fonte.desconectada, true)
  assert.equal(f.abertos()[0].fonte.stream.t[0], voz)
  f.quadro()
  assert.equal(f.falando(), false)
  voz.nivel = 1
  f.quadro()
  assert.equal(f.falando(), true)
  assert.equal(f.frames(), 1)

  await f.anunciar({ compartilhando: false, idsTelas: [] })
  assert.equal(f.abertos().length, 1)
  assert.equal(f.frames(), 1)
})

test('replacing voice or recreating a person leaves no old meter', async () => {
  const f = fixture()
  f.receber(f.track(1), 'voz')
  f.quadro()
  assert.equal(f.falando(), true)
  f.receber(f.track(0), 'voz')                       // replaces in the same stream
  assert.equal(f.abertos().length, 1)
  assert.equal(f.frames(), 1)
  f.quadro()
  assert.equal(f.falando(), false)

  f.recriar()                                        // same id, before the next frame
  assert.equal(f.abertos().length, 0)
  assert.equal(f.frames(), 0)
  f.receber(f.track(1), 'voz')
  f.quadro()
  assert.equal(f.abertos().length, 1)
  assert.equal(f.frames(), 1)
  assert.equal(f.falando(), true)
})

// Removal and readmission of the same stream with the same track: the current
// sender does not do this (each screen is a new getDisplayMedia), but event
// order must not decide whether audio returns.
async function removal(f) {
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  const voz = f.track(), tela = f.track()
  f.receber(voz, 'voz')
  f.receber(tela, 'S')
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  assert.ok(!f.tipos().split(',').includes('S:tela'))
  assert.equal(f.ligado(f.doStream(tela)), false)
  return { voz, tela }
}

const readmitted = (f, { voz, tela }) => {
  assert.equal(f.tipos(), 'voz:voz,S:tela')
  assert.equal(f.ligado(f.doStream(tela)), true)
  assert.equal(f.ligado(f.doStream(voz)), true)
  assert.equal(f.vivos().length, 2)
  assert.equal(tela.stops + voz.stops, 0)
}

test('readmission: announcement then the same track', async () => {
  const f = fixture()
  const t = await removal(f)
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  readmitted(f, t)
  f.receber(t.tela, 'S')
  readmitted(f, t)
})

test('readmission: the same track then announcement', async () => {
  const f = fixture()
  const t = await removal(f)
  f.receber(t.tela, 'S')
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.vivos().length, 1)
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  readmitted(f, t)
})

test('removed audio disappears on ended and on person recreation', async () => {
  const f = fixture()
  const t = await removal(f)
  t.tela.encerrar()
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  assert.equal(f.tipos(), 'voz:voz')

  const g = fixture()
  const u = await removal(g)
  g.recriar()
  await g.anunciar({ compartilhando: true, idsTelas: ['S'] })
  assert.equal(g.tamanho(), 0)
  assert.equal(g.vivos().length, 0)
  assert.equal(u.tela.stops + u.voz.stops, 0)
})

// One active association per track. A track removed from S and delivered with
// another stream belongs only to the new stream: readmitting S does not replay it.
for (const destino of ['S2', 'mic2'])
  for (const ordem of ['anúncio antes', 'evento antes']) {
    test(`removed S track returning as ${destino} (${ordem}) does not reappear in S`, async () => {
      const f = fixture()
      const outra = f.track()                        // another mic, which must not change
      f.receber(outra, 'outra')
      const ids = destino === 'S2' ? ['S2'] : []
      let t
      if (ordem === 'anúncio antes') {
        t = await removal(f)
        f.receber(t.tela, destino)
        await f.anunciar({ compartilhando: ids.length > 0, idsTelas: ids })
      } else {
        await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
        t = { voz: f.track(), tela: f.track() }
        f.receber(t.voz, 'voz')
        f.receber(t.tela, 'S')
        f.receber(t.tela, destino)                   // before the announcement removing S
        await f.anunciar({ compartilhando: ids.length > 0, idsTelas: ids })
      }
      await f.anunciar({ compartilhando: true, idsTelas: ['S', ...ids] })   // S readmitida
      const tipo = destino === 'S2' ? 'tela' : 'voz'
      assert.deepEqual(f.associacoes(t.tela), [destino])
      assert.equal(f.vivosDe(t.tela), 1)
      assert.equal(f.tipos().split(',').sort().join(), ['outra:voz', 'voz:voz', `${destino}:${tipo}`].sort().join())
      assert.equal(f.vivosDe(outra), 1)
      assert.equal(f.vivosDe(t.voz), 1)
      assert.equal(t.tela.stops + t.voz.stops + outra.stops, 0)
    })
  }

test('the same track in 100 screen streams has only one association', async () => {
  const f = fixture()
  const voz = f.track(), t = f.track()
  f.receber(voz, 'voz')
  const ids = []
  for (let i = 0; i < 100; i++) {
    ids.push(`S${i}`)
    await f.anunciar({ compartilhando: true, idsTelas: [`S${i}`] })
    f.receber(t, `S${i}`)
    await f.anunciar({ compartilhando: false, idsTelas: [] })
    assert.ok(f.associacoes(t).length <= 1)
  }
  assert.deepEqual(f.associacoes(t), ['retirado:S99'])
  await f.anunciar({ compartilhando: true, idsTelas: ids })   // all restored
  assert.deepEqual(f.associacoes(t), ['S99'])
  assert.equal(f.vivosDe(t), 1)
  assert.equal(f.vivosDe(voz), 1)
  assert.equal(t.stops, 0)
})

test('100 deliveries of the same track register one ended listener', () => {
  const f = fixture()
  const t = f.track()
  for (let i = 0; i < 100; i++) f.receber(t, 'voz')
  assert.equal(t.ouvintesFim(), 1)
  assert.equal(f.tipos(), 'voz:voz')
  assert.equal(f.vivosDe(t), 1)
  t.encerrar()
  assert.equal(f.tamanho(), 0)
  assert.equal(f.vivosDe(t), 0)
})

// Only browser storage survives between clients. Open the mic through the same
// path as a room join so the test observes the track handed to the transport.
function audioProfile() {
  const saved = new Map()
  const localStorage = {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
    removeItem: key => saved.delete(key),
  }
  return async ({ micAvailable = true } = {}) => {
    const f = fixture({ localStorage })
    const mic = { kind: 'audio', enabled: true }
    f.run('bip = () => {}')
    f.run('globalThis').openMic = async () => {
      if (!micAvailable) throw new Error('No microphone')
      return { stream: { getAudioTracks: () => [mic] }, setMuted(muted) { mic.enabled = !muted } }
    }
    await f.run('getMic()')
    const voice = f.track()
    f.receber(voice, 'voice')
    return { mic: f.run('micSource?.track'), voice: f.doStream(voice), $: f.$ }
  }
}

test('mute persists across restarts and can be cleared again', async () => {
  const open = audioProfile()
  const first = await open()
  assert.equal(first.mic.enabled, true)
  first.$('b-mic').onclick()
  const next = await open()
  assert.equal(next.mic.enabled, false)
  assert.equal(next.$('b-mic').title, 'Ativar microfone')
  assert.equal(next.voice.volume, 1)
  next.$('b-mic').onclick()
  assert.equal((await open()).mic.enabled, true)
})

for (const muted of [false, true]) {
  test(`deafen survives restart and restores a previously ${muted ? 'muted' : 'live'} mic`, async () => {
    const open = audioProfile()
    const first = await open()
    if (muted) first.$('b-mic').onclick()
    first.$('b-surdo').onclick()
    const next = await open()
    assert.equal(next.mic.enabled, false)
    assert.equal(next.voice.volume, 0)
    assert.equal(next.$('b-surdo').title, 'Ativar vozes')
    next.$('b-surdo').onclick()
    assert.equal(next.mic.enabled, !muted)
    const last = await open()
    assert.equal(last.mic.enabled, !muted)
    assert.equal(last.voice.volume, 1)
  })
}

test('opening the mic while deafened clears both choices on the next join', async () => {
  const open = audioProfile()
  const first = await open()
  first.$('b-mic').onclick()
  first.$('b-surdo').onclick()
  const next = await open()
  next.$('b-mic').onclick()
  assert.equal(next.mic.enabled, true)
  assert.equal(next.voice.volume, 1)
  const last = await open()
  assert.equal(last.mic.enabled, true)
  assert.equal(last.voice.volume, 1)
})

test('the last audio change saves both choices from the same tab', async () => {
  const open = audioProfile()
  const first = await open(), second = await open()
  first.$('b-mic').onclick()
  second.$('b-surdo').onclick()
  const next = await open()
  assert.equal(next.voice.volume, 0)
  next.$('b-surdo').onclick()
  assert.equal(next.mic.enabled, true)
})

test('deafening without a microphone preserves the saved mute when it returns', async () => {
  const open = audioProfile()
  const first = await open()
  first.$('b-mic').onclick()
  const missing = await open({ micAvailable: false })
  missing.$('b-surdo').onclick()
  assert.equal(missing.$('b-mic').disabled, true)
  assert.equal(missing.$('b-mic').title, 'Microfone indisponível')
  const next = await open()
  assert.equal(next.voice.volume, 0)
  next.$('b-surdo').onclick()
  assert.equal(next.mic.enabled, false)
})

// Deafen silences only others' voice; screen audio stays at each chosen volume.
// Use buttons as a user would: deafen also mutes the microphone.
function preparar(opcoes) {
  const f = fixture(opcoes)
  const mic = { kind: 'audio', enabled: true, getSettings: () => ({}) }
  f.run("novaPessoa('cccc0003', 'C'); bip = () => {}; controle = () => {}")
  f.run('globalThis').__mic = mic
  f.run('micStream = new MediaStream([__mic]); mic = { parar() {}, setMuted(mudo) { __mic.enabled = !mudo } }')
  const anunciarA = (id, estado) => f.run(`receberSinal('${id}', ${JSON.stringify({ de: 'x', estado })})`)
  const receberEm = (id, sid) => {
    const t = f.track()
    f.run('globalThis').__t = t
    f.run(`receberTrack('${id}', __t, { id: '${sid}' })`)
    return t
  }
  const vol = (id, tipo, v) => f.run(`pessoas.get('${id}').volumes.${tipo} = ${v}; aplicarVolumes('${id}')`)
  const clicar = b => f.run(`$('${b}').onclick()`)
  const surdo = () => f.run('surdo')
  return { f, mic, anunciarA, receberEm, vol, clicar, surdo }
}

test('deafen silences everyone’s voice and preserves screen volumes; undeafen restores', async () => {
  const { f, mic, anunciarA, receberEm, vol, clicar, surdo } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-b'] })
  await anunciarA('cccc0003', { compartilhando: true, idsTelas: ['tela-c'] })
  const voiceB = f.doStream(receberEm('bbbb0002', 'voz-b')), screenB = f.doStream(receberEm('bbbb0002', 'tela-b'))
  const voiceC = f.doStream(receberEm('cccc0003', 'voz-c')), screenC = f.doStream(receberEm('cccc0003', 'tela-c'))
  vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.25)
  vol('cccc0003', 'voz', 0.8); vol('cccc0003', 'tela', 0.5)

  clicar('b-surdo')
  assert.equal(surdo(), true)
  assert.deepEqual([voiceB.volume, voiceC.volume], [0, 0])
  assert.deepEqual([screenB.volume, screenC.volume], [0.25, 0.5])
  assert.ok([voiceB, screenB, voiceC, screenC].every(f.ligado))
  // Deafen still mutes the user's microphone, as before.
  assert.equal(mic.enabled, false)

  clicar('b-surdo')
  assert.equal(surdo(), false)
  assert.deepEqual([voiceB.volume, screenB.volume, voiceC.volume, screenC.volume], [0.6, 0.25, 0.8, 0.5])
  assert.equal(mic.enabled, true)
})

test('screen arriving during deafen plays at screen volume; new voice stays silent', async () => {
  const { f, anunciarA, receberEm, vol, clicar } = preparar()
  await anunciarA('bbbb0002', { compartilhando: false, idsTelas: [] })
  vol('bbbb0002', 'tela', 0.3)
  clicar('b-surdo')
  const voz = f.doStream(receberEm('bbbb0002', 'voz'))
  assert.equal(voz.volume, 0)
  // Announcement before track.
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const screen1 = f.doStream(receberEm('bbbb0002', 'tela-1'))
  assert.equal(screen1.volume, 0.3)
  // Track before announcement: provisionally silent voice, becomes screen on announcement.
  const screen2 = f.doStream(receberEm('bbbb0002', 'tela-2'))
  assert.equal(screen2.volume, 0)
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1', 'tela-2'] })
  assert.equal(f.tipos(), 'voz:voz,tela-1:tela,tela-2:tela')
  assert.deepEqual([voz.volume, screen1.volume, screen2.volume], [0, 0.3, 0.3])
})

test('a removed screen returning during deafen returns at screen volume', async () => {
  const { f, anunciarA, receberEm, vol, clicar } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  receberEm('bbbb0002', 'voz')
  const t = receberEm('bbbb0002', 'tela-1')
  vol('bbbb0002', 'tela', 0.7)
  clicar('b-surdo')
  await anunciarA('bbbb0002', { compartilhando: false, idsTelas: [] })
  assert.equal(f.tipos(), 'voz:voz')
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  assert.equal(f.tipos(), 'voz:voz,tela-1:tela')
  assert.equal(f.doStream(t).volume, 0.7)
  assert.equal(f.ligado(f.doStream(t)), true)
})

test('volume changed during deafen applies immediately to screen and on undeafen to voice', async () => {
  const { f, anunciarA, receberEm, clicar } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0, 1])
  // Screen via stage slider with person focused; voice directly in saved volume.
  f.run("foco = 'bbbb0002'")
  f.run("$('palco-vol').oninput({ target: { value: '0.4' } })")
  f.run("pessoas.get('bbbb0002').volumes.voz = 0.5; aplicarVolumes('bbbb0002')")
  assert.deepEqual([voz.volume, tela.volume], [0, 0.4])
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0.5, 0.4])
})

test('muting the mic does not change what is heard', async () => {
  const { f, mic, anunciarA, receberEm, vol, clicar, surdo } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.25)
  clicar('b-mic')
  assert.equal(mic.enabled, false)
  assert.equal(surdo(), false)
  assert.deepEqual([voz.volume, tela.volume], [0.6, 0.25])
  clicar('b-mic')
  assert.equal(mic.enabled, true)
  assert.deepEqual([voz.volume, tela.volume], [0.6, 0.25])
})

test('deafen with mic already muted returns muted; opening mic undeafens without changing screen', async () => {
  const { f, mic, anunciarA, receberEm, vol, clicar, surdo } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.25)
  clicar('b-mic')
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume, mic.enabled], [0, 0.25, false])
  clicar('b-surdo')
  assert.deepEqual([surdo(), voz.volume, tela.volume, mic.enabled], [false, 0.6, 0.25, false])
  // Via mic: undeafen and open the mic.
  clicar('b-surdo')
  clicar('b-mic')
  assert.deepEqual([surdo(), voz.volume, tela.volume, mic.enabled], [false, 0.6, 0.25, true])
})

// A removed track returning as voice: without another voice, the ring starts
// measuring this track.
test('a removed screen track returning as voice receives the speech meter', async () => {
  const f = fixture()
  await f.anunciar({ compartilhando: true, idsTelas: ['S'] })
  const t = f.track(1)
  f.receber(t, 'S')
  assert.equal(f.tipos(), 'S:tela')
  await f.anunciar({ compartilhando: false, idsTelas: [] })
  assert.deepEqual(f.associacoes(t), ['retirado:S'])
  assert.equal(f.abertos().length, 0)
  f.receber(t, 'mic2')
  assert.equal(f.tipos(), 'mic2:voz')
  assert.equal(f.abertos().length, 1)
  assert.equal(f.abertos()[0].fonte.stream.t[0], t)
  f.quadro()
  assert.equal(f.falando(), true)
})

// There is one 'ended' listener per track, but ending must apply to the person
// present now, not whoever existed when the track arrived.
test('ended on a track redelivered after recreation releases the new person’s audio', () => {
  const f = fixture()
  const t = f.track()
  f.receber(t, 'voz')
  f.recriar()
  f.receber(t, 'voz')
  assert.equal(t.ouvintesFim(), 1)
  assert.equal(f.vivosDe(t), 1)
  t.encerrar()
  assert.equal(f.tamanho(), 0)
  assert.equal(f.vivosDe(t), 0)
})

test('ended on video redelivered after recreation removes it from the new person', () => {
  const f = fixture()
  const t = f.track(0, 'video')
  const videos = () => f.run("[...pessoas.get('bbbb0002').videos.keys()].join()")
  f.receber(t, 'S')
  f.recriar()
  f.receber(t, 'S')
  assert.equal(videos(), 'S')
  t.encerrar()
  assert.equal(videos(), '')
})

// P11: my chosen volume for someone belongs to me, not the connection. Their
// F5 or a new-instance offer recreates the person with the same identity.
test('volumes and individual silence survive person recreation', async () => {
  const { f, anunciarA, receberEm, vol } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  receberEm('bbbb0002', 'voz'); receberEm('bbbb0002', 'tela-1')
  vol('bbbb0002', 'voz', 0); vol('bbbb0002', 'tela', 0.4)
  f.recriar()
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  assert.deepEqual([voz.volume, tela.volume], [0, 0.4])
  assert.ok([voz, tela].every(f.ligado))
  // Someone never adjusted remains at 1.
  const voiceC = f.doStream(receberEm('cccc0003', 'voz-c'))
  f.run("removerPessoa('cccc0003'); novaPessoa('cccc0003', 'C')")
  assert.equal(f.doStream(receberEm('cccc0003', 'voz-c')).volume, 1)
  assert.equal(voiceC.volume, 1)
})

// F5 gives a person a new id; the server sends the same tab hash alongside it.
test('person F5: new id with the same tab hash returns with chosen volume', async () => {
  const { f, receberEm, vol } = preparar()
  const msg = m => f.run(`ws.onmessage({ data: ${JSON.stringify(JSON.stringify(m))} })`)
  msg({ t: 'peer-join', id: 'dddd0004', name: 'D', abaHash: 'hash-d' })
  receberEm('dddd0004', 'voz-d')
  vol('dddd0004', 'voz', 0); vol('dddd0004', 'tela', 0.3)
  msg({ t: 'peer-left', id: 'dddd0004', volta: false })
  msg({ t: 'peer-join', id: 'eeee0005', name: 'D', abaHash: 'hash-d' })
  assert.deepEqual(JSON.parse(f.run("JSON.stringify(pessoas.get('eeee0005').volumes)")), { voz: 0, tela: 0.3 })
  assert.equal(f.doStream(receberEm('eeee0005', 'voz-d2')).volume, 0)
  // Another tab is another person: starts at 1 even with the same name.
  msg({ t: 'peer-join', id: 'ffff0006', name: 'D', abaHash: 'hash-f' })
  assert.equal(f.run("pessoas.get('ffff0006').volumes.voz"), 1)
  // Leaving the room also forgets the hash: the same id returns at 1.
  f.run('sairDaSala()')
  f.run("novaPessoa('eeee0005', 'D')")
  assert.equal(f.run("pessoas.get('eeee0005').volumes.voz"), 1)
})

test('leaving the room forgets chosen volumes', async () => {
  const { f, receberEm, vol } = preparar()
  receberEm('bbbb0002', 'voz')
  vol('bbbb0002', 'voz', 0.2)
  f.run('sairDaSala()')
  f.run("novaPessoa('bbbb0002', 'B')")                // same person on the next join
  assert.equal(f.run("pessoas.get('bbbb0002').volumes.voz"), 1)
})

test('volume 0 remains 0 through deafen, undeafen and recreation', async () => {
  const { f, anunciarA, receberEm, vol, clicar } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  vol('bbbb0002', 'voz', 0); vol('bbbb0002', 'tela', 0)
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0, 0])
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0, 0])
  f.recriar()
  const voz2 = f.doStream(receberEm('bbbb0002', 'voz')), screen2 = f.doStream(receberEm('bbbb0002', 'tela-1'))
  assert.deepEqual([voz2.volume, screen2.volume], [0, 0])
})

test('deafen without a mic track silences voices, retains screen and restores', async () => {
  const { f, anunciarA, receberEm, vol, clicar, surdo } = preparar()
  f.run('micStream = null')
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.25)
  clicar('b-surdo')
  assert.deepEqual([surdo(), voz.volume, tela.volume], [true, 0, 0.25])
  assert.equal(f.$('b-mic').classList.contains('cortado'), true)
  clicar('b-surdo')
  assert.deepEqual([surdo(), voz.volume, tela.volume], [false, 0.6, 0.25])
  assert.equal(f.$('b-mic').classList.contains('cortado'), false)
})

for (const ordem of ['track antes', 'anúncio antes'])
  test(`the same screen track redelivered during deafen (${ordem}) returns at screen volume`, async () => {
    const { f, anunciarA, receberEm, vol, clicar } = preparar()
    await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
    const voz = f.doStream(receberEm('bbbb0002', 'voz'))
    const t = receberEm('bbbb0002', 'tela-1')
    vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.7)
    clicar('b-surdo')
    await anunciarA('bbbb0002', { compartilhando: false, idsTelas: [] })
    const redeliver = () => { f.run('globalThis').__t = t; f.run("receberTrack('bbbb0002', __t, { id: 'tela-1' })") }
    if (ordem === 'track antes') redeliver()
    await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
    if (ordem === 'anúncio antes') redeliver()
    assert.equal(f.tipos(), 'voz:voz,tela-1:tela')
    assert.equal(f.vivosDe(t), 1)
    assert.deepEqual([voz.volume, f.doStream(t).volume], [0, 0.7])
    clicar('b-surdo')
    assert.deepEqual([voz.volume, f.doStream(t).volume], [0.6, 0.7])
  })

test('person recreated during deafen: voice silent, screen at chosen volume', async () => {
  const { f, anunciarA, receberEm, vol, clicar } = preparar()
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  receberEm('bbbb0002', 'voz'); receberEm('bbbb0002', 'tela-1')
  vol('bbbb0002', 'voz', 0.6); vol('bbbb0002', 'tela', 0.25)
  clicar('b-surdo')
  f.recriar()
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  assert.deepEqual([voz.volume, tela.volume], [0, 0.25])
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0.6, 0.25])
})

// A track without a stream falls back to voice (known limitation): silent when
// deafened and restored at voice volume.
test('audio without a stream plays as voice and follows deafen', () => {
  const { f, vol, clicar } = preparar()
  const t = f.track()
  f.run('globalThis').__t = t
  f.run("receberTrack('bbbb0002', __t, undefined)")
  assert.equal(f.tipos(), 'sem-stream:voz')
  const el = f.doStream(t)
  vol('bbbb0002', 'voz', 0.5)
  clicar('b-surdo')
  assert.equal(el.volume, 0)
  clicar('b-surdo')
  assert.equal(el.volume, 0.5)
})

// Tile sliders via DOM: changing them updates <audio> and saved volume, and
// the redrawn tile (including after person recreation) shows the chosen value.
test('tile sliders change volume and survive redraw and recreation', async () => {
  const { f, anunciarA, receberEm, clicar } = preparar({ tiles: true })
  await anunciarA('bbbb0002', { compartilhando: true, idsTelas: ['tela-1'] })
  const voz = f.doStream(receberEm('bbbb0002', 'voz')), tela = f.doStream(receberEm('bbbb0002', 'tela-1'))
  const move = (tipo, v) => { const i = f.slider(tipo); i.value = v; i.oninput() }
  move('voz', '0.3'); move('tela', '0')
  assert.deepEqual([voz.volume, tela.volume], [0.3, 0])
  assert.equal(f.run("pessoas.get('bbbb0002').volumes.voz"), 0.3)
  clicar('b-surdo')
  move('voz', '0.8')
  assert.deepEqual([voz.volume, tela.volume], [0, 0])
  clicar('b-surdo')
  assert.deepEqual([voz.volume, tela.volume], [0.8, 0])

  f.recriar()
  assert.deepEqual([f.slider('voz').value, f.slider('tela').value], [0.8, 0])
  const voz2 = f.doStream(receberEm('bbbb0002', 'voz'))
  assert.equal(voz2.volume, 0.8)
})

test('changing and stopping the local mic releases its meter while remote speech continues', async () => {
  const f = fixture()
  f.receber(f.track(1), 'voz')
  f.run(`openMic = async () => ({
    setMuted() {},
    stream: new MediaStream([{ kind: 'audio', enabled: true, readyState: 'live', nivel: 0 }]),
    parar() {}, modo: 'navegador'
  })`)
  await f.run('getMic()')
  assert.equal(f.frames(), 2)
  const first = f.abertos()[0].fonte
  await f.run('reopenMic()')
  assert.equal(first.desconectada, true)
  assert.equal(f.frames(), 2)
  assert.equal(f.contextos.length, 1)
  const second = f.abertos()[0].fonte
  f.run('stopMic()')
  assert.equal(second.desconectada, true)
  assert.equal(f.frames(), 1)
  f.quadro()
  assert.equal(f.falando(), true)
  f.run("removerPessoa('bbbb0002')")
  assert.equal(f.abertos().length, 0)
  assert.equal(f.frames(), 0)
})

test('failed device enumeration releases the mic and meter and retries the list on re-entry', async () => {
  const f = fixture()
  f.run('sairDaSala()')
  const tracks = []
  f.state.openMic = async () => {
    const t = f.track()
    tracks.push(t)
    return { stream: new f.state.MediaStream([t]), setMuted() {}, parar: () => t.stop() }
  }
  let lists = 0
  f.state.navigator = { mediaDevices: { async enumerateDevices() {
    if (++lists === 1) throw Error('device list')
    return []
  } } }
  f.state.disgalmRuido = { microfone: () => '' }
  f.state.fetchIce = async () => ({ lista: [] })
  f.state.history = { replaceState() {} }
  f.state.renderRooms = () => {}
  f.$('sala').classList.add = () => {}
  await assert.rejects(f.run("joinRoom('galm')"), /device list/)
  assert.equal(tracks[0].stops, 1)
  assert.equal(f.frames(), 0)
  assert.equal(f.abertos().length, 0)
  assert.equal(f.run('fontes.lista().length'), 0)
  assert.equal(f.run('sala'), null)
  await f.run("joinRoom('galm')")
  assert.equal(lists, 4)
  assert.equal(f.run('micSource.track'), tracks[1])
})

for (const inRoom of [true, false]) test('failed second recorder releases only test resources, in room: ' + inRoom, async () => {
  const f = fixture()
  if (!inRoom) f.run('sairDaSala()')
  const track = f.track()
  let released = 0, active = 0
  f.state.openMic = async () => ({
    stream: new f.state.MediaStream([track]), setMuted() {}, parar: () => track.stop(),
    tapar: () => ({ bruto: {}, filtrado: {}, soltar() { released++ } }),
  })
  if (inRoom) await f.run('getMic()')
  f.state.MediaRecorder = class {
    static isTypeSupported() { return true }
    start() {
      if (active) throw Error('second recorder')
      this.state = 'recording'
      active++
    }
    stop() { active--; this.state = 'inactive' }
  }
  await assert.rejects(f.run('startMicTest()'), /second recorder/)
  assert.equal(active, 0)
  assert.equal(released, 1)
  assert.equal(track.stops, inRoom ? 0 : 1)
  assert.equal(f.run('teste'), null)
})

test('leaving a room immediately stops the last local speech meter', async () => {
  const f = fixture()
  f.run(`openMic = async () => ({
    setMuted() {},
    stream: new MediaStream([{ kind: 'audio', enabled: true, readyState: 'live' }]),
    parar() {}
  })`)
  await f.run('getMic()')
  assert.equal(f.frames(), 1)
  f.run('sairDaSala()')
  assert.equal(f.frames(), 0)
  assert.equal(f.abertos().length, 0)
})

test('mute follows microphone replacement and only local taps resume inference', async () => {
  const localStorage = { getItem: key => key === 'disgalm.audio' ? '{"muted":true}' : null, setItem() {} }
  const { run, track } = fixture({ localStorage })
  const state = run('globalThis')
  const stream = () => new state.MediaStream([{ ...track(), enabled: true, getSettings: () => ({}) }])
  const pauses = []
  state.window = state
  state.navigator = { mediaDevices: { getUserMedia: stream } }
  state.fetch = async () => ({ ok: true, arrayBuffer: () => new ArrayBuffer(0) })
  state.AudioContext = class extends state.AudioContext {
    state = 'running'
    audioWorklet = { addModule() {} }
    async resume() {}
    async close() {}
    createMediaStreamSource(stream) {
      return { connect(target) { target.stream = stream; return target }, disconnect() {} }
    }
    createMediaStreamDestination() { return { stream: stream() } }
  }
  state.AudioWorkletNode = class {
    constructor(ctx, name, opts) {
      pauses.push(opts.processorOptions.pausado)
      this.port = { postMessage: data => { if (data !== 'fechar') pauses.push(data.pausado) } }
    }
    connect(target) { return target }
    disconnect() {}
  }
  run(readPublic('ruido.js'))
  await run('bip = () => {}; getMic()')
  assert.equal(run('micStream.getAudioTracks()[0].enabled'), false)
  const a = run('mic.tapar()'), b = run('mic.tapar()')
  assert.equal(a.filtrado.getAudioTracks()[0].enabled, true)
  assert.equal(run('amMuted()'), true)
  a.soltar()
  a.soltar()
  assert.deepEqual(pauses, [true, false])
  b.soltar()
  assert.deepEqual(pauses, [true, false, true])
  await run('reopenMic()')
  assert.equal(run('amMuted()'), true)
  run("$('b-mic').onclick()")
  assert.equal(run('amMuted()'), false)
  run("$('b-mic').onclick()")
  assert.deepEqual(pauses, [true, false, true, true, false, true])

  // Mute may change while replaceTrack awaits the transport.
  run(`transporte.substituir = async (_, track) => {
    if (track.enabled) throw new Error('replacement started unmuted')
    $('b-mic').onclick()
  }`)
  await run('trocarFiltroMic("rnnoise")')
  assert.equal(run('amMuted()'), false)
  assert.deepEqual(pauses.slice(-3), [true, false, false])
})

for (const phase of ['open', 'replace']) test('leaving during mic ' + phase + ' stops the replacement', async () => {
  const f = fixture()
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  let stopped = 0
  f.state.openMic = async () => ({
    stream: f.run("new MediaStream([{ kind: 'audio', readyState: 'live' }])"),
    setMuted() {}, parar() { stopped++ },
  })
  await f.run('getMic()')
  const pause = () => { started.resolve(); return resume.promise }
  const open = f.state.openMic
  if (phase === 'open') f.state.openMic = async () => { await pause(); return open() }
  else f.run('transporte').substituir = pause
  const change = f.run('reopenMic()')
  await started.promise
  f.run('sairDaSala()')
  resume.resolve()
  await change
  assert.equal(stopped, 2)
  assert.equal(f.run('micStream'), null)
  assert.equal(f.frames(), 0)
})

test('leaving flushes relay events for the original room', async () => {
  const f = fixture(), batches = []
  f.state.queueMicrotask = queueMicrotask
  f.state.fetch = async (url, init) => batches.push({ url, events: JSON.parse(init.body).eventos })
  f.run(`transporte.sair = () => ganchos.telemetria('relay_final')
  sairDaSala()
  sala = { cod: 'outra' }
  meuId = 'cccc0003'`)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(batches.length > 0)
  assert.ok(batches.every(b => b.url === '/telemetria?sala=galm'))
  assert.ok(batches.some(b => b.events.some(e => e.evento === 'relay_final')))
})

test('concurrent microphone changes replace the sender in order', async () => {
  const f = fixture()
  let opened = 0
  f.state.openMic = async () => ({
    stream: f.run("new MediaStream([{ kind: 'audio', readyState: 'live' }])"),
    id: ++opened, setMuted() {}, parar() {},
  })
  await f.run('getMic()')
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const replacements = []
  f.run('transporte').substituir = async (_, track) => {
    replacements.push(track)
    started.resolve()
    await resume.promise
  }
  const first = f.run('reopenMic()')
  await started.promise
  const second = f.run('reopenMic()')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(replacements.length, 1)
  resume.resolve()
  await Promise.all([first, second])
  assert.equal(replacements.length, 2)
  assert.equal(f.run('mic.id'), 3)
  assert.equal(f.run('micSource.track'), replacements[1])
})

test('speech meter skips FFT sampling when tab is hidden or all tracks are muted', () => {
  const f = fixture()
  let reads = 0
  const OrigAC = f.state.AudioContext
  f.state.AudioContext = class extends OrigAC {
    createAnalyser() {
      const an = super.createAnalyser()
      const orig = an.getFloatTimeDomainData.bind(an)
      an.getFloatTimeDomainData = buf => { reads++; return orig(buf) }
      return an
    }
  }
  const scheduled = []
  const origSetTimeout = f.state.setTimeout
  f.state.setTimeout = (fn, ms) => { scheduled.push(ms); return origSetTimeout(fn, ms === 500 ? f.medidorMs : ms) }
  const t = f.track(0.4)
  t.enabled = true
  f.receber(t, 'voz')
  assert.equal(f.falando(), true)
  const readsAtStart = reads
  assert.ok(readsAtStart >= 1)

  // Muted track skips FFT and clears speaking ring.
  t.enabled = false
  f.quadro()
  assert.equal(reads, readsAtStart)
  assert.equal(f.falando(), false)

  // Re-enabled track while document is hidden skips FFT and backs off to 500 ms.
  t.enabled = true
  f.state.document.visibilityState = 'hidden'
  f.quadro()
  assert.equal(reads, readsAtStart)
  assert.equal(f.falando(), false)
  assert.equal(scheduled.at(-1), 500)

  // Visible again resumes normal FFT sampling.
  f.state.document.visibilityState = 'visible'
  f.quadro()
  assert.equal(reads, readsAtStart + 1)
  assert.equal(f.falando(), true)
})

test('speech meter suspends shared AudioContext only when all meters pause, caches tile element, and keeps -50 dB threshold', () => {
  const f = fixture()
  let suspends = 0, resumes = 0, tileLookups = 0, ctxState = 'running'
  const OrigAC = f.state.AudioContext
  f.state.AudioContext = class extends OrigAC {
    get state() { return ctxState }
    resume() { resumes++; ctxState = 'running' }
    suspend() { suspends++; ctxState = 'suspended' }
  }
  const origGetById = f.state.document.getElementById
  f.state.document.getElementById = id => {
    if (id === 't-bbbb0002') tileLookups++
    return origGetById(id)
  }
  const origSetTimeout = f.state.setTimeout
  f.state.setTimeout = (fn, ms) => origSetTimeout(fn, ms === 500 ? f.medidorMs : ms)

  // Solo local mic starts muted: shared context suspends immediately.
  const localTrack = f.track(0)
  localTrack.enabled = false
  const stopSolo = f.state.measureSpeech('local', new f.state.MediaStream([localTrack]), () => true)
  assert.equal(suspends, 1)
  assert.equal(ctxState, 'suspended')

  // A new active peer joining while local is muted alone must resume the shared context.
  const t1 = f.track(10 ** -2.5 - 1e-4)
  t1.enabled = true
  f.receber(t1, 'voz')
  assert.equal(resumes, 2)
  assert.equal(ctxState, 'running')
  assert.equal(f.falando(), false)
  stopSolo()

  // Just above -50 dB lights the ring.
  t1.nivel = 10 ** -2.5 + 1e-4
  f.quadro()
  assert.equal(f.falando(), true)

  // Steady-state ticks do not repeat getElementById while tile stays connected.
  const lookupsAfterLight = tileLookups
  for (let i = 0; i < 5; i++) f.quadro()
  assert.equal(tileLookups, lookupsAfterLight)

  // Detaching the cached tile forces re-query when state changes.
  f.$('t-bbbb0002').isConnected = false
  t1.enabled = false
  f.quadro()
  assert.ok(tileLookups > lookupsAfterLight)
  assert.equal(suspends, 2)
  assert.equal(ctxState, 'suspended')

  // With two meters, muting only one keeps the shared context running; muting both suspends it.
  t1.enabled = true
  f.quadro()
  const t2 = f.track(0)
  t2.enabled = true
  const stopLocal = f.state.measureSpeech('local', new f.state.MediaStream([t2]), () => true)
  const suspendsBeforePartial = suspends
  t1.enabled = false
  f.quadro()
  assert.equal(suspends, suspendsBeforePartial)
  assert.equal(ctxState, 'running')
  t2.enabled = false
  f.quadro()
  assert.equal(suspends, suspendsBeforePartial + 1)
  assert.equal(ctxState, 'suspended')

  // Stopping one muted meter while the other is unmuted keeps running; hiding tab suspends.
  t1.enabled = true
  f.quadro()
  stopLocal()
  const suspendsBeforeHide = suspends
  f.state.document.visibilityState = 'hidden'
  f.quadro()
  assert.equal(suspends, suspendsBeforeHide + 1)
  assert.equal(ctxState, 'suspended')

  // A new peer joining while the tab is hidden must not spuriously resume/suspend the context.
  const resumesBeforeHiddenJoin = resumes
  const suspendsBeforeHiddenJoin = suspends
  const tHidden = f.track(0.4)
  tHidden.enabled = true
  const stopHidden = f.state.measureSpeech('hidden-peer', new f.state.MediaStream([tHidden]), () => true)
  assert.equal(resumes, resumesBeforeHiddenJoin)
  assert.equal(suspends, suspendsBeforeHiddenJoin)
  assert.equal(ctxState, 'suspended')
  stopHidden()
})
