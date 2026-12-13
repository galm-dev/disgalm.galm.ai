// Measure CPU of a synthetic call in a local room by process and thread,
// varying one thing at a time. Linux only (reads /proc).
//
//   wrangler dev (production Sala, login replaced by fixed member: sala.js)
//   + 2–4 headless browsers with fake media (mic, camera and screen), each
//     with its own profile and no sound (--mute-audio)
//
//   node desktop/teste/e2e/cpu.mjs [--segundos=60] [--aquecer=15]
//        [--cenarios=base,sem-filtro,...] [--navegador=/usr/bin/google-chrome-stable]
//        [--participantes=2] [--codec=auto|av1|vp9|vp8|h264] [--saida=arquivo.json]
//        [--fonte-tela=fake|canvas60] [--banda-kbps=1000] (screen cap per peer)
//        [--degradacao=maintain-resolution|balanced|maintain-framerate]
//
// WRANGLER points to the wrangler binary (default: worker/node_modules/.bin/wrangler).
// Nothing touches the machine user's screen, audio or clipboard: headless,
// muted and using fake devices.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const opt = (n, d) => process.argv.find(a => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=') ?? d
const SECONDS = Number(opt('segundos', 60))
const WARMUP = Number(opt('aquecer', 15))
const BROWSER = opt('navegador', '/usr/bin/google-chrome-stable')
const COUNT = Number(opt('participantes', 2))
const CODEC = opt('codec', 'auto')
if (![2, 3, 4].includes(COUNT)) throw new Error('--participantes must be 2, 3 or 4')
if (!['auto', 'av1', 'vp9', 'vp8', 'h264'].includes(CODEC)) throw new Error('invalid --codec')
const SOURCE = opt('fonte-tela', 'fake')
const CAP = opt('banda-kbps', null)
const DEGRADATION = opt('degradacao', null)
const bandaKbps = CAP === null ? null : Number(CAP)
if (!['fake', 'canvas60'].includes(SOURCE)) throw new Error('invalid --fonte-tela')
if (CAP !== null && (!Number.isSafeInteger(bandaKbps) || bandaKbps <= 0 || bandaKbps * 1000 > 0xffffffff))
  throw new Error('invalid --banda-kbps')
if (DEGRADATION !== null && !['maintain-resolution', 'balanced', 'maintain-framerate'].includes(DEGRADATION))
  throw new Error('invalid --degradacao')
const SAIDA = opt('saida', '')
// With a compositor (WAYLAND_DISPLAY), the window is real: composition and GPU
// count as in a call. Without one, run headless.
const WINDOW = opt('janela', process.env.WAYLAND_DISPLAY ? '1' : '0') === '1'
const REPO = resolve(import.meta.dirname, '..', '..', '..')
const WRANGLER = process.env.WRANGLER || join(REPO, 'worker', 'node_modules', '.bin', 'wrangler')
const PORT = Number(opt('porta', 8799))
const ORIGIN = `http://127.0.0.1:${PORT}`
const SALA = `cpu-${Date.now().toString(36)}`
const TICK = 100 // CLK_TCK do Linux
const esperar = ms => new Promise(r => setTimeout(r, ms))
const filhos = []
const tmp = mkdtempSync(join(tmpdir(), 'disgalm-cpu-'))

function log(...a) { console.error(new Date().toISOString().slice(11, 19), ...a) }

