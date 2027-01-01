// Camera + screen from one person: screen in the tile and stage, camera in the
// thumbnail. Run desenharTile, focar, classificarVideo and real client handlers
// against a minimal DOM. There is no layout, pixel or WebRTC testing here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { runClient } from './cliente.js'

let seq = 0
class Stream {
  constructor(tracks = []) { this.id = 'gerado-' + ++seq; this.tracks = [...tracks] }
  getTracks() { return [...this.tracks] }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video') }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio') }
  addTrack(t) { this.tracks.push(t) }
  removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t) }
}

function track(id, kind = 'video') {
  return {
    id, kind, readyState: 'live', enabled: true, muted: false,
    stop() { this.readyState = 'ended' },
    getSettings: () => ({ width: 640, height: 360 }),
    addEventListener() {},
  }
}

function sala(storage = new Map(), globals = {}) {
  const elementNodes = new Map()
  const listeners = new Map()
  const displayCalls = []
  class FakeElement {
    constructor() {
      this.textContent = ''; this.value = ''; this.hidden = false; this.disabled = false; this.checked = false
      this.dataset = {}
      this.readyState = 2
      this.paused = true
      this.options = []; this.filhos = new Map(); this.entradas = []
      const classes = new Set()
      this.classList = {
        contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c),
        replace(a, b) { if (!classes.has(a)) return false; classes.delete(a); classes.add(b); return true },
        toggle(c, on = !classes.has(c)) { on ? classes.add(c) : classes.delete(c); return on },
      }
      this.style = { setProperty() {} }
    }
    pause() { this.paused = true }
    async play() { this.paused = false }
    contains(el) { return [...this.filhos.values()].includes(el) }
    set innerHTML(html) {
      this.html = html; this.filhos.clear(); this.entradas = []
      if (html.includes('class="nome"')) this.filhos.set('.nome', new FakeElement())
      if (html.includes('previa-oculta')) this.filhos.set('.previa-oculta', new FakeElement())
      for (const m of html.matchAll(/<video class="([^"]+)"/g)) {
        const v = new FakeElement()
        for (const c of m[1].split(' ')) this.filhos.set('.' + c, v)
      }
      for (const m of html.matchAll(/data-tipo="([^"]+)"/g)) {
        const i = new FakeElement(); i.dataset.tipo = m[1]; this.entradas.push(i)
        this.filhos.set(`.vols input[data-tipo="${m[1]}"]`, i)
      }
    }
    get innerHTML() { return this.html || '' }
    querySelector(s) { return this.filhos.get(s) || null }
    querySelectorAll(s) { return s === '.vols input' ? this.entradas : [] }
    insertAdjacentHTML(_, html) { this.html = (this.html || '') + html }
    setAttribute() {}
    addEventListener() {}
    append(el) { if (el.id) elementNodes.set(el.id, el) }
    remove() { elementNodes.delete(this.id) }
  }
  const $ = id => {
    if (!elementNodes.has(id) && !id.startsWith('t-')) elementNodes.set(id, new FakeElement())
    return elementNodes.get(id) || null
  }
  const state = {
    document: {
      visibilityState: 'visible',
      hasFocus: () => true,
      exitPictureInPicture: async () => { state.document.pictureInPictureElement = null },
      getElementById: $, createElement: () => new FakeElement(), querySelector: () => null,
      querySelectorAll(s) {
        const tiles = [...elementNodes.values()].filter(e => e.id?.startsWith('t-'))
        if (s === '.tile') return tiles
        if (s === '#v-palco, #v-palco-mini, .tile video')
          return [$('v-palco'), $('v-palco-mini'), ...tiles.flatMap(t => [t.querySelector('.v-tela'), t.querySelector('.v-cam')])].filter(Boolean)
        return []
      },
      addEventListener() {},
    },
    localStorage: {
      getItem: k => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    addEventListener(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn) },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 }, MediaStream: Stream,
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => new Stream([track('cam-local')]),
        getDisplayMedia: async opts => {
          displayCalls.push(structuredClone(opts))
          const tracks = [track('tela-local-' + ++seq)]
          if (opts?.audio) tracks.push(track('audio-local-' + seq, 'audio'))
          return new Stream(tracks)
        },
      },
    },
  }
  runClient(Object.assign(state, globals))
  for (const f of ['atualizarParticipantes', 'aplicarQualidade', 'avisarBandeja', 'classificar']) state[f] = () => {}
  const run = code => runInNewContext(code, state)
  run("transporte = { publicar() {}, parar() {}, async substituir() {}, planejarEnvio() { return { copias: 0, kbpsPorCopia: 0 } } }; perfil.nome = 'Eu'")

  const emit = ev => { for (const fn of listeners.get(ev) ?? []) fn() }
  const primeira = s => s?.getVideoTracks()[0]?.id ?? null
  const quadro = id => {
    const tile = $('t-' + id)
    return {
      tileTela: primeira(tile?.querySelector('.v-tela')?.srcObject),
      tileCam: primeira(tile?.querySelector('.v-cam')?.srcObject),
      tileMini: !!tile?.querySelector('.mini'),
      tilePreviaOculta: !!tile?.querySelector('.previa-oculta'),
      palco: primeira($('v-palco').srcObject),
      palcoMini: primeira($('v-palco-mini').srcObject),
      miniOculta: $('v-palco-mini').hidden,
      palcoPreviaOculta: $('palco-previa-oculta').hidden === false,
    }
  }
  const receber = sid => state.receberTrack('b', track(sid), { id: sid })
  const anunciar = (telas, cam = null) =>
    state.receberSinal('b', { estado: { compartilhando: telas.length > 0, idsTelas: telas, idCam: cam, camera: !!cam } })
  return { $, state, run, quadro, receber, anunciar, emit, displayCalls, storage }
}

