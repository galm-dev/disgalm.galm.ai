import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { runClient } from './cliente.js'

const stream = id => ({ getVideoTracks: () => id ? [{ id }] : [] })

function fixture() {
  const elements = new Map()
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', classList: { toggle() {} } })
    return elements.get(id)
  }
  let stats = new Map()
  const pc = { getStats: async () => stats }
  const p = { pc, telas: new Map([['tela', stream('remote-screen')]]), cam: stream('remote-camera'), amostras: [] }
  const state = {
    $, document: { getElementById: $, querySelector: () => $('env') },
    addEventListener() {}, Map, setInterval() {}, clearInterval() {},
  }
  runClient(state)
  state.pc = pc
  state.p = p
  state.screen = stream('screen')
  state.camera = stream('camera')
  runInNewContext("pares.set('peer', p); pessoas.set('peer', p); telas.splice(0, telas.length, screen); camStream = camera; foco = 'peer'", state)
  const previous = new Map()
  return {
    state, p, $, previous,
    async tick(rows) {
      stats = new Map(rows.map(r => [r.id, r]))
      await state.atualizarVideo('peer', pc, previous)
    },
  }
}

const source = (track = 'screen') => ({ id: 'source', type: 'media-source', trackIdentifier: track })
const out = (extra = {}) => ({
  id: 'out', type: 'outbound-rtp', kind: 'video', mediaSourceId: 'source',
  transportId: 'transport', timestamp: 1000, bytesSent: 1000, framesEncoded: 30,
  frameWidth: 1920, frameHeight: 1080, qualityLimitationReason: 'bandwidth', ...extra,
})
const incoming = (extra = {}) => ({
  id: 'in', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'remote-screen',
  timestamp: 1000, bytesReceived: 1000, framesDecoded: 30, packetsLost: 0,
  frameWidth: 1280, frameHeight: 720, ...extra,
})

test('send stats appear without received video and measure bytes between samples', async () => {
  const f = fixture()
  await f.tick([source(), out()])
  assert.match(f.$('env').textContent, /tela 1920x1080.*limitado: banda/)
  await f.tick([source(), out({ timestamp: 3000, bytesSent: 501000, framesEncoded: 90 })])
  assert.match(f.$('env').textContent, /30.0fps · 2000kbps/)
})

test('screen does not inherit resolution from the camera or last report', async () => {
  const f = fixture()
  await f.tick([
    source(), out(), incoming(),
    { ...source('camera'), id: 'camera-source' },
    out({ id: 'camera-out', mediaSourceId: 'camera-source', frameHeight: 320 }),
    incoming({ id: 'camera-in', trackIdentifier: 'remote-camera', frameHeight: 320 }),
  ])
  assert.match(f.$('env').textContent, /1920x1080/)
  assert.match(f.$('palco-stats').textContent, /1280x720/)
})

test('receive stats work without sending and clear the previous send indicator', async () => {
  const f = fixture()
  await f.tick([source(), out()])
  await f.tick([incoming()])
  assert.equal(f.$('env').textContent, '')
  assert.match(f.$('palco-stats').textContent, /1280x720/)
})

test('camera is measured when no screen is shared', async () => {
  const f = fixture()
  runInNewContext('telas.length = 0', f.state)
  f.p.telas = new Map()
  await f.tick([source('camera'), out(), incoming({ trackIdentifier: 'remote-camera' })])
  assert.match(f.$('env').textContent, /câmera 1920x1080/)
  assert.match(f.$('palco-stats').textContent, /1280x720/)
})

test('track replacement does not mix counters and absence clears old numbers', async () => {
  const f = fixture()
  await f.tick([incoming()])
  await f.tick([incoming({ id: 'new-in', timestamp: 3000, bytesReceived: 900000 })])
  assert.match(f.$('palco-stats').textContent, /\?fps · \?kbps/)
  await f.tick([])
  assert.equal(f.$('palco-stats').textContent, '')
  assert.equal(f.previous.size, 0)
})