// Each scenario starts from the same state: RNNoise filter, no screen or camera.
// `a` runs on sender A; the others only watch.
const SCENARIOS = {
  'base':            { ruido: 'rnnoise' },
  'sem-filtro':      { ruido: 'desligado' },
  'filtro-navegador':{ ruido: 'navegador' },
  'deepfilter':      { ruido: 'deepfilter' },
  'tela-equil':      { ruido: 'rnnoise', tela: 'equil' },
  'tela-fluido60':   { ruido: 'rnnoise', tela: 'fluido60' },
  'tela-fluido60-sem-quadros': { ruido: 'rnnoise', tela: 'fluido60', semQuadros: true },
  'tela-equil-cam':  { ruido: 'rnnoise', tela: 'equil', camera: true },
  'tela-codigo':     { ruido: 'rnnoise', tela: 'codigo' },
  'tela-fluido':     { ruido: 'rnnoise', tela: 'fluido' },
  'tela-jogo':       { ruido: 'rnnoise', tela: 'jogo' },
  'camera':          { ruido: 'rnnoise', camera: true },
  // Experiments: `js` runs on both pages and is not undone, so run them last.
  'sem-stats':       { ruido: 'rnnoise', js: 'for (const p of pares.values()) clearInterval(p.timer)' },
  'sem-raf':         { ruido: 'rnnoise', js: 'window.requestAnimationFrame = () => 0' },
  'sem-transicao':   { ruido: 'rnnoise', js: "document.head.insertAdjacentHTML('beforeend', '<style>*{transition:none!important}</style>')" },
  // Silence on both sides: neither speaking ring lights up.
  'mudo':            { ruido: 'rnnoise', mudo: true },
  'deepfilter-mudo': { ruido: 'deepfilter', mudo: true },
}
const NAMES = opt('cenarios', Object.keys(SCENARIOS).join(',')).split(',')

// Opt-in controls reproduce track-only mute, keeping inference running.
SCENARIOS['mudo-controle'] = { ruido: 'rnnoise', controle: true }
SCENARIOS['deepfilter-mudo-controle'] = { ruido: 'deepfilter', controle: true }

function iniciar(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true, ...opts })
  p.stderr?.on('data', () => {})
  filhos.push(p)
  return p
}

async function ate(cond, ms, what) {
  const fim = Date.now() + ms
  for (;;) {
    try { const v = await cond(); if (v) return v } catch {}
    if (Date.now() > fim) throw new Error(`timed out: ${what}`)
    await esperar(500)
  }
}

// ---------- CDP ----------

async function openPage(porta) {
  const alvos = await (await fetch(`http://127.0.0.1:${porta}/json`)).json()
  const alvo = alvos.find(a => a.type === 'page' && a.url.startsWith(ORIGIN))
  if (!alvo) throw new Error('page has not opened yet')
  const ws = new WebSocket(alvo.webSocketDebuggerUrl)
  await new Promise((ok, erro) => { ws.onopen = ok; ws.onerror = erro })
  let n = 0
  const pendentes = new Map()
  ws.onmessage = e => {
    const m = JSON.parse(e.data)
    pendentes.get(m.id)?.(m)
    pendentes.delete(m.id)
  }
  return async expr => {
    const id = ++n
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate',
      params: { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true } }))
    const m = await new Promise(r => pendentes.set(id, r))
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || 'page error')
    return m.result?.result?.value
  }
}

// --voz=sintetica replaces the fake mic beep with synthetic speech: harmonic
// 160 ms syllables with 60 ms between them, 150 ms between words and 700 ms
// between sentences. The beep has regular pauses longer than any ring hold and
// RNNoise chops it up; synthetic speech is identical on both sides.
const VOZ = opt('voz', 'bipe')

function wav(amostras, taxa) {
  const h = Buffer.alloc(44), dados = Buffer.alloc(amostras.length * 2)
  amostras.forEach((v, i) => dados.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2))
  h.write('RIFF', 0); h.writeUInt32LE(36 + dados.length, 4); h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(taxa, 24)
  h.writeUInt32LE(taxa * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(dados.length, 40)
  return Buffer.concat([h, dados])
}