for (const first of [0, 1]) test('overlapping camera opens, response ' + first + ' first, leave no active sender after stop', async () => {
  const { run, state } = sala()
  const requests = [Promise.withResolvers(), Promise.withResolvers()]
  const cameras = [track('a'), track('b')]
  let i = 0
  state.navigator.mediaDevices.getUserMedia = () => requests[i++].promise
  const senders = new Set()
  run('transporte').publicar = f => senders.add(f.track)
  run('transporte').parar = f => senders.delete(f.track)
  const opens = [run('alternarCam()'), run('alternarCam()')]
  for (const n of [first, 1 - first]) {
    requests[n].resolve(new Stream([cameras[n]]))
    await opens[n]
  }
  assert.equal(run('camStream.getVideoTracks()[0]'), cameras[1])
  run('pararCam()')
  assert.deepEqual(cameras.map(c => c.readyState), ['ended', 'ended'])
  assert.equal(run('fontes.lista().length'), 0)
  assert.equal(senders.size, 0)
})

test('stopping while permission is pending discards the late camera', async () => {
  const { run, state } = sala()
  const camera = track('late')
  state.navigator.mediaDevices.getUserMedia = async () => new Stream([camera])
  const opening = run('alternarCam()')
  run('pararCam()')
  await opening
  assert.equal(camera.readyState, 'ended')
  assert.ok(!run('camStream'))
  assert.equal(run('fontes.lista().length'), 0)
})

test('missing loopback stops the unpublished screen and no selection allows video alone', async () => {
  const { $, state, run } = sala()
  const video = track('screen')
  const devices = state.navigator.mediaDevices
  devices.getDisplayMedia = async () => new Stream([video])
  devices.getUserMedia = async () => { throw Error('missing loopback') }
  $('loopdev').value = 'gone'
  await assert.rejects(run('adicionarTela()'), /missing loopback/)
  assert.equal(video.readyState, 'ended')
  assert.equal(run('telas.length'), 0)
  assert.equal(run('fontes.lista().length'), 0)
  $('loopdev').value = ''
  devices.getDisplayMedia = async () => new Stream([track('retry')])
  await run('adicionarTela()')
  assert.equal(run('fontes.lista().map(f => f.tipo).join()'), 'tela-video')
})

test('camera then screen: local screen preview starts hidden; enabling shows screen in tile and stage with camera in both thumbnails', async () => {
  const s = sala()
  await s.run('alternarCam()'); await s.run('adicionarTela()')
  const hidden = s.quadro('local')
  assert.equal(hidden.tileMini, true)
  assert.equal(hidden.tileCam, 'cam-local')
  assert.equal(hidden.tileTela, null)
  assert.equal(hidden.tilePreviaOculta, true)
  assert.equal(hidden.palco, null)
  assert.equal(hidden.palcoPreviaOculta, true)
  assert.equal(hidden.palcoMini, 'cam-local')
  assert.equal(hidden.miniOculta, false)
  // Telemetry still resolves the live local screen track even with preview hidden.
  assert.equal(s.run("videoExibido('local')?.id"), s.run('telas[0].getVideoTracks()[0].id'))

  s.$('b-mostrar-previa').onclick()
  const q = s.quadro('local')
  assert.equal(q.tileMini, true)
  assert.equal(q.tileCam, 'cam-local')
  assert.equal(q.tilePreviaOculta, false)
  assert.equal(q.palcoPreviaOculta, false)
  assert.ok(q.tileTela)
  assert.equal(q.palco, q.tileTela)
  assert.equal(q.palcoMini, 'cam-local')
  assert.equal(q.miniOculta, false)
})