test('measures selected path and preserves a zero bandwidth estimate', async () => {
  const f = fixture()
  await f.tick([
    source(), out(),
    { id: 'transport', selectedCandidatePairId: 'selected' },
    { id: 'selected', localCandidateId: 'local', remoteCandidateId: 'remote', availableOutgoingBitrate: 0 },
    { id: 'local', candidateType: 'relay' }, { id: 'remote', candidateType: 'host' },
    { id: 'unused', type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: 9000000 },
  ])
  assert.match(f.$('env').textContent, /banda estimada 0kbps · relay/)
})

test('missing fields, repeated timestamps and reset counters do not invent rates', async () => {
  const f = fixture()
  await f.tick([source(), out({ frameWidth: undefined, qualityLimitationReason: undefined })])
  assert.doesNotMatch(f.$('env').textContent, /limitado:/)
  await f.tick([source(), out()])
  assert.match(f.$('env').textContent, /\?fps · \?kbps/)
  await f.tick([source(), out({ timestamp: 3000, bytesSent: 0, framesEncoded: 0 })])
  assert.doesNotMatch(f.$('env').textContent, /NaN|Infinity|-[0-9]/)
})

test('a late result from a removed connection does not update the screen', async () => {
  const f = fixture()
  runInNewContext('pares.clear()', f.state)
  await f.tick([source(), out()])
  assert.equal(f.$('env').textContent, '')
})

test('stage follows the second selected screen and then the enlarged camera', async () => {
  const f = fixture()
  f.p.telas.set('two', { ...stream('second'), id: 'two' })
  const rows = [incoming(), incoming({ id: 'two', trackIdentifier: 'second', frameHeight: 900 }),
    incoming({ id: 'cam', trackIdentifier: 'remote-camera', frameHeight: 480 })]
  runInNewContext("seenScreen.set('peer', 'two')", f.state)
  await f.tick(rows)
  assert.match(f.$('palco-stats').textContent, /1280x900/)
  runInNewContext('camNoCentro = true', f.state)
  await f.tick(rows)
  assert.match(f.$('palco-stats').textContent, /1280x480/)
})

test('one SFU connection reports both directions, without peer entries or duplicate transitions', async () => {
  const f = fixture()
  f.state.navigator = { userAgent: 'test' }
  f.state.document.querySelector = f.$
  runInNewContext(`pares.clear()
    transporte = { nome: 'sfu', pares, diagnostico: { pc, amostras: [], anteriores: new Map(), transicoes: new Map() } }`, f.state)
  const midias = new Map([
    ['0', { mid: '0', direcao: 'envio', dono: 'me', track: 'screen', fonte: 'tela-1/video' }],
    ['1', { mid: '1', direcao: 'recebe', dono: 'peer', track: 'remote-screen', fonte: 'tela-1/video' }],
  ])
  for (const timestamp of [1000, 3000]) {
    const relatorio = new Map([['out', out({ timestamp, mid: '0' })],
      ['in', incoming({ timestamp, mid: '1', trackIdentifier: undefined, framesDecoded: timestamp * 0.03 })]])
    await f.state.atualizarVideo('sfu', f.state.pc, runInNewContext('transporte.diagnostico.anteriores', f.state), { midias, relatorio })
  }
  assert.match(f.$('#t-local .env').textContent, /→ SFU · 1920x1080/)
  assert.match(f.$('#t-peer .env').textContent, /← SFU · 1280x720/)
  assert.match(f.$('palco-stats').textContent, /30.0fps/)
  assert.doesNotMatch(f.$('palco-stats').textContent, /sem relato/)
  const report = JSON.parse(f.state.relatorio())
  assert.deepEqual(report.pares, [])
  assert.equal(report.sfu.amostras.length, 2)
  assert.deepEqual(report.sfu.amostras[1].fluxos.map(a => a.midia.dono), ['me', 'peer'])
  const changes = () => runInNewContext("filaTelemetria.filter(e => e.evento === 'video')", f.state)
  assert.equal(changes().length, 2)
  await f.state.atualizarVideo('sfu', f.state.pc, new Map(), { midias, relatorio: new Map() })
  assert.equal(changes().length, 4)
  assert.equal(changes().at(-1).recebe, null)
  assert.equal(f.$('palco-stats').textContent, '')
})