function syntheticSpeech(file) {
  const taxa = 48000, ms = n => Math.round(n * taxa / 1000), saida = []
  const silence = n => { for (let i = 0; i < ms(n); i++) saida.push(0) }
  let fase = 0
  for (let phrase = 0; phrase < 6; phrase++) {
    for (let word = 0; word < 4; word++) {
      for (let syllable = 0; syllable < 3; syllable++) {
        const n = ms(160), f0 = 120 + 40 * Math.sin(phrase + word + syllable)
        for (let i = 0; i < n; i++) {
          fase += 2 * Math.PI * f0 / taxa
          let v = 0
          for (let h = 1; h <= 12; h++) v += Math.sin(h * fase) / h
          saida.push(0.25 * v * Math.sin(Math.PI * i / n))
        }
        silence(60)
      }
      silence(150)
    }
    silence(700)
  }
  writeFileSync(file, wav(saida, taxa))
  return file
}

function navegador(nome, porta) {
  const voz = VOZ === 'sintetica' ? [`--use-file-for-fake-audio-capture=${syntheticSpeech(join(tmp, 'fala.wav'))}`] : []
  return iniciar(BROWSER, [
    ...(WINDOW ? ['--ozone-platform=wayland'] : ['--headless=new']), '--disable-extensions', '--password-store=basic', `--user-data-dir=${join(tmp, nome)}`, `--remote-debugging-port=${porta}`,
    '--enable-precise-memory-info', '--no-first-run', '--no-default-browser-check', '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', ...voz,
    '--auto-accept-this-tab-capture', '--mute-audio', '--window-size=1600,900',
    `${ORIGIN}/?sala=${SALA}&nome=${nome}`])
}

// ---------- /proc ----------

function ler(caminho) { try { return readFileSync(caminho, 'utf8') } catch { return null } }

function stat(caminho) {
  const s = ler(caminho)
  if (!s) return null
  const fim = s.lastIndexOf(')')
  const comm = s.slice(s.indexOf('(') + 1, fim)
  const f = s.slice(fim + 2).split(' ')
  return { comm, ppid: +f[1], ticks: +f[11] + +f[12] }
}

function processTree() {
  const childrenOf = new Map()
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue
    const s = stat(`/proc/${d}/stat`)
    if (!s) continue
    if (!childrenOf.has(s.ppid)) childrenOf.set(s.ppid, [])
    childrenOf.get(s.ppid).push(+d)
  }
  return raiz => {
    const todos = [raiz]
    for (const pid of todos) todos.push(...(childrenOf.get(pid) || []))
    return todos
  }
}

function tipo(pid) {
  // Zygote rewrites child cmdline with spaces instead of NUL.
  const cmd = (ler(`/proc/${pid}/cmdline`) || '').split(/[\0 ]/)
  const t = cmd.find(a => a.startsWith('--type='))?.slice(7)
  if (!t) return 'browser'
  if (t === 'utility') return 'utility:' + (cmd.find(a => a.startsWith('--utility-sub-type='))?.slice(19).split('.')[0] || '?')
  if (t === 'renderer' && cmd.includes('--extension-process')) return 'renderer:extensao'
  return t
}

// Threads with trailing numbers (ThreadPoolForegroundWorker, WebRTC_W_1…) are summed together.
function sample(pids) {
  const r = { processos: {}, threads: {} }
  for (const pid of pids) {
    const t = tipo(pid)
    const proc = stat(`/proc/${pid}/stat`)
    if (!proc) continue
    r.processos[t] = (r.processos[t] || 0) + proc.ticks
    let tarefas
    try { tarefas = readdirSync(`/proc/${pid}/task`) } catch { continue }
    for (const tid of tarefas) {
      const s = stat(`/proc/${pid}/task/${tid}/stat`)
      if (!s) continue
      const chave = `${t} · ${s.comm.replace(/[\d_]+$/, '')}`
      r.threads[chave] = (r.threads[chave] || 0) + s.ticks
    }
  }
  return r
}