test('screen then camera: camera enters the stage thumbnail without refocusing', async () => {
  const s = sala()
  await s.run('adicionarTela()'); await s.run('alternarCam()')
  s.$('b-mostrar-previa').onclick()
  const q = s.quadro('local')
  assert.equal(q.tileMini, true)
  assert.ok(q.tileTela)
  assert.equal(q.palco, q.tileTela)
  assert.equal(q.palcoMini, 'cam-local')
  assert.equal(q.miniOculta, false)
})

test('turning off camera while sharing removes the stopped camera from stage, even when centered', async () => {
  for (const trocada of [false, true]) {
    const s = sala()
    await s.run('alternarCam()'); await s.run('adicionarTela()')
    s.$('b-mostrar-previa').onclick()
    if (trocada) s.$('v-palco-mini').onclick()
    assert.equal(s.quadro('local').palco, trocada ? 'cam-local' : s.quadro('local').tileTela)
    s.run('pararCam()')
    const q = s.quadro('local')
    assert.equal(q.tileCam, null)
    assert.equal(q.tileMini, false)
    assert.ok(q.tileTela)
    assert.equal(q.palco, q.tileTela, 'a tela volta ao centro')
    assert.equal(q.palcoMini, null)
    assert.equal(q.miniOculta, true)
    // Turning it back on does not restore it to center: the swap ended with it.
    await s.run('alternarCam()')
    assert.equal(s.quadro('local').palco, q.tileTela)
    assert.equal(s.quadro('local').palcoMini, 'cam-local')
  }
})

test('stopping the last screen with camera on puts the camera on stage', async () => {
  const s = sala()
  await s.run('alternarCam()'); await s.run('adicionarTela()')
  s.run('pararTela(telas[0])')
  const q = s.quadro('local')
  assert.equal(q.palco, 'cam-local')
  assert.equal(q.palcoMini, null)
  assert.equal(q.tileMini, false)
})

test('camera on without a local stage does not steal focus', async () => {
  const s = sala()
  s.run("novaPessoa('b', 'B')"); s.anunciar(['S']); s.receber('S'); s.run("focar('b')")
  await s.run('adicionarTela()'); s.run("focar('b')")
  await s.run('alternarCam()')
  assert.equal(s.run('foco'), 'b')
  assert.equal(s.quadro('b').palco, 'S')
  assert.equal(s.quadro('local').tileMini, true)
})

test('failure to list cameras does not prevent the camera from appearing and being announced', async () => {
  const s = sala()
  await s.run('adicionarTela()')
  s.state.navigator.mediaDevices.enumerateDevices = async () => { throw Error('sem lista') }
  const anuncios = []
  s.state.anunciar = () => anuncios.push(true)
  await s.run('alternarCam()')
  assert.equal(s.quadro('local').tileCam, 'cam-local')
  assert.equal(s.quadro('local').palcoMini, 'cam-local')
  assert.equal(anuncios.length, 1)
})

test('remote: camera and screen in either order form a thumbnail; removing one updates tile and stage', async () => {
  for (const camBefore of [false, true]) {
    const s = sala(); s.run("novaPessoa('b', 'B')")
    s.anunciar([], null)
    if (camBefore) { s.receber('C'); s.anunciar([], 'C'); s.receber('S') }
    else { s.anunciar(['S']); s.receber('S'); s.receber('C') }
    s.anunciar(['S'], 'C'); s.run("focar('b')")
    assert.deepEqual(s.quadro('b'),
      { tileTela: 'S', tileCam: 'C', tileMini: true, tilePreviaOculta: false, palco: 'S', palcoMini: 'C', miniOculta: false, palcoPreviaOculta: false })
    s.$('v-palco-mini').onclick()
    assert.equal(s.quadro('b').palco, 'C')
    s.anunciar(['S'])
    assert.equal(s.quadro('b').palco, 'S'); assert.equal(s.quadro('b').palcoMini, null)
    assert.equal(s.quadro('b').tileMini, false)
    s.anunciar(['S'], 'C'); s.anunciar([], 'C')
    assert.equal(s.quadro('b').palco, 'C'); assert.equal(s.quadro('b').tileMini, false)
  }
})

