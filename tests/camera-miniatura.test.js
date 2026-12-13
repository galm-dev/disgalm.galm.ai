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

function track(id) {
  return {
    id, kind: 'video', readyState: 'live', enabled: true, muted: false,
    stop() { this.readyState = 'ended' },
    getSettings: () => ({ width: 640, height: 360 }),
    addEventListener() {},
  }
}

function sala() {
  const elementNodes = new Map()
  class FakeElement {
    constructor() {
      this.textContent = ''; this.value = ''; this.hidden = false; this.dataset = {}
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
    addEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 }, MediaStream: Stream,
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => new Stream([track('cam-local')]),
        getDisplayMedia: async () => new Stream([track('tela-local-' + ++seq)]),
      },
    },
  }
  runClient(state)
  for (const f of ['atualizarParticipantes', 'aplicarQualidade', 'avisarBandeja', 'classificar']) state[f] = () => {}
  const run = code => runInNewContext(code, state)
  run("transporte = { publicar() {}, parar() {}, planejarEnvio() { return { copias: 0, kbpsPorCopia: 0 } } }; perfil.nome = 'Eu'")

  const primeira = s => s?.getVideoTracks()[0]?.id ?? null
  const quadro = id => {
    const tile = $('t-' + id)
    return {
      tileTela: primeira(tile?.querySelector('.v-tela')?.srcObject),
      tileCam: primeira(tile?.querySelector('.v-cam')?.srcObject),
      tileMini: !!tile?.querySelector('.mini'),
      palco: primeira($('v-palco').srcObject),
      palcoMini: primeira($('v-palco-mini').srcObject),
      miniOculta: $('v-palco-mini').hidden,
    }
  }
  const receber = sid => state.receberTrack('b', track(sid), { id: sid })
  const anunciar = (telas, cam = null) =>
    state.receberSinal('b', { estado: { compartilhando: telas.length > 0, idsTelas: telas, idCam: cam, camera: !!cam } })
  return { $, state, run, quadro, receber, anunciar }
}

test('camera then screen: screen in tile and stage, camera in both thumbnails', async () => {
  const s = sala()
  await s.run('alternarCam()'); await s.run('adicionarTela()')
  const q = s.quadro('local')
  assert.equal(q.tileMini, true)
  assert.equal(q.tileCam, 'cam-local')
  assert.equal(q.palco, q.tileTela)
  assert.equal(q.palcoMini, 'cam-local')
  assert.equal(q.miniOculta, false)
})

test('screen then camera: camera enters the stage thumbnail without refocusing', async () => {
  const s = sala()
  await s.run('adicionarTela()'); await s.run('alternarCam()')
  const q = s.quadro('local')
  assert.equal(q.tileMini, true)
  assert.equal(q.palco, q.tileTela)
  assert.equal(q.palcoMini, 'cam-local')
  assert.equal(q.miniOculta, false)
})

test('turning off camera while sharing removes the stopped camera from stage, even when centered', async () => {
  for (const trocada of [false, true]) {
    const s = sala()
    await s.run('alternarCam()'); await s.run('adicionarTela()')
    if (trocada) s.$('v-palco-mini').onclick()
    assert.equal(s.quadro('local').palco, trocada ? 'cam-local' : s.quadro('local').tileTela)
    s.run('pararCam()')
    const q = s.quadro('local')
    assert.equal(q.tileCam, null)
    assert.equal(q.tileMini, false)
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
      { tileTela: 'S', tileCam: 'C', tileMini: true, palco: 'S', palcoMini: 'C', miniOculta: false })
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
  await s.run('alternarCam()'); await s.run('adicionarTela()')
  const stage = s.$('v-palco'), mini = s.$('v-palco-mini')
  const tile = s.$('t-local'), screen = tile.querySelector('.v-tela'), cam = tile.querySelector('.v-cam')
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
