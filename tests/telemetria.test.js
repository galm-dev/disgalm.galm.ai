import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { runClient } from './cliente.js'

const stream = id => {
  const tracks = id ? [{ id }] : []
  return { getVideoTracks: () => tracks }
}

function fixture() {
  const elements = new Map()
  const $ = id => {
    if (!elements.has(id))
      elements.set(id, { id, textContent: '', value: '', hidden: true, innerHTML: '', classList: { toggle() {} } })
    return elements.get(id)
  }
  let stats = new Map()
  const enviados = []
  const pc = {
    getStats: async () => stats, connectionState: 'connected', iceConnectionState: 'connected',
    signalingState: 'stable', getSenders: () => [],
  }
  const canal = { readyState: 'open', send: m => enviados.push(JSON.parse(m)) }
  const p = { pc, nome: 'A', telas: new Map([['tela', stream('remote-screen')]]), cam: stream(), amostras: [], canal, estado: {} }
  const state = {
    document: { getElementById: $, querySelector: () => $('env') },
    navigator: { userAgent: 'teste' },
    addEventListener() {}, setInterval() {}, clearInterval() {},
  }
  $('logbox').open = true
  runClient(state)
  Object.assign(state, { pc, p, screen: stream('screen') })
  runInNewContext("pares.set('peer', p); pessoas.set('peer', p); telas.splice(0, telas.length, screen); foco = 'peer'", state)
  const previous = new Map()
  return {
    state, p, pc, $, enviados,
    run: code => runInNewContext(code, state),
    async tick(rows) {
      stats = new Map(rows.map(r => [r.id, r]))
      await state.atualizarVideo('peer', pc, previous)
    },
  }
}

const source = { id: 'source', type: 'media-source', trackIdentifier: 'screen', width: 1920, height: 1080, framesPerSecond: 30 }

test('sustained low-bitrate H264 screen compression keeps the negotiated codec instead of switching to software AV1', async () => {
  const f = fixture()
  const codecs = [{ mimeType: 'video/H264', payloadType: 102 }, { mimeType: 'video/AV1', payloadType: 45 }]
  const writes = []
  const sender = {
    track: f.state.screen.getVideoTracks()[0],
    getParameters: () => ({ codecs, encodings: [{ maxFramerate: 30, maxBitrate: 8000000 }] }),
    async setParameters(params) { writes.push(params) },
  }
  f.pc.getSenders = () => [sender]
  f.$('codec').value = 'auto'
  let framesEncoded = 0, qpSum = 0
  for (let i = 0; i < 4; i++) {
    framesEncoded += 12
    qpSum += 12 * 45
    await f.tick([source, { id: 'codec', ...codecs[0] },
      out({ codecId: 'codec', ssrc: 3, framesEncoded, qpSum, targetBitrate: 35000, timestamp: framesEncoded * 100 })])
  }
  assert.deepEqual(writes, [])
})

