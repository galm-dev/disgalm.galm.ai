// Measure CPU of a synthetic call in a local room by process and thread,
// varying one thing at a time. Linux only (reads /proc).
//
//   wrangler dev (production Sala, login replaced by fixed member: sala.js)
//   + two headless browsers with fake media (mic, camera and screen), each
//     with its own profile and no sound (--mute-audio)
//
//   node desktop/teste/e2e/cpu.mjs [--segundos=60] [--aquecer=15]
//        [--cenarios=base,sem-filtro,...] [--navegador=/usr/bin/google-chrome-stable]
//        [--saida=arquivo.json]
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
// `a` runs on sender A; B only watches.
const SCENARIOS = {
  'base':            { ruido: 'rnnoise' },
  'sem-filtro':      { ruido: 'desligado' },
  'filtro-navegador':{ ruido: 'navegador' },
  'deepfilter':      { ruido: 'deepfilter' },
  'tela-equil':      { ruido: 'rnnoise', tela: 'equil' },
  'tela-codigo':     { ruido: 'rnnoise', tela: 'codigo' },
  'tela-fluido':     { ruido: 'rnnoise', tela: 'fluido' },
  'tela-jogo':       { ruido: 'rnnoise', tela: 'jogo' },
  'camera':          { ruido: 'rnnoise', camera: true },
  // Experiments: `js` runs on both pages and is not undone, so run them last.
  'sem-stats':       { ruido: 'rnnoise', js: 'for (const p of pares.values()) clearInterval(p.timer)' },
  'sem-raf':         { ruido: 'rnnoise', js: 'window.requestAnimationFrame = () => 0' },
  'sem-transicao':   { ruido: 'rnnoise', js: "document.head.insertAdjacentHTML('beforeend', '<style>*{transition:none!important}</style>')" },
  // Silence on both sides: neither speaking ring lights up.
  'mudo':            { ruido: 'rnnoise', js: 'micStream.getAudioTracks().forEach(t => t.enabled = false)' },
}
const NAMES = opt('cenarios', Object.keys(SCENARIOS).join(',')).split(',')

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
    '--no-first-run', '--no-default-browser-check', '--use-fake-ui-for-media-stream',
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