test('remote: a late joiner receiving tracks before announcement sees the thumbnail when it arrives', () => {
  const s = sala(); s.run("novaPessoa('b', 'B')")
  s.receber('C'); s.receber('S')
  assert.equal(s.quadro('b').tileMini, false)   // provisional: without announcement, all video looks like screen
  s.anunciar(['S'], 'C'); s.run("focar('b')")
  assert.equal(s.quadro('b').tileMini, true)
  assert.equal(s.quadro('b').palcoMini, 'C')
})

test('remote: reconnect recreates the person and new tracks form the thumbnail again', () => {
  const s = sala(); s.run("novaPessoa('b', 'B')")
  s.anunciar(['S'], 'C'); s.receber('S'); s.receber('C')
  s.run("novaPessoa('b', 'B')")
  s.state.receberTrack('b', track('S2'), { id: 'S' })
  s.state.receberTrack('b', track('C2'), { id: 'C' })
  s.run("focar('b')")
  assert.equal(s.quadro('b').tileMini, true)
  assert.equal(s.quadro('b').palco, 'S2')
  assert.equal(s.quadro('b').palcoMini, 'C2')
})

test('remote: the viewer’s swap survives reconnect regardless of track order', () => {
  for (const ordem of [['S', 'C'], ['C', 'S']]) {
    const s = sala(); s.run("novaPessoa('b', 'B')")
    s.anunciar(['S'], 'C'); s.receber('S'); s.receber('C')
    s.run("focar('b')"); s.$('v-palco-mini').onclick()
    assert.equal(s.quadro('b').palco, 'C')
    // The recreated connection delivers tracks one at a time; only one source exists in between.
    s.run("novaPessoa('b', 'B')")
    for (const sid of ordem) s.state.receberTrack('b', track(sid + '2'), { id: sid })
    assert.equal(s.run('camNoCentro'), true, ordem.join('→'))
    assert.equal(s.quadro('b').palco, 'C2')
    assert.equal(s.quadro('b').palcoMini, 'S2')
  }
})

test('remote: multiple screens and camera keep one camera in the selected screen thumbnail', () => {
  const s = sala(); s.run("novaPessoa('b', 'B')")
  s.anunciar(['S1', 'S2', 'S3'], 'C')
  for (const sid of ['S1', 'S2', 'S3', 'C']) s.receber(sid)
  s.run("focar('b'); verTela(pessoas.get('b').telas.get('S3').id)")
  assert.equal(s.quadro('b').palco, 'S3'); assert.equal(s.quadro('b').tileTela, 'S3')
  assert.equal(s.quadro('b').palcoMini, 'C'); assert.equal(s.quadro('b').tileCam, 'C')
  s.anunciar(['S1', 'S2'], 'C')
  assert.equal(s.quadro('b').palco, 'S1'); assert.equal(s.quadro('b').palcoMini, 'C')
})

test('stage volume and metadata updates keep the same tile video', () => {
  const s = sala()
  s.run("novaPessoa('b', 'B')")
  s.anunciar(['S']); s.receber('S'); s.run("focar('b')")
  const tile = s.$('t-b'), video = tile.querySelector('.v-tela')
  const slider = tile.querySelector('.vols input[data-tipo="tela"]')
  for (let i = 1; i <= 100; i++) {
    s.$('palco-vol').oninput({ target: { value: String(i / 100) } })
    assert.equal(slider.value, String(i / 100))
    assert.equal(tile.querySelector('.v-tela'), video)
  }
  s.run("pessoas.get('b').nome = 'Renamed'; desenharTile('b')")
  assert.match(tile.querySelector('.nome').innerHTML, /Renamed/)
  assert.equal(tile.querySelector('.v-tela'), video)
})