// Percentage of one core over the interval (100 = one full core).
function difference(a, b, segundos) {
  const pct = (x, y) => {
    const o = {}
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      const v = ((y[k] || 0) - (x[k] || 0)) / TICK / segundos * 100
      if (v > 0.05) o[k] = +v.toFixed(1)
    }
    return Object.fromEntries(Object.entries(o).sort((p, q) => q[1] - p[1]))
  }
  const processos = pct(a.processos, b.processos)
  return { total: +Object.values(processos).reduce((s, v) => s + v, 0).toFixed(1), processos,
           threads: Object.fromEntries(Object.entries(pct(a.threads, b.threads)).slice(0, 25)) }
}

// ---------- page scenario ----------

// Run only on A. Scroll pre-rendered code and move a chart independently.
async function canvasScreen({ video }) {
  const w = video.width.ideal, h = video.height.ideal, fps = Math.min(60, video.frameRate.ideal)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { alpha: false })
  const page = document.createElement('canvas')
  page.width = w
  page.height = h * 2
  const code = page.getContext('2d')
  code.fillStyle = '#101825'
  code.fillRect(0, 0, w, h * 2)
  code.font = '19px monospace'
  for (let i = 0; i * 27 < h * 2; i++) {
    code.fillStyle = ['#93c5fd', '#fca5a5', '#a7f3d0'][i % 3]
    code.fillText(i + '    const item' + i + ' = samples.map(row => row.value * ' + i * 17 + ')', 24 + i % 4 * 24, 24 + i * 27)
  }
  const stream = canvas.captureStream(fps)
  const [track] = stream.getVideoTracks()
  let frame = 0
  const timer = setInterval(() => {
    ctx.drawImage(page, 0, -(frame * 7 % h))
    ctx.fillStyle = '#ffffff33'
    ctx.fillRect(0, frame * 3 % h, w, 27)
    for (let i = 0; i < 32; i++) {
      ctx.fillStyle = i % 2 ? '#38bdf8' : '#14b8a6'
      ctx.fillRect(w * 0.55, i * h / 32, w * (0.23 + 0.18 * Math.sin(i + frame / 9)), h / 40)
    }
    frame++
    // Without a request on each draw, headless Chrome can skip alternate frames.
    track.requestFrame()
  }, 1000 / fps)
  const cleanup = () => clearInterval(timer)
  track.addEventListener('ended', cleanup, { once: true })
  const stop = track.stop.bind(track)
  track.stop = () => { cleanup(); stop() }
  return stream
}

function configureSender(canvas, kbps, degradation) {
  if (canvas) navigator.mediaDevices.getDisplayMedia = canvas
  if (!kbps && !degradation) return
  const apply = transporte.aplicarEnvio.bind(transporte)
  transporte.aplicarEnvio = limits => apply(source => {
    const settings = limits(source)
    if (source.tipo !== 'tela-video') return settings
    if (kbps) settings.maxBitrate = kbps * 1000
    if (degradation) settings.degradacao = degradation
    return settings
  })
}

const PREPARE = c => `(async () => {
  pararTelas?.()
  if (camStream) pararCam()
  ${c.tela ? `$('preset').value = ${JSON.stringify(c.tela)}; $('preset').onchange(); await adicionarTela()` : ''}
  ${c.camera ? 'await alternarCam()' : ''}
  await new Promise(r => setTimeout(r, 1000))
  const track = telas[0]?.getVideoTracks()[0]
  const v = track?.getSettings()
  const envios = track && [...pares.values()].map(p => {
    const params = p.pc.getSenders().find(s => s.track === track).getParameters()
    return { kbps: params.encodings[0].maxBitrate / 1000, degradacao: params.degradationPreference }
  })
  return { ruido: mic.modo, mudo: amMuted(), telas: telas.length, camera: !!camStream,
           tela: v && \`\${v.width}x\${v.height}@\${Math.round(v.frameRate)}\`, envios, log: eventos.slice(-4) }
})()`