function descendentes(raiz) {
  const childrenOf = new Map()
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue
    const s = stat(`/proc/${d}/stat`)
    if (!s) continue
    if (!childrenOf.has(s.ppid)) childrenOf.set(s.ppid, [])
    childrenOf.get(s.ppid).push(+d)
  }
  const todos = [], fila = [raiz]
  while (fila.length) { const p = fila.shift(); todos.push(p); fila.push(...(childrenOf.get(p) || [])) }
  return todos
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
function sample(raiz) {
  const r = { processos: {}, threads: {} }
  for (const pid of descendentes(raiz)) {
    const t = tipo(pid)
    let tarefas
    try { tarefas = readdirSync(`/proc/${pid}/task`) } catch { continue }
    for (const tid of tarefas) {
      const s = stat(`/proc/${pid}/task/${tid}/stat`)
      if (!s) continue
      const chave = `${t} · ${s.comm.replace(/[\d_]+$/, '')}`
      r.threads[chave] = (r.threads[chave] || 0) + s.ticks
      r.processos[t] = (r.processos[t] || 0) + s.ticks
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

const PREPARE = c => `(async () => {
  pararTelas?.()
  if (camStream) pararCam()
  if (disgalmRuido.modo() !== ${JSON.stringify(c.ruido)}) await trocarFiltroMic(${JSON.stringify(c.ruido)})
  ${c.tela ? `$('preset').value = ${JSON.stringify(c.tela)}; $('preset').onchange(); await adicionarTela()` : ''}
  ${c.camera ? 'await alternarCam()' : ''}
  await new Promise(r => setTimeout(r, 1000))
  const v = telas[0]?.getVideoTracks()[0]?.getSettings()
  return { ruido: disgalmRuido.modo(), telas: telas.length, camera: !!camStream,
           tela: v && \`\${v.width}x\${v.height}@\${Math.round(v.frameRate)}\`, log: eventos.slice(-4) }
})()`

// Video sent and received by the page, to check that media flowed.
const VIDEO = `(async () => {
  const o = {}
  for (const [id, p] of pares) for (const s of (await p.pc.getStats()).values()) {
    if (s.kind !== 'video') continue
    if (s.type === 'outbound-rtp') { o.enviados = (o.enviados || 0) + (s.framesEncoded || 0); o.codificador = s.encoderImplementation; o.codec = s.codecId; o.limite = s.qualityLimitationReason; o.envio = s.frameWidth + 'x' + s.frameHeight }
    if (s.type === 'inbound-rtp') { o.recebidos = (o.recebidos || 0) + (s.framesDecoded || 0); o.decodificador = s.decoderImplementation }
  }
  return o
})()`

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

  const navA = navegador('A', 9301), navB = navegador('B', 9302)
  const a = await ate(() => openPage(9301), 60000, 'page A')
  const b = await ate(() => openPage(9302), 60000, 'page B')
  const conectado = 'typeof pares !== "undefined" && [...pares.values()].some(p => p.pc.connectionState === "connected")'
  try {
    await ate(() => a(conectado), 60000, 'A conectado')
    await ate(() => b(conectado), 60000, 'B conectado')
  } catch (e) {
    log('A:', JSON.stringify(await a('eventos.slice(-15)').catch(x => String(x))))
    log('B:', JSON.stringify(await b('eventos.slice(-15)').catch(x => String(x))))
    throw e
  }
  log('paired in room', SALA)

  const resultado = { sha: process.env.SHA || null, navegador: BROWSER, janela: WINDOW, voz: VOZ, segundos: SECONDS,
                      aquecer: WARMUP, nucleos: (ler('/proc/cpuinfo').match(/^processor/gm) || []).length,
                      cenarios: [] }
  for (const nome of NAMES) {
    const c = SCENARIOS[nome]
    if (!c) throw new Error(`unknown scenario: ${nome}`)
    if (c.js) { await a(c.js); await b(c.js) }
    const estado = await a(PREPARE(c))
    log(nome, JSON.stringify(estado))
    await esperar(WARMUP * 1000)
    const inicio = new Date()
    await a(RESET_SWAPS); await b(RESET_SWAPS)
    const v0A = await a(VIDEO), v0B = await b(VIDEO)
    const a0 = sample(navA.pid), b0 = sample(navB.pid), t0 = performance.now()
    await esperar(SECONDS * 1000)
    const a1 = sample(navA.pid), b1 = sample(navB.pid), dt = (performance.now() - t0) / 1000
    const v1A = await a(VIDEO), v1B = await b(VIDEO)
    const trocas = { A: +((await a('__trocas')) / dt).toFixed(1), B: +((await b('__trocas')) / dt).toFixed(1) }
    const pressure = ler('/proc/pressure/cpu')?.split('\n')[0]
    const r = { nome, cenario: c, estado, inicio: inicio.toISOString(), segundos: +dt.toFixed(1),
      A: difference(a0, a1, dt), B: difference(b0, b1, dt),
      video: { A: { ...v1A, fpsEnviado: +(((v1A.enviados || 0) - (v0A.enviados || 0)) / dt).toFixed(1) },
               B: { ...v1B, fpsRecebido: +(((v1B.recebidos || 0) - (v0B.recebidos || 0)) / dt).toFixed(1) } },
      trocasAnelPorSegundo: trocas, carga: ler('/proc/loadavg').trim(), pressaoCpu: pressure }
    log(nome, 'A', r.A.total, '% B', r.B.total, '% changes', JSON.stringify(trocas), JSON.stringify(r.video))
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