test('stage, grid, hidden tab and PiP play only the required display copies', async () => {
  const s = sala(), doc = s.state.document
  s.run("novaPessoa('b', 'B')")
  s.anunciar(['S'], 'C'); s.receber('S'); s.receber('C'); s.run("focar('b')")
  const stage = s.$('v-palco'), mini = s.$('v-palco-mini')
  const tile = s.$('t-b'), screen = tile.querySelector('.v-tela'), cam = tile.querySelector('.v-cam')
  const paused = () => [stage, mini, screen, cam].map(v => v.paused)
  assert.deepEqual(paused(), [false, false, true, true])
  doc.visibilityState = 'hidden'; doc.onvisibilitychange()
  assert.deepEqual(paused(), [true, true, true, true])
  assert.equal(screen.srcObject.getVideoTracks()[0].readyState, 'live')
  doc.pictureInPictureElement = stage; stage.onenterpictureinpicture()
  assert.deepEqual(paused(), [false, false, true, true])
  doc.pictureInPictureElement = null; stage.onleavepictureinpicture()
  assert.deepEqual(paused(), [true, true, true, true])
  doc.visibilityState = 'visible'; doc.onvisibilitychange()
  assert.deepEqual(paused(), [false, false, true, true])
  s.run('focar(null)')
  assert.equal(screen.paused || cam.paused, false)
})

test('local screen preview starts hidden, hides again on blur/tab switch unless in PiP, and never persists across restarts', async () => {
  const storage = new Map()
  const s = sala(storage), doc = s.state.document
  await s.run('adicionarTela()')
  const screenTrackId = s.run('telas[0].getVideoTracks()[0].id')

  // Default: hidden on both stage and tile, without collapsing the stage or losing telemetry.
  assert.equal(s.$('sala').classList.contains('sem-foco'), false)
  assert.equal(s.$('v-palco').srcObject, null)
  assert.equal(s.$('palco-previa-oculta').hidden, false)
  assert.equal(s.$('b-pip').disabled, true)
  assert.equal(s.$('b-previa-local').hidden, false)
  assert.equal(s.$('t-local').querySelector('.v-tela'), null)
  assert.equal(s.$('verprevia').checked, false)

  // Opt in via stage button: attaches preview only in memory (no localStorage).
  s.$('b-mostrar-previa').onclick()
  assert.equal(s.quadro('local').palco, screenTrackId)
  assert.equal(s.quadro('local').tileTela, screenTrackId)
  assert.equal(s.$('palco-previa-oculta').hidden, true)
  assert.equal(s.$('b-pip').disabled, false)
  assert.equal(s.$('verprevia').checked, true)
  assert.equal(storage.size, 0)

  // Alt-tab (window blur) hides local preview immediately and detaches video elements.
  const prevTileVideo = s.$('t-local').querySelector('.v-tela')
  s.emit('blur')
  assert.equal(prevTileVideo.srcObject, null)
  assert.equal(s.$('v-palco').srcObject, null)
  assert.equal(s.$('t-local').querySelector('.v-tela'), null)
  assert.equal(s.$('palco-previa-oculta').hidden, false)
  assert.equal(s.$('verprevia').checked, false)
  assert.equal(s.run('telas[0].getVideoTracks()[0].readyState'), 'live')

  // Settings checkbox also enables it; blur hides it even when another peer is focused on stage.
  s.$('verprevia').onchange({ target: { checked: true } })
  assert.equal(s.quadro('local').tileTela, screenTrackId)
  s.run("novaPessoa('b', 'B')"); s.anunciar(['S']); s.receber('S'); s.run("focar('b')")
  assert.equal(s.quadro('local').tileTela, screenTrackId)
  s.emit('blur')
  assert.equal(s.quadro('local').tileTela, null)
  assert.equal(s.run('foco'), 'b')
  assert.equal(s.quadro('b').palco, 'S')

  // While in Picture-in-Picture on the local stage, blur/hidden keeps preview alive; leaving PiP while unfocused hides it.
  s.run("focar('local')")
  s.$('b-previa-local').onclick()
  assert.equal(s.quadro('local').palco, screenTrackId)
  doc.pictureInPictureElement = s.$('v-palco')
  doc.hasFocus = () => false
  s.emit('blur')
  doc.visibilityState = 'hidden'; doc.onvisibilitychange()
  assert.equal(s.quadro('local').palco, screenTrackId)
  doc.pictureInPictureElement = null
  s.$('v-palco').onleavepictureinpicture()
  assert.equal(s.$('v-palco').srcObject, null)
  assert.equal(s.$('palco-previa-oculta').hidden, false)

  // Fresh app instance with the same localStorage starts hidden again.
  s.$('b-mostrar-previa').onclick()
  const fresh = sala(storage)
  await fresh.run('adicionarTela()')
  assert.equal(fresh.$('v-palco').srcObject, null)
  assert.equal(fresh.$('palco-previa-oculta').hidden, false)
  assert.equal(fresh.$('verprevia').checked, false)
})