// Run in the page. Keep the source identity separate from the RTP stream:
// a single screen has one encoder per connection in a mesh.
async function videoStats() {
  const streams = []
  await Promise.all([...pares].map(async ([id, p]) => {
    if (p.pc.connectionState !== 'connected') throw new Error('disconnected peer')
    const stats = await p.pc.getStats()
    // Chrome retains reports for stopped shares. Select negotiated tracks by
    // MID so a live but frozen track still contributes zero frames and freezes.
    const transceivers = p.pc.getTransceivers()
    for (const s of stats.values()) {
      if (s.kind !== 'video' || !['outbound-rtp', 'inbound-rtp'].includes(s.type)) continue
      const t = transceivers.find(t => t.mid === s.mid)
      const sending = s.type === 'outbound-rtp'
      if (!t?.currentDirection?.includes(sending ? 'send' : 'recv')) continue
      if (sending && !t.sender.track) continue
      const source = stats.get(s.mediaSourceId)
      const pair = stats.get(stats.get(s.transportId)?.selectedCandidatePairId)
      streams.push({ ...s, peer: nameOf(id), connection: id, codec: stats.get(s.codecId)?.mimeType,
        source, rttMs: pair?.currentRoundTripTime * 1000 })
    }
  }))
  return streams
}

const round = n => Number.isFinite(n) ? +n.toFixed(3) : null
const sum = values => values.reduce((s, v) => s + v, 0)
const ratio = (a, b, scale = 1) => Number.isFinite(a) && b > 0 ? round(a * scale / b) : null
const counters = ['framesEncoded', 'framesSent', 'totalEncodeTime', 'qpSum', 'bytesSent',
  'keyFramesEncoded', 'qualityLimitationResolutionChanges',
  'retransmittedBytesSent', 'totalPacketSendDelay', 'packetsSent', 'framesDecoded', 'framesReceived',
  'totalDecodeTime', 'bytesReceived', 'framesDropped', 'freezeCount', 'totalFreezesDuration',
  'jitterBufferDelay', 'jitterBufferEmittedCount']

function delta(a, b) {
  return b >= a && Number.isFinite(a) && Number.isFinite(b) ? b - a : null
}

function streamDeltas(before, after, sender) {
  const streams = []
  for (const s of after) {
    if (s.type !== (sender ? 'outbound-rtp' : 'inbound-rtp')) continue
    const prev = before.find(p => p.connection === s.connection && p.id === s.id && p.ssrc === s.ssrc)
    if (!prev || s.timestamp <= prev.timestamp) throw new Error('unstable RTP stream: ' + s.id)
    const d = Object.fromEntries(counters.map(k => [k, delta(prev[k], s[k])]))
    const seconds = (s.timestamp - prev.timestamp) / 1000
    const durations = Object.entries(s.qualityLimitationDurations ?? {}).map(([k, v]) =>
      [k, delta(prev.qualityLimitationDurations?.[k], v)])
    const source = s.source
    const fpsCapturado = source && source.trackIdentifier === prev.source?.trackIdentifier
      ? ratio(delta(prev.source.frames, source.frames), source.timestamp - prev.source.timestamp, 1000) : null
    streams.push({ peer: s.peer, id: s.id, ssrc: s.ssrc, seconds, codec: s.codec,
      res: s.frameWidth ? s.frameWidth + 'x' + s.frameHeight : null, d,
      ...(sender ? { scalabilityMode: s.scalabilityMode, encoderImplementation: s.encoderImplementation, powerEfficientEncoder: s.powerEfficientEncoder ?? null,
        source: source?.trackIdentifier, fpsCapturado, fpsEnviado: ratio(d.framesSent, seconds),
        kbpsEnviado: ratio(d.bytesSent, seconds, 8 / 1000), qualityLimitationReason: s.qualityLimitationReason,
        qualityLimitationDurations: Object.fromEntries(durations) }
        : { decoderImplementation: s.decoderImplementation, powerEfficientDecoder: s.powerEfficientDecoder ?? null,
          fpsRecebido: ratio(d.framesDecoded, seconds), kbpsRecebido: ratio(d.bytesReceived, seconds, 8 / 1000),
          jitterMs: round(s.jitter * 1000), rttMs: round(s.rttMs) }) })
  }
  return streams
}