test('atualizarVideo resolves remote-inbound-rtp in any order, calls getSenders once, and skips unchanged DOM writes', async () => {
  const f = fixture()
  let senderCalls = 0, envWrites = 0, envToggles = 0, palcoWrites = 0
  const env = f.$('env'), palco = f.$('palco-stats')
  let envText = '', palcoText = ''
  const envClasses = new Set()
  Object.defineProperty(env, 'textContent', { get: () => envText, set: v => { envWrites++; envText = v } })
  Object.defineProperty(palco, 'textContent', { get: () => palcoText, set: v => { palcoWrites++; palcoText = v } })
  env.classList = {
    contains: c => envClasses.has(c),
    toggle: (c, on) => { envToggles++; on ? envClasses.add(c) : envClasses.delete(c) },
  }
  f.p.pc.getSenders = () => {
    senderCalls++
    return [{ track: f.state.screen.getVideoTracks()[0], getParameters: () => ({ encodings: [{ maxBitrate: 4000000, maxFramerate: 30 }] }) }]
  }

  // remote-inbound-rtp intentionally placed BEFORE outbound-rtp in the stats map.
  const rows = [
    { id: 'rin', type: 'remote-inbound-rtp', localId: 'out', fractionLost: 0.02, roundTripTime: 0.04 },
    source(), out({ timestamp: 1000, bytesSent: 1000, framesEncoded: 30, qualityLimitationReason: 'bandwidth' }),
  ]
  await f.tick(rows)
  assert.equal(senderCalls, 1)
  assert.equal(f.p.amostras.at(-1).envio.perda, 0.02)
  assert.equal(f.p.amostras.at(-1).envio.rttMs, 40)
  assert.equal(envClasses.has('limitado'), true)

  // Two steady ticks with identical rendered output perform zero extra DOM writes/toggles.
  await f.tick([
    { id: 'rin', type: 'remote-inbound-rtp', localId: 'out', fractionLost: 0.02, roundTripTime: 0.04 },
    source(), out({ timestamp: 3000, bytesSent: 501000, framesEncoded: 90, qualityLimitationReason: 'bandwidth' }),
  ])
  const writesBeforeSteady = envWrites, togglesBeforeSteady = envToggles, palcoBeforeSteady = palcoWrites
  await f.tick([
    { id: 'rin', type: 'remote-inbound-rtp', localId: 'out', fractionLost: 0.02, roundTripTime: 0.04 },
    source(), out({ timestamp: 5000, bytesSent: 1001000, framesEncoded: 150, qualityLimitationReason: 'bandwidth' }),
  ])
  assert.equal(senderCalls, 3)
  assert.equal(envWrites, writesBeforeSteady)
  assert.equal(envToggles, togglesBeforeSteady)
  assert.equal(palcoWrites, palcoBeforeSteady)

  // If another path (e.g. SFU stats) clears the 'limitado' class directly, P2P restores it.
  envClasses.delete('limitado')
  await f.tick([
    { id: 'rin', type: 'remote-inbound-rtp', localId: 'out', fractionLost: 0.02, roundTripTime: 0.04 },
    source(), out({ timestamp: 7000, bytesSent: 1501000, framesEncoded: 210, qualityLimitationReason: 'bandwidth' }),
  ])
  assert.equal(envClasses.has('limitado'), true)
  assert.equal(envToggles, togglesBeforeSteady + 1)
})