test('local self-preview edge cases: PiP on non-local stream, camera swap, pre-share blur, and manual hide during PiP', async () => {
  const s = sala(), doc = s.state.document
  let pipExits = 0
  doc.exitPictureInPicture = async () => { pipExits++; doc.pictureInPictureElement = null }

  // 1. Pre-share opt-in resets on blur even before sharing a screen.
  s.$('verprevia').onchange({ target: { checked: true } })
  assert.equal(s.$('verprevia').checked, true)
  s.emit('blur')
  assert.equal(s.$('verprevia').checked, false)
  await s.run('adicionarTela()')
  assert.equal(s.$('v-palco').srcObject, null)
  assert.equal(s.$('palco-previa-oculta').hidden, false)

  // 2. Clicking camera thumbnail while local screen preview is hidden does not trap camera in center.
  await s.run('alternarCam()')
  assert.equal(s.$('v-palco-mini').classList.contains('estatica'), true)
  s.$('v-palco-mini').onclick()
  assert.equal(s.run('camNoCentro'), false)
  assert.equal(s.quadro('local').palco, null)
  assert.equal(s.quadro('local').palcoMini, 'cam-local')

  // 3. Swapping camera to center while preview is on, then alt-tabbing resets camNoCentro and hides screen preview.
  s.$('b-mostrar-previa').onclick()
  assert.equal(s.$('v-palco-mini').classList.contains('estatica'), false)
  s.$('v-palco-mini').onclick()
  assert.equal(s.run('camNoCentro'), true)
  assert.equal(s.quadro('local').palco, 'cam-local')
  // Even if camera is in PiP on #v-palco, blur still hides the local screen preview (PiP is not showing the screen).
  doc.pictureInPictureElement = s.$('v-palco')
  s.emit('blur')
  assert.equal(s.run('showSelfPreview'), false)
  assert.equal(s.run('camNoCentro'), false)
  assert.equal(s.quadro('local').palco, null)
  assert.equal(s.quadro('local').tileTela, null)
  assert.equal(s.quadro('local').palcoMini, 'cam-local')
  assert.equal(pipExits, 1)

  // 4. PiP showing a remote peer does not exempt local screen preview from hiding on blur.
  s.run("novaPessoa('b', 'B')"); s.anunciar(['S']); s.receber('S'); s.run("focar('b')")
  s.$('verprevia').onchange({ target: { checked: true } })
  assert.ok(s.quadro('local').tileTela)
  doc.pictureInPictureElement = s.$('v-palco')
  s.emit('blur')
  assert.equal(s.run('showSelfPreview'), false)
  assert.equal(s.quadro('local').tileTela, null)
  assert.equal(s.quadro('b').palco, 'S')
  doc.pictureInPictureElement = null

  // 5. Manually hiding local preview while local screen is in PiP exits PiP cleanly.
  s.run("focar('local')")
  s.$('b-mostrar-previa').onclick()
  doc.pictureInPictureElement = s.$('v-palco')
  s.$('b-previa-local').onclick()
  assert.equal(pipExits, 2)
  assert.equal(doc.pictureInPictureElement, null)
  assert.equal(s.$('v-palco').srcObject, null)
  assert.equal(s.$('b-pip').disabled, true)
})

test('getDisplayMedia requests clean screen audio, cursor, and surface flags on share and recapture', async () => {
  const s = sala()
  await s.run('adicionarTela()')
  assert.deepEqual(s.displayCalls[0], {
    video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, cursor: 'always' },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      restrictOwnAudio: true,
    },
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  })

  // Second screen when the first already has audio omits audio and systemAudio.
  await s.run('adicionarTela()')
  assert.equal(s.displayCalls[1].audio, false)
  assert.equal('systemAudio' in s.displayCalls[1], false)
  assert.equal(s.displayCalls[1].video.cursor, 'always')
  assert.equal(s.displayCalls[1].selfBrowserSurface, 'exclude')
  assert.equal(s.displayCalls[1].surfaceSwitching, 'include')

  // Recapture preserves the same clean audio constraints when the screen carries browser audio.
  await s.run('recapturar()')
  assert.deepEqual(s.displayCalls[2], s.displayCalls[0])

  // Recapture when the screen carries native desktop audio (disgalmNativo) requests audio: false without systemAudio.
  s.run('telas[0].getAudioTracks()[0].disgalmNativo = true')
  await s.run('recapturar()')
  assert.equal(s.displayCalls[3].audio, false)
  assert.equal('systemAudio' in s.displayCalls[3], false)
})