// Weight averages by the corresponding frame, byte, packet or sample count.
function summarize(streams, sender) {
  const total = (key, rows = streams) => rows.length && rows.every(s => Number.isFinite(s[key]))
    ? sum(rows.map(s => s[key])) : null
  const count = key => total(key, streams.map(s => s.d))
  const distinct = key => {
    const values = [...new Set(streams.map(s => s[key] ?? null))]
    return values.length > 1 ? values : values[0] ?? null
  }
  const common = { codec: distinct('codec'), res: distinct('res') }
  if (!sender) return { ...common, recebidos: count('framesDecoded') ?? 0,
    decoderImplementation: distinct('decoderImplementation'), decodificador: distinct('decoderImplementation'),
    powerEfficientDecoder: distinct('powerEfficientDecoder'), fpsRecebido: round(total('fpsRecebido') ?? 0),
    decodeMsPorQuadro: ratio(count('totalDecodeTime'), count('framesDecoded'), 1000),
    kbpsRecebido: round(total('kbpsRecebido')), framesDroppedDelta: count('framesDropped'),
    freezeCountDelta: count('freezeCount'), totalFreezesDurationDelta: round(count('totalFreezesDuration')),
    jitterMs: ratio(total('jitterMs'), streams.length), rttMs: ratio(total('rttMs'), streams.length),
    jitterBufferMs: ratio(count('jitterBufferDelay'), count('jitterBufferEmittedCount'), 1000) }

  const sources = [...new Map(streams.map(s => [s.source, s])).values()]
  const durations = streams.map(s => s.qualityLimitationDurations)
  return { ...common, enviados: count('framesEncoded') ?? 0, envio: common.res,
    encoderImplementation: distinct('encoderImplementation'), codificador: distinct('encoderImplementation'),
    powerEfficientEncoder: distinct('powerEfficientEncoder'), fpsCapturado: round(total('fpsCapturado', sources)),
    fpsEnviado: round(total('fpsEnviado') ?? 0), kbpsEnviado: round(total('kbpsEnviado')),
    encodeMsPorQuadro: ratio(count('totalEncodeTime'), count('framesEncoded'), 1000),
    keyFramesEncoded: count('keyFramesEncoded'),
    qualityLimitationResolutionChanges: count('qualityLimitationResolutionChanges'),
    scalabilityMode: distinct('scalabilityMode'),
    qpMedio: ratio(count('qpSum'), count('framesEncoded')),
    retransPct: ratio(count('retransmittedBytesSent'), count('bytesSent'), 100),
    filaEnvioMsPorPacote: ratio(count('totalPacketSendDelay'), count('packetsSent'), 1000),
    limite: distinct('qualityLimitationReason'), qualityLimitationReason: distinct('qualityLimitationReason'),
    qualityLimitationDurations: Object.fromEntries(Object.keys(durations[0] ?? {}).map(k => [k, round(total(k, durations))])) }
}

function viewerSummary(viewers) {
  const media = {}, pior = {}
  for (const key of Object.keys(viewers[0])) {
    const values = viewers.map(v => v[key])
    if (!values.every(Number.isFinite)) continue
    media[key] = round(sum(values) / values.length)
    pior[key] = ['fpsRecebido', 'kbpsRecebido', 'recebidos'].includes(key) ? Math.min(...values) : Math.max(...values)
  }
  return { media, pior }
}

async function memory(nav, pids) {
  const processos = {}
  for (const pid of pids) {
    const kb = ler(`/proc/${pid}/status`)?.match(/^VmRSS:\s+(\d+)/m)?.[1]
    if (!kb) continue
    const key = tipo(pid)
    processos[key] = (processos[key] ?? 0) + Number(kb) / 1024
  }
  const heap = await nav.page('performance.memory?.usedJSHeapSize')
  return { rssMB: round(sum(Object.values(processos))), processos, heapMB: round(heap / 1024 ** 2) }
}