const out = (extra = {}) => ({
  id: 'out', type: 'outbound-rtp', kind: 'video', mediaSourceId: 'source', transportId: 'transport',
  timestamp: 1000, bytesSent: 1000, framesEncoded: 30, frameWidth: 1920, frameHeight: 1080,
  qualityLimitationReason: 'none', targetBitrate: 3000000, encoderImplementation: 'libvpx', ...extra,
})
const incoming = (extra = {}) => ({
  id: 'in', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'remote-screen', transportId: 'transport',
  timestamp: 1000, bytesReceived: 1000, framesDecoded: 30, packetsLost: 0, packetsReceived: 100,
  framesDropped: 0, frameWidth: 1920, frameHeight: 1080, ...extra,
})
const transporte = [
  { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
  { id: 'pair', localCandidateId: 'l', remoteCandidateId: 'r', availableOutgoingBitrate: 140000, currentRoundTripTime: 0.08 },
  { id: 'l', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tcp', url: 'turn:turn.example:443?transport=tcp' },
  { id: 'r', candidateType: 'srflx', protocol: 'udp' },
]
const relato = (envio, extra = {}) => ({
  envio: { res: '1920x1080', limite: 'none', alvoKbps: 3000, ...envio },
  transporte: { caminho: 'srflx/udp → srflx', bweKbps: 5000 },
  config: { maxKbps: 4000 }, recebidoEm: Date.now(), ...extra,
})

test('correlates capture, encoder and receiver by stream and generation even without a pixel reader', async () => {
  const f = fixture()
  const track = { id: 'screen', getSettings: () => ({ frameRate: 60 }) }
  const fonte = { tipo: 'tela-video', id: 'tela-2/video', geracao: 2, stream: { id: 'msid' },
    track, inicioCaptura: Date.now() - 10000 }
  const registry = { lista: () => [fonte], porId: () => fonte }
  const pessoa = { telas: new Map([['msid', stream('remote-screen')]]), estado: { fontes: [
    { tipo: 'tela-video', id: fonte.id, geracao: 2, stream: 'msid' },
  ] } }
  let tick = 0
  const transporte = { nome: 'mesh', async stats() {
    const timestamp = 1000 + 1500 * tick
    const stats = [{ ...source, frames: 90 * tick },
      out({ framesEncoded: 3 * tick, timestamp }), incoming({ framesDecoded: 3 * tick, timestamp })]
    tick++
    return [{ pessoa: 'peer', relatorio: new Map(stats.map(r => [r.id, r])) }]
  } }
  f.state.setTimeout = queueMicrotask
  const linhas = new Map()
  await f.state.medirQuadrosTela(registry, new Map([['peer', pessoa]]), transporte, () => true,
    (evento, fields) => linhas.set(evento, fields))
  assert.equal(linhas.size, 3)
  for (const fields of linhas.values()) {
    assert.equal(fields.stream, 'msid')
    assert.equal(fields.geracao, 2)
    assert.equal(fields.janela, linhas.get('captura_tela').janela)
  }
  assert.equal(linhas.get('captura_tela').observacao, 'indisponivel')
  assert.equal(linhas.get('envio_tela').quadrosCapturados, 90)
  assert.equal(linhas.get('envio_tela').quadrosCodificados, 3)
  assert.equal(linhas.get('recepcao_tela').recebe.fps, 2)
})

test('receiver shows the sender-reported cause: bandwidth via TURN/tcp', async () => {
  const f = fixture()
  f.p.relato = relato({ limite: 'bandwidth', alvoKbps: 140 },
    { transporte: { caminho: 'relay/tcp → srflx', bweKbps: 140 } })
  await f.tick([incoming()])
  assert.match(f.$('palco-stats').textContent, /banda de A: estimativa 140kbps via TURN\/tcp/)
  assert.equal(f.p.amostras.length, 1)
  assert.equal(f.p.amostras[0].relato.envio.limite, 'bandwidth')
  assert.match(f.$('log').textContent, /vídeo de A: banda de A/)
})

test('causes follow the order in which one masks another', () => {
  const { state } = fixture()
  const d = (recebe, r) => state.diagnosticar({ perda: 0, ...recebe }, r, 'A')
  assert.equal(d({}, relato({ limite: 'cpu', encoder: 'libvpx' })), 'CPU de A (encoder libvpx)')
  assert.equal(d({ perda: 0.12 }, relato({ limite: 'bandwidth' })), 'perda de 12% entre A e você')
  assert.equal(d({}, relato({ perda: 0.2 })), 'perda de 20% entre A e você')
  assert.equal(d({}, relato({ limite: 'bandwidth', alvoKbps: 3900 })), 'teto de 4000kbps configurado por A')
  assert.equal(d({}, relato({ limite: 'bandwidth', alvoKbps: 900 })), 'banda de A: estimativa 5000kbps')
  // maintain-resolution: Chrome says 'none', but the encoder sends 2 of 30 frames.
  assert.equal(d({}, relato({ fps: 2, fpsCaptura: 30, alvoKbps: 140 })), 'envio de A: 2 fps codificados, 30 fps na captura')
  // Latency/jitter spikes with 0% loss indicate network queueing/bufferbloat.
  assert.match(d({ jitterMs: 180 }, relato({ fps: 1, fpsCaptura: 60, alvoKbps: 30 })), /latência\/jitter na rede \(jitter 180ms, sem perda\)/)
  assert.match(d({}, relato({ limite: 'bandwidth', alvoKbps: 30, rttMs: 250 })), /latência\/jitter na rede \(RTT 250ms, sem perda\)/)
  assert.equal(d({}, relato({ fps: 5, fpsCaptura: 5 })), '')
  assert.equal(d({ descartadosPorS: 5, decoder: 'libvpx' }, relato()), 'seu navegador descarta quadros (decoder libvpx)')
  assert.equal(d({}, undefined), 'sem relato do emissor')
  assert.equal(d({}, relato()), '')
  assert.equal(state.diagnosticar(null, relato({ limite: 'cpu' }), 'A'), '')
})

test('an old report does not count as a cause', async () => {
  const f = fixture()
  f.p.relato = relato({ limite: 'cpu' }, { recebidoEm: Date.now() - 10000 })
  await f.tick([incoming()])
  assert.match(f.$('palco-stats').textContent, /sem relato do emissor/)
})

test('sender sends its own send stats, transport and applied encoder settings to the peer', async () => {
  const f = fixture()
  const track = f.state.screen.getVideoTracks()[0]
  track.contentHint = 'motion'
  f.pc.getSenders = () => [{ track, getParameters: () => ({
    degradationPreference: 'maintain-resolution', encodings: [{ maxBitrate: 4000000, maxFramerate: 30 }] }) }]
  await f.tick([source, out(), { id: 'rin', type: 'remote-inbound-rtp', localId: 'out', fractionLost: 0.01, roundTripTime: 0.05 }, ...transporte])
  await f.tick([source, out({ timestamp: 3000, bytesSent: 251000, framesEncoded: 90, qualityLimitationReason: 'bandwidth' }), ...transporte])
  const [, segundo] = f.enviados
  assert.deepEqual(
    { ...segundo.envio, tempoLimitado: undefined },
    { res: '1920x1080', fps: 30, kbps: 1000, alvoKbps: 3000, captura: '1920x1080', fpsCaptura: 30, limite: 'bandwidth',
      encoder: 'libvpx', tempoLimitado: undefined })
  assert.equal(f.enviados[0].envio.perda, 0.01)
  assert.equal(f.enviados[0].envio.rttMs, 50)
  assert.deepEqual(segundo.transporte,
    { caminho: 'relay/tcp → srflx', relay: 'turn:turn.example:443?transport=tcp', bweKbps: 140, rttMs: 80 })
  assert.equal(segundo.config.degradacao, 'maintain-resolution')
  assert.equal(segundo.config.maxKbps, 4000)
  assert.match(f.$('log').textContent, /caminho com A: relay\/tcp → srflx/)
  assert.match(f.$('log').textContent, /envio para A: limitado por bandwidth em 1920x1080 30fps, estimativa 140kbps/)
})

test('config reports the audio parameters read back from each sender and a change reaches telemetry', async () => {
  const f = fixture()
  const sent = []
  f.state.telemetria = (evento, fields) => sent.push({ evento, ...fields })
  const mic = { id: 'mic', kind: 'audio' }
  f.state.audioTrack = mic
  f.run("fontes.abrir('mic', audioTrack, {})")
  let encoding = { maxBitrate: 48000, networkPriority: 'high' }
  f.pc.getSenders = () => [
    { track: f.state.screen.getVideoTracks()[0], getParameters: () => ({ encodings: [{ maxBitrate: 4000000 }] }) },
    { track: mic, getParameters: () => ({ encodings: [encoding] }) },
    { track: null, getParameters() { throw Error('stopped sender') } },
  ]
  await f.tick([source, out(), ...transporte])
  assert.deepEqual(f.enviados.at(-1).config.audio, [{ tipo: 'mic', maxKbps: 48, prioridade: 'high' }])
  await f.tick([source, out({ timestamp: 3000 }), ...transporte])
  assert.equal(sent.length, 1)
  encoding = { maxBitrate: 48000, networkPriority: 'low' }
  await f.tick([source, out({ timestamp: 5000 }), ...transporte])
  assert.deepEqual(sent.map(e => e.config.audio[0].prioridade), ['high', 'low'])
})

test('transitions enter the log once; samples stop at five minutes', async () => {
  const f = fixture()
  for (let i = 0; i < 160; i++) await f.tick([source, out({ timestamp: 1000 + i * 2000 }), ...transporte])
  assert.equal(f.p.amostras.length, 150)
  assert.equal(f.$('log').textContent.match(/caminho com A/g).length, 1)
  assert.doesNotMatch(f.$('log').textContent, /envio para A/)
})

test('screen requests maintain-resolution; camera keeps its own hint', async () => {
  const f = fixture()
  const tela = { id: 'screen', kind: 'video', applyConstraints: async () => {}, getSettings: () => ({ width: 1920, height: 1080, frameRate: 30 }) }
  const cam = { id: 'camera', kind: 'video' }
  const appliedParams = new Map()
  const sender = (track, ignoreParams) => ({
    track,
    getParameters: () => ({ encodings: [{}], ...(ignoreParams ? {} : appliedParams.get(track)) }),
    setParameters: async par => { appliedParams.set(track, par) },
  })
  f.pc.getSenders = () => [sender(tela), sender(cam)]
  Object.assign(f.state, { tela, cam })
  f.run(`telas.splice(0, telas.length, { getVideoTracks: () => [tela] }); camStream = { getVideoTracks: () => [cam] }
    fontes.abrir('tela-video', tela, telas[0], { tela: fontes.novaTela() }); fontes.abrir('camera', cam, camStream)`)
  await f.run('aplicarQualidade()')
  assert.equal(appliedParams.get(tela).degradationPreference, 'maintain-resolution')
  assert.equal(appliedParams.get(cam).degradationPreference, undefined)
  assert.doesNotMatch(f.$('log').textContent, /não aplicou/)

  f.pc.getSenders = () => [sender(tela, true)]
  await f.run('aplicarQualidade()')
  assert.match(f.$('log').textContent, /navegador não aplicou maintain-resolution na tela \(ficou sem valor\)/)
})

test('report combines peers, departed peers and timestamped events', async () => {
  const f = fixture()
  await f.tick([source, out(), ...transporte])
  f.run("log('evento qualquer'); saidos.push({ id: 'velho', nome: 'B', amostras: [] })")
  const r = JSON.parse(f.run('relatorio()'))
  assert.equal(r.navegador, 'teste')
  assert.equal(r.pares[0].nome, 'A')
  assert.equal(r.pares[0].canal, 'open')
  assert.equal(r.pares[0].amostras.length, 1)
  assert.equal(r.saidos[0].nome, 'B')
  assert.match(r.eventos.at(-1), /^\d\d:\d\d:\d\d\.\d{3} evento qualquer$/)
})

test('local relay bytes report the delta since last send, adding ICE restarts', async () => {
  const f = fixture()
  const caminho = (par, local, bytesSent, bytesReceived) => [
    { id: 'transport', type: 'transport', selectedCandidatePairId: par },
    { id: par, localCandidateId: local, remoteCandidateId: 'r', bytesSent, bytesReceived },
    { id: 'l', candidateType: 'relay', protocol: 'udp', relayProtocol: 'udp', url: 'turn:turn.example:3478?transport=udp' },
    { id: 'h', candidateType: 'host', protocol: 'udp' },
    { id: 'r', candidateType: 'relay', protocol: 'udp' },
  ]
  const eventos = () => JSON.parse(f.run("JSON.stringify(filaTelemetria.filter(e => e.evento === 'relay_bytes'))"))

  // Relay only on the other side: traffic belongs to its event, not this one.
  await f.tick(caminho('direto', 'h', 500, 500))
  f.run("informarRelay('peer', p)")
  assert.equal(eventos().length, 0)

  await f.tick(caminho('a', 'l', 1000, 5000))
  await f.tick(caminho('a', 'l', 3000, 9000))
  f.run("informarRelay('peer', p)")
  await f.tick(caminho('b', 'l', 200, 100))
  f.run("informarRelay('peer', p); informarRelay('peer', p)")

  const ev = eventos()
  assert.deepEqual(ev.map(e => [e.enviados, e.recebidos]), [[3000, 9000], [200, 100]])
  assert.equal(ev[0].par, 'peer')
  assert.equal(ev[0].protocolo, 'udp')
  assert.equal(ev[0].relay, 'turn:turn.example:3478?transport=udp')
})

test('tipoIp classifies ipv4, ipv6 and vpn without exposing addresses; bitrateAutomatico scales by resolution and fps', () => {
  const { state } = fixture()
  assert.equal(state.tipoIp('192.168.0.5'), 'ipv4')
  assert.equal(state.tipoIp('2804:14d:7e81::1'), 'ipv6')
  assert.equal(state.tipoIp('100.78.24.58'), 'vpn')
  assert.equal(state.tipoIp('fd7a:115c:a1e0::1'), 'vpn')
  assert.equal(state.tipoIp(''), undefined)
  assert.equal(state.bitrateAutomatico(1920, 1080, 30), 8000)
  assert.equal(state.bitrateAutomatico(1920, 1080, 60), 12000)
  assert.equal(state.bitrateAutomatico(2560, 1440, 60), 21000)
  assert.ok(state.bitrateAutomatico(3840, 2160, 60) >= 30000)
})

test('screen preserves resolution and uses a single temporal layer from 30 fps up', async () => {
  const f = fixture()
  const tela = { id: 'screen', kind: 'video', applyConstraints: async () => {}, getSettings: () => ({}) }
  let params
  f.pc.getSenders = () => [{ track: tela, getParameters: () => params ?? { encodings: [{}] },
    setParameters: async p => { params = p } }]
  f.state.tela = tela
  f.run(`telas.splice(0, telas.length, { getVideoTracks: () => [tela] })
    fontes.abrir('tela-video', tela, telas[0], { tela: fontes.novaTela() })`)
  for (const preset of ['codigo', 'equil', 'fluido60', 'fluido', 'jogo', 'max']) {
    await f.run(`qualidade = copyPreset(PRESETS.${preset}); aplicarQualidade()`)
    assert.equal(params.degradationPreference, 'maintain-resolution', preset)
    if (preset !== 'codigo') assert.equal(params.encodings[0].scalabilityMode, 'L1T1', preset)
  }
  await f.run('qualidade.captura.fps = 30; aplicarQualidade()')
  assert.equal(params.encodings[0].scalabilityMode, 'L1T1')
  assert.equal(params.degradationPreference, 'maintain-resolution')
  await f.run('qualidade.captura.fps = 60; aplicarQualidade()')
  assert.equal(params.encodings[0].scalabilityMode, 'L1T1')
  assert.equal(params.degradationPreference, 'maintain-resolution')
})

test('video counters reflect the sample window, with cumulative buffer on first or idle sample', async () => {
  const f = fixture()
  await f.tick([source, out({ qpSum: 600, keyFramesEncoded: 5 }),
    incoming({ jitterBufferDelay: 1, jitterBufferEmittedCount: 100, keyFramesDecoded: 4 })])
  assert.equal(f.p.amostras[0].recebe.bufferMs, 10)
  assert.equal(f.p.amostras[0].envio.qpMedio, undefined)
  const received = { jitterBufferDelay: 2, jitterBufferEmittedCount: 110, keyFramesDecoded: 6, powerEfficientDecoder: false }
  await f.tick([source, out({ timestamp: 3000, qpSum: 900, framesEncoded: 40, keyFramesEncoded: 8, scalabilityMode: 'L1T2' }),
    incoming({ ...received, timestamp: 3000 })])
  const { envio, recebe } = f.p.amostras[1]
  assert.equal(envio.qpMedio, 30)
  assert.equal(envio.keyframes, 3)
  assert.equal(envio.escalabilidade, 'L1T2')
  assert.equal(recebe.bufferMs, 100)
  assert.equal(recebe.keyframes, 2)
  assert.equal(recebe.eficiente, false)
  await f.tick([source, out({ timestamp: 5000, qpSum: 1, keyFramesEncoded: 1 }),
    incoming({ ...received, timestamp: 5000 })])
  assert.equal(f.p.amostras[2].recebe.bufferMs, 18)
  assert.equal(f.p.amostras[2].envio.keyframes, undefined)
  assert.equal(f.p.amostras[2].envio.qpMedio, undefined)
})

test('samples measure every audio playing from the peer, each with its own buffer', async () => {
  const f = fixture()
  f.p.audios = new Map([
    ['voz', { tipo: 'voz', track: { id: 'remote-mic' } }],
    ['msid', { tipo: 'tela', track: { id: 'remote-audio' } }],
  ])
  f.p.estado = { fontes: [
    { tipo: 'mic', id: 'mic-1', stream: 'voz' },
    { tipo: 'tela-video', id: 'tela-3/video', stream: 'msid' },
    { tipo: 'tela-audio', id: 'tela-3/audio', stream: 'msid' },
  ] }
  const audio = (id, trackIdentifier, extra) => ({ id, type: 'inbound-rtp', kind: 'audio', trackIdentifier,
    timestamp: 1000, bytesReceived: 0, packetsReceived: 0, packetsLost: 0, jitterBufferDelay: 0,
    jitterBufferEmittedCount: 0, totalSamplesReceived: 0, concealedSamples: 0, ...extra })
  const withdrawn = audio('withdrawn', 'withdrawn')
  await f.tick([incoming(), audio('mic', 'remote-mic'), audio('tela', 'remote-audio'), withdrawn])
  const received = { timestamp: 3000, bytesReceived: 32000, packetsReceived: 90, packetsLost: 10,
    jitterBufferEmittedCount: 96000, totalSamplesReceived: 96000 }
  await f.tick([incoming({ timestamp: 3000 }), withdrawn,
    audio('mic', 'remote-mic', { ...received, jitterBufferDelay: 3840 }),
    audio('tela', 'remote-audio', { ...received, jitterBufferDelay: 48000, concealedSamples: 9600 })])
  const exported = JSON.parse(f.run('relatorio()'))
  assert.deepEqual(exported.pares[0].amostras[1].audios, [
    { fonte: 'mic-1', tipo: 'voz', kbps: 128, perda: 0.1, bufferMs: 40, ocultado: 0 },
    { fonte: 'tela-3/audio', tipo: 'tela', kbps: 128, perda: 0.1, bufferMs: 500, ocultado: 0.1 },
  ])
})

test('received voice keeps its source after the peer changes microphone or filter', async () => {
  const f = fixture()
  // replaceTrack keeps the original stream here; the announcement carries the new one.
  f.p.audios = new Map([
    ['original', { tipo: 'voz', track: { id: 'remote-mic' } }],
    ['msid', { tipo: 'tela', track: { id: 'remote-audio' } }],
  ])
  f.p.estado = { fontes: [
    { tipo: 'mic', id: 'mic-1', geracao: 2, stream: 'novo' },
    { tipo: 'tela-audio', id: 'tela-3/audio', stream: 'msid' },
  ] }
  const audio = (id, trackIdentifier) => ({ id, type: 'inbound-rtp', kind: 'audio', trackIdentifier, timestamp: 1000 })
  const fontes = () => JSON.parse(f.run('relatorio()')).pares[0].amostras.at(-1).audios.map(a => a.fonte)
  await f.tick([incoming(), audio('mic', 'remote-mic'), audio('tela', 'remote-audio')])
  assert.deepEqual(fontes(), ['mic-1', 'tela-3/audio'])

  // An unannounced audio is not the microphone while the announced stream is playing.
  f.p.audios.set('novo', { tipo: 'voz', track: { id: 'other-mic' } })
  await f.tick([incoming({ timestamp: 3000 }), audio('mic', 'remote-mic'), audio('outro', 'other-mic')])
  assert.deepEqual(fontes(), [undefined, 'mic-1'])
})

test('screen telemetry uses its own two snapshots for receiver buffer and keyframes', async () => {
  const f = fixture()
  f.state.setTimeout = fn => fn()
  const reports = [incoming({ jitterBufferDelay: 1, jitterBufferEmittedCount: 100, keyFramesDecoded: 8 }),
    incoming({ timestamp: 2500, jitterBufferDelay: 1.5, jitterBufferEmittedCount: 110, keyFramesDecoded: 9 })]
  let summary
  await f.state.medirQuadrosTela({ lista: () => [] }, new Map([['peer', f.p]]), {
    stats: async () => [{ pessoa: 'peer', relatorio: new Map([['in', reports.shift()]]) }],
  }, () => true, (event, fields) => { if (event === 'recepcao_tela') summary = fields.recebe })
  assert.equal(summary.bufferMs, 50)
  assert.equal(summary.keyframes, 1)
})

test('pending hardware detection never delays negotiation or replaces a manual selection', async () => {
  const f = fixture()
  const { promise, resolve } = Promise.withResolvers()
  f.state.RTCRtpSender = { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264' }] }) }
  f.state.navigator.mediaCapabilities = { encodingInfo: () => promise }
  const selector = f.$('codec')
  selector.value = 'auto'
  selector.onchange()
  assert.equal(f.run('ordemCodecs()[0]'), 'video/vp9')
  selector.value = 'av1'
  resolve({ supported: true, powerEfficient: true })
  await f.state.disgalmTransporte.resolverOrdemCodecsVideo()
  assert.equal(f.run('ordemCodecs()[0]'), 'video/av1')
  selector.value = 'auto'
  assert.equal(f.run('ordemCodecs()[0]'), 'video/h264')
  f.run("sala = {}; screenCycle({ tipo: 'tela-video', track: {}, stream: {} }, 'inicio')")
  assert.deepEqual([...f.run('filaTelemetria.at(-1).codecsHW')], ['video/h264'])
})