test('two overlapping shares keep a single system audio, whichever picker answers first', async () => {
  for (const first of [0, 1]) {
    const { run, state } = sala()
    const requests = [Promise.withResolvers(), Promise.withResolvers()]
    const audios = [track('audio-a', 'audio'), track('audio-b', 'audio')]
    let i = 0
    state.navigator.mediaDevices.getDisplayMedia = () => requests[i++].promise
    const published = []
    run('transporte').publicar = f => published.push(f.tipo)
    const events = []
    state.telemetria = evento => events.push(evento)
    // Both requests ask for audio: no screen is open yet.
    const opens = [run('adicionarTela()'), run('adicionarTela()')]
    for (const n of [first, 1 - first]) {
      requests[n].resolve(new Stream([track('screen-' + n), audios[n]]))
      await opens[n]
    }
    assert.deepEqual(published, ['tela-video', 'tela-audio', 'tela-video'])
    assert.equal(audios[first].readyState, 'live')
    assert.equal(audios[1 - first].readyState, 'ended')
    assert.equal(run('telas.length'), 2)
    assert.equal(events.filter(e => e === 'audio_tela_repetido').length, 1)
  }
})

for (const failure of ['video', 'audio', 'stopped']) test('recapture releases every new track the screen did not adopt: ' + failure, async () => {
  const { state, run } = sala()
  await run('adicionarTela()')
  const old = run('telas[0].getTracks()')
  const fresh = [track('new-video'), track('new-audio', 'audio')]
  state.navigator.mediaDevices.getDisplayMedia = async () => new Stream(fresh)
  run('transporte').substituir = async fonte => {
    if (failure === 'stopped') run('pararTelas()')
    else if (fonte.tipo === 'tela-' + failure) throw Error('replaceTrack')
  }
  const states = tracks => tracks.map(t => t.readyState).join()
  const recapture = run('recapturar()')
  if (failure === 'stopped') await recapture
  else await assert.rejects(recapture, /replaceTrack/)
  assert.equal(states(fresh), failure === 'audio' ? 'live,ended' : 'ended,ended')
  assert.equal(states(old), { video: 'live,live', audio: 'ended,live', stopped: 'ended,ended' }[failure])
  run('pararTelas()')
  assert.equal(states([...old, ...fresh]), 'ended,ended,ended,ended')
})

test('hiding or maximizing the strip pauses unfocused participant tile videos and resumes them when shown', async () => {
  const s = sala()
  s.run("novaPessoa('b', 'B'); novaPessoa('c', 'C')")
  s.anunciar(['S']); s.receber('S')
  s.run(`receberSinal('c', { de: 'x', estado: { compartilhando: true, idsTelas: ['SC'] } }); receberTrack('c', { id: 'SC', kind: 'video', readyState: 'live', enabled: true, muted: false, stop() {}, addEventListener() {} }, { id: 'SC' })`)
  s.run("focar('b')")
  const stage = s.$('v-palco'), tileB = s.$('t-b').querySelector('.v-tela'), tileC = s.$('t-c').querySelector('.v-tela')
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, false])
  s.run("$('sala').classList.toggle('participantes-ocultos'); updateLayout()")
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, true])
  s.run("$('sala').classList.toggle('participantes-ocultos'); updateLayout()")
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, false])
  s.run('setMaximized(true)')
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, true])
  s.run('setMaximized(false)')
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, false])
})