function memorySummary(samples) {
  const peak = values => values.some(Number.isFinite) ? Math.max(...values.filter(Number.isFinite)) : null
  const keys = new Set(samples.flatMap(s => Object.keys(s.processos)))
  return { amostras: samples, inicio: samples[0], fim: samples.at(-1), pico: {
    rssMB: peak(samples.map(s => s.rssMB)), heapMB: peak(samples.map(s => s.heapMB)),
    processos: Object.fromEntries([...keys].map(k => [k, peak(samples.map(s => s.processos[k]))])) } }
}

// Tile class changes per second (speaking ring turns on or off).
const RESET_SWAPS = `(() => {
  window.__trocas = 0
  if (!window.__observador) {
    window.__observador = new MutationObserver(ms => {
      for (const m of ms) if (m.target.classList?.contains('tile')) window.__trocas++
    })
    __observador.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] })
  }
  return true
})()`

async function main() {
  log('wrangler dev at', ORIGIN)
  iniciar(WRANGLER, ['dev', '-c', join(REPO, 'desktop', 'teste', 'e2e', 'wrangler.toml'),
    '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', join(tmp, 'wrangler')],
    { env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
  await ate(async () => (await fetch(ORIGIN + '/')).ok, 60000, 'wrangler dev')

  const browsers = Array.from('ABCD'.slice(0, COUNT), (name, i) => ({
    name, port: 9301 + i, pid: navegador(name, 9301 + i).pid, samples: [],
  }))
  const all = fn => Promise.all(browsers.map(fn))
  const evaluate = expr => all(b => b.page(expr))
  await all(async b => {
    b.page = await ate(() => openPage(b.port), 60000, 'page ' + b.name)
    await ate(() => b.page(`document.querySelector('#codec')?.onchange != null`), 60000, 'codec selector')
    await b.page(`$('codec').value = "${CODEC}"; $('codec').onchange()`)
  })
  const connected = `pares.size === ${COUNT - 1} && [...pares.values()].every(p => p.pc.connectionState === "connected")`
  await ate(async () => (await evaluate(connected)).every(Boolean), 60000, 'full mesh')
  log('paired in room', SALA)

  await browsers[0].page(`(${configureSender})(${SOURCE === 'canvas60' ? canvasScreen : 'null'},
    ${bandaKbps}, ${JSON.stringify(DEGRADATION)})`)
  const resultado = { sha: process.env.SHA || null, navegador: BROWSER, janela: WINDOW, voz: VOZ, segundos: SECONDS,
                      participantes: COUNT, codec: CODEC, aquecer: WARMUP, nucleos: (ler('/proc/cpuinfo').match(/^processor/gm) || []).length,
                      fonteTela: SOURCE, bandaKbps, degradacao: DEGRADATION, cenarios: [] }
  const stats = () => evaluate(`(${videoStats})()`)
  const measureMemory = () => {
    const tree = processTree()
    return all(async b => b.samples.push(await memory(b, tree(b.pid))))
  }
  const pressure = () => ler('/proc/pressure/cpu')?.split('\n')[0]
  for (const nome of NAMES) {
    const c = SCENARIOS[nome]
    if (!c) throw new Error(`unknown scenario: ${nome}`)
    const audio = await evaluate(`(async () => {
      if (mic.modo !== ${JSON.stringify(c.ruido)}) await trocarFiltroMic(${JSON.stringify(c.ruido)})
      setMuted(${!!c.mudo})
      ${c.controle ? 'micStream.getAudioTracks()[0].enabled = false' : ''}
      return { filtro: mic.modo, mudo: amMuted() }
    })()`)
    if (audio.some(a => a.filtro !== c.ruido || a.mudo !== !!(c.mudo || c.controle)))
      throw new Error('microphone scenario did not take effect')
    if (c.js) await evaluate(c.js)
    await evaluate(`window.__originalMeasure ??= window.medirQuadrosTela
      window.medirQuadrosTela = ${c.semQuadros ? 'async () => {}' : 'window.__originalMeasure'}`)
    const estado = await browsers[0].page(PREPARE(c))
    log(nome, JSON.stringify(estado))
    if (estado.envios?.some(e => (bandaKbps && e.kbps !== bandaKbps) || (DEGRADATION && e.degradacao !== DEGRADATION)))
      throw new Error('screen sender settings did not take effect')
    await esperar(WARMUP * 1000)
    await evaluate(RESET_SWAPS)
    const inicio = new Date()
    const pressaoCpuInicio = pressure()
    const startTree = processTree()
    const v0 = await stats()
    for (const b of browsers) {
      b.samples = []
      b.start = sample(startTree(b.pid))
      b.t0 = performance.now()
    }
    const t0 = performance.now()
    await measureMemory()
    for (let second = 2; second < SECONDS; second += 2) {
      await esperar(t0 + second * 1000 - performance.now())
      await measureMemory()
    }
    await esperar(t0 + SECONDS * 1000 - performance.now())
    const dt = (performance.now() - t0) / 1000
    const r = { nome, cenario: c, estado, inicio: inicio.toISOString(), segundos: +dt.toFixed(1),
      video: {}, trocasAnelPorSegundo: {}, carga: ler('/proc/loadavg').trim(),
      pressaoCpuInicio, pressaoCpu: pressure() }
    const v1 = await stats()
    const endTree = processTree()
    for (const b of browsers) {
      const end = sample(endTree(b.pid))
      r[b.name] = difference(b.start, end, (performance.now() - b.t0) / 1000)
    }
    await measureMemory()
    const swaps = await evaluate('__trocas')
    if (!(await evaluate(connected)).every(Boolean)) throw new Error('mesh lost')
    for (const [i, b] of browsers.entries()) {
      const streams = streamDeltas(v0[i], v1[i], i === 0)
      const expected = (Number(!!c.tela) + Number(!!c.camera)) * (i ? 1 : COUNT - 1)
      if (streams.length !== expected) throw new Error(b.name + ': expected ' + expected + ' streams, got ' + streams.length)
      r.video[b.name] = { ...summarize(streams, i === 0),
        porPar: Object.fromEntries(Object.entries(Object.groupBy(streams, s => s.peer))
          .map(([peer, rows]) => [peer, summarize(rows, i === 0)])),
        fluxos: streams.map(s => ({ ...s, ...summarize([s], i === 0) })) }
      r[b.name].memoria = memorySummary(b.samples)
      r.trocasAnelPorSegundo[b.name] = +(swaps[i] / dt).toFixed(1)
    }
    r.viewers = viewerSummary(browsers.slice(1).map(({ name }) => ({
      ...r.video[name], cpu: r[name].total, rssMB: r[name].memoria.fim.rssMB, heapMB: r[name].memoria.fim.heapMB,
    })))
    log(nome, 'A', r.A.total, '% B', r.B.total, '% fps', r.video.A.fpsCapturado, r.video.A.fpsEnviado, r.video.B.fpsRecebido)
    resultado.cenarios.push(r)
  }
  return resultado
}

let saida
try {
  saida = await main()
} catch (e) {
  console.error('FAILED', e.stack || e)
  process.exitCode = 1
} finally {
  for (const p of filhos.reverse()) { try { process.kill(-p.pid, 'SIGTERM') } catch {} }
  await esperar(1500)
  for (const p of filhos) { try { process.kill(-p.pid, 'SIGKILL') } catch {} }
  rmSync(tmp, { recursive: true, force: true })
}
if (saida) {
  const json = JSON.stringify(saida, null, 2)
  if (SAIDA) writeFileSync(SAIDA, json)
  console.log(json)
}
