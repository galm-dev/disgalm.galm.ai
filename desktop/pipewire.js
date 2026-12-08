// Linux: system audio without Disgalm or Discord, using PipeWire.
//
// An output monitor (loopback.sh) carries everything, including other people's
// voices played by Disgalm, so viewers hear themselves. Instead, the app
// creates its own virtual output (null sink) and connects a COPY of each playing
// audio stream except Disgalm and Discord (by process tree). Audio still goes
// to speakers normally. A remapped monitor of that output appears in Chromium
// as an audio input and supplies the track. Streams are checked every second.
const { execFile, execFileSync } = require('node:child_process')
const { readdirSync, readFileSync } = require('node:fs')
const { promisify } = require('node:util')

const run = promisify(execFile)
const SAIDA = 'disgalm_captura'
const ROTULO = 'Disgalm_SemDiscord'

async function pactl(...args) {
  return (await run('pactl', args)).stdout.trim()
}

// { pid: { ppid, nome } } from /proc.
function processos() {
  const todos = new Map()
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8')
      const fim = stat.lastIndexOf(')')
      const nome = stat.slice(stat.indexOf('(') + 1, fim)
      const ppid = Number(stat.slice(fim + 2).split(' ')[1])
      todos.set(Number(d), { ppid, nome })
    } catch {}
  }
  return todos
}

// PIDs of trees to exclude: the app itself and every process named Discord
// (Discord, DiscordPTB, DiscordCanary), including descendants.
function excluidos(pidApp, padrao) {
  const procs = processos()
  const raizes = new Set([pidApp])
  for (const [pid, p] of procs) if (padrao.test(p.nome)) raizes.add(pid)
  const fora = new Set()
  for (const [pid] of procs) {
    for (let atual = pid, passos = 0; atual > 1 && passos < 64; passos++) {
      if (raizes.has(atual)) { fora.add(pid); break }
      atual = procs.get(atual)?.ppid ?? 0
    }
  }
  return fora
}

// Desired links: [stream output port, virtual output input port]. Mono goes
// to both channels.
function planejar(dump, fora, padrao) {
  const props = o => o.info?.props || {}
  const nos = dump.filter(o => o.type === 'PipeWire:Interface:Node')
  const alvo = nos.find(o => props(o)['node.name'] === SAIDA)
  if (!alvo) return null
  const portas = dump.filter(o => o.type === 'PipeWire:Interface:Port')
  const entradas = {}
  for (const p of portas)
    if (props(p)['node.id'] === alvo.id && props(p)['port.direction'] === 'in') entradas[props(p)['audio.channel']] = p.id
  // Not every node has a PID (pw-play, qemu): use its owning client's PID,
  // populated by the server itself (pipewire.sec.pid).
  const pidDoCliente = new Map(dump.filter(o => o.type === 'PipeWire:Interface:Client').map(c =>
    [c.id, Number(props(c)['application.process.id'] || props(c)['pipewire.sec.pid'])]))
  const querido = []
  for (const n of nos) {
    const pr = props(n)
    if (pr['media.class'] !== 'Stream/Output/Audio') continue
    const pid = Number(pr['application.process.id']) || pidDoCliente.get(Number(pr['client.id']))
    if (fora.has(pid) || padrao.test(pr['application.process.binary'] || '') || padrao.test(pr['application.name'] || ''))
      continue
    for (const p of portas) {
      if (props(p)['node.id'] !== n.id || props(p)['port.direction'] !== 'out') continue
      const canal = props(p)['audio.channel']
      const destinos = canal === 'MONO' ? ['FL', 'FR'] : [canal]
      for (const c of destinos) if (entradas[c]) querido.push([p.id, entradas[c]])
    }
  }
  const atuais = dump.filter(o => o.type === 'PipeWire:Interface:Link' &&
    Object.values(entradas).includes(o.info?.['input-port-id']))
    .map(o => [o.info['output-port-id'], o.info['input-port-id']])
  return { querido, atuais }
}

// Capture modules left by a crashed run. Only those named for this app:
// Sunshine, for example, also uses null sinks.
async function limparSobras() {
  for (const l of (await pactl('list', 'short', 'modules')).split('\n')) {
    const [id, , args = ''] = l.split('\t')
    if (args.includes(`sink_name=${SAIDA}`) || args.includes(`source_name=${SAIDA}_fonte`))
      await pactl('unload-module', id).catch(() => {})
  }
}

async function abrir({ pidApp, padrao = /^discord/i, aoAviso = () => {} }) {
  await limparSobras()
  const antes = await pactl('get-default-sink')
  const modulos = []
  modulos.push(await pactl('load-module', 'module-null-sink', `sink_name=${SAIDA}`,
    `sink_properties=device.description=Disgalm_captura node.passive=true`))
  modulos.push(await pactl('load-module', 'module-remap-source', `master=${SAIDA}.monitor`,
    `source_name=${SAIDA}_fonte`, `source_properties=device.description=${ROTULO}`))
  // The virtual output must not become default: system sound would leave the speakers.
  if ((await pactl('get-default-sink')) !== antes) await pactl('set-default-sink', antes)

  let parado = false
  const ligadas = new Set()
  async function sincronizar() {
    const dump = JSON.parse((await run('pw-dump', [], { maxBuffer: 64 << 20 })).stdout)
    const plano = planejar(dump, excluidos(pidApp, padrao), padrao)
    if (!plano) return
    const chave = ([a, b]) => `${a}:${b}`
    const querido = new Set(plano.querido.map(chave))
    for (const l of plano.atuais) if (!querido.has(chave(l))) await run('pw-link', ['-d', String(l[0]), String(l[1])]).catch(() => {})
    const atuais = new Set(plano.atuais.map(chave))
    for (const l of plano.querido) if (!atuais.has(chave(l))) await run('pw-link', [String(l[0]), String(l[1])]).catch(() => {})
    const agora = [...querido].sort().join(',')
    if (agora !== [...ligadas].sort().join(',')) {
      ligadas.clear(); for (const k of querido) ligadas.add(k)
      aoAviso(`${plano.querido.length} canais ligados à captura`)
    }
  }
  const laco = async () => {
    while (!parado) {
      await sincronizar().catch(e => aoAviso(`PipeWire: ${e.message}`))
      await new Promise(r => setTimeout(r, 1000))
    }
  }
  laco()

  return {
    rotulo: ROTULO,
    async fechar() {
      parado = true
      for (const m of modulos.splice(0).reverse()) await pactl('unload-module', m).catch(() => {})
    },
    // App exit cannot wait for a promise.
    fecharJa() {
      parado = true
      for (const m of modulos.splice(0).reverse()) {
        try { execFileSync('pactl', ['unload-module', m]) } catch {}
      }
    },
  }
}

// Available when PipeWire tools exist.
async function disponivel() {
  try {
    await run('pw-dump', ['--version'])
    await run('pactl', ['info'])
    return true
  } catch { return false }
}

module.exports = { abrir, disponivel, planejar, SAIDA }