test('voice-only tile preserves DOM across mute/state redraws and rebuilds on name, photo or video change', () => {
  const s = sala()
  s.run("novaPessoa('b', 'B')")
  const tile = s.$('t-b')
  // Mark .vols presence in FakeElement so sameMedia detects existing voice-only DOM.
  let htmlWrites = 0, nomeWrites = 0
  const origInner = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(tile), 'innerHTML')
  Object.defineProperty(tile, 'innerHTML', {
    get() { return origInner.get.call(this) },
    set(v) {
      htmlWrites++
      origInner.set.call(this, v)
      if (v.includes('class="vols"')) this.filhos.set('.vols', {})
      const nomeEl = this.filhos.get('.nome')
      if (nomeEl) {
        let cur = ''
        Object.defineProperty(nomeEl, 'innerHTML', {
          get() { return cur },
          set(x) { nomeWrites++; cur = x },
        })
      }
    },
  })
  // Initial build on voice-only tile.
  s.run("desenharTile('b')")
  assert.equal(htmlWrites, 1)
  const slider = tile.querySelector('.vols input[data-tipo="voz"]')

  // Unchanged redraw skips both tile innerHTML and .nome innerHTML.
  s.run("desenharTile('b')")
  assert.equal(htmlWrites, 1)
  assert.equal(nomeWrites, 0)
  assert.equal(tile.querySelector('.vols input[data-tipo="voz"]'), slider)

  // Mute toggle updates only .nome without rebuilding tile or replacing slider.
  s.run("pessoas.get('b').estado = { mudo: true }; desenharTile('b')")
  assert.equal(htmlWrites, 1)
  assert.equal(nomeWrites, 1)
  assert.equal(tile.querySelector('.vols input[data-tipo="voz"]'), slider)
  assert.match(tile.querySelector('.nome').innerHTML, /microfone mudo/)

  // Slider handler stays wired and updates volume.
  slider.value = '0.4'
  slider.oninput()
  assert.equal(s.run("pessoas.get('b').volumes.voz"), 0.4)

  // Renaming rebuilds the voice-only tile so the avatar initial updates.
  s.run("pessoas.get('b').nome = 'Clara'; desenharTile('b')")
  assert.equal(htmlWrites, 2)
})

test('fullscreen pauses unfocused participant tile videos and resumes them on exit', () => {
  const s = sala(), doc = s.state.document
  s.run("novaPessoa('b', 'B'); novaPessoa('c', 'C')")
  s.anunciar(['S']); s.receber('S')
  s.run(`receberSinal('c', { de: 'x', estado: { compartilhando: true, idsTelas: ['SC'] } }); receberTrack('c', { id: 'SC', kind: 'video', readyState: 'live', enabled: true, muted: false, stop() {}, addEventListener() {} }, { id: 'SC' })`)
  s.run("focar('b')")
  const stage = s.$('v-palco'), tileB = s.$('t-b').querySelector('.v-tela'), tileC = s.$('t-c').querySelector('.v-tela')
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, false])

  doc.fullscreenElement = s.$('area-sala')
  doc.onfullscreenchange()
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, true])

  doc.fullscreenElement = null
  doc.onfullscreenchange()
  assert.deepEqual([stage.paused, tileB.paused, tileC.paused], [false, true, false])
})

// Two-finger swipe: [deltaX, deltaY] every 16 ms, starting `pause` ms after the last event.
function swiper(s) {
  let now = 1000
  return (deltas, { pause = 500, ctrlKey = false } = {}) => {
    now += pause
    for (const [deltaX, deltaY = 0] of deltas) s.$('palco').onwheel({ deltaX, deltaY, ctrlKey, timeStamp: now += 16 })
    return s.quadro('b').palco
  }
}
const SWIPE = [[4], [20], [45], [60], [40], [25], [12], [6], [3], [1], [1]]
const back = deltas => deltas.map(([x, y]) => [-x, y])
function watching(screens, globals = { disgalmDesktop: {} }) {
  const s = sala(new Map(), globals); s.run("novaPessoa('b', 'B')")
  s.anunciar(screens); screens.forEach(s.receber); s.run("focar('b')")
  return s
}

test('desktop: a horizontal swipe switches one screen per gesture and stops at the ends', () => {
  const s = watching(['S1', 'S2', 'S3']), swipe = swiper(s)
  assert.equal(s.quadro('b').palco, 'S1')
  assert.equal(swipe(back(SWIPE)), 'S1')
  assert.equal(swipe(SWIPE), 'S2')   // inertia adds up to more than one threshold
  assert.equal(swipe(SWIPE), 'S3')
  assert.equal(swipe(SWIPE), 'S3')
  assert.equal(swipe(back(SWIPE), { pause: 0 }), 'S2')   // turning back does not wait for inertia to end
  assert.match(s.$('palco-telas').innerHTML, /aria-pressed="true">Tela 2</)
})

test('desktop: vertical scroll, pinch and a short nudge keep the screen', () => {
  const s = watching(['S1', 'S2']), swipe = swiper(s)
  assert.equal(swipe([[30, 60], [40, 90], [50, 80]]), 'S1')
  assert.equal(swipe(SWIPE, { ctrlKey: true }), 'S1')
  for (let i = 0; i < 3; i++) assert.equal(swipe([[10], [25], [15]]), 'S1')
})

test('a swipe does nothing with a single screen or outside the desktop app', () => {
  assert.equal(swiper(watching(['S1']))(SWIPE), 'S1')
  assert.equal(watching(['S1', 'S2'], {}).$('palco').onwheel, undefined)
})
