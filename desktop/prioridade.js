// Keep Disgalm's Electron processes at ABOVE_NORMAL priority on Windows so
// real-time WebRTC, WebSocket heartbeats, and audio/video capture stay
// responsive when unrelated Normal-priority workloads saturate the CPU.
//
// Chromium raises only the GPU process on its own; Browser, Renderer,
// NetworkService, AudioService, VideoCaptureService, and the captura.js
// utility process stay at Normal. Windows children also do not inherit
// ABOVE_NORMAL from their parent, and Electron emits no event when Chromium
// lazily spawns or respawns internal utility services. A short periodic sweep
// of app.getAppMetrics() raises new and respawned processes without
// downgrading anything already running at HIGH or REALTIME.
const os = require('node:os')

const ALVO = os.constants.priority.PRIORITY_ABOVE_NORMAL
const INTERVALO_MS = 2000

function codigoErro(e) {
  return e?.info?.code || e?.code || e?.message || 'erro'
}

function elevarPrioridade(pids, {
  getPriority = os.getPriority,
  setPriority = os.setPriority,
  aoFalhar = () => {},
} = {}) {
  const vistos = new Set()
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0 || vistos.has(pid)) continue
    vistos.add(pid)
    try {
      if (getPriority(pid) > ALVO) setPriority(pid, ALVO)
    } catch (e) {
      aoFalhar(pid, e)
    }
  }
}

function manterPrioridade(app, {
  platform = process.platform,
  pidPrincipal = process.pid,
  intervalo = INTERVALO_MS,
  getPriority = os.getPriority,
  setPriority = os.setPriority,
  agendar = setInterval,
  log = console.error,
} = {}) {
  if (platform !== 'win32') return null
  const avisados = new Map()
  const aoFalhar = (pid, e) => {
    const codigo = codigoErro(e)
    if (codigo === 'ESRCH') return
    if (avisados.get(pid) === codigo) return
    avisados.set(pid, codigo)
    log('process priority:', pid, e?.message || String(e))
  }
  const varrer = () => {
    const pids = [pidPrincipal]
    try {
      for (const proc of app.getAppMetrics()) pids.push(proc.pid)
    } catch {}
    const ativos = new Set(pids)
    for (const pid of avisados.keys()) if (!ativos.has(pid)) avisados.delete(pid)
    elevarPrioridade(pids, { getPriority, setPriority, aoFalhar })
  }
  varrer()
  const relogio = agendar(varrer, intervalo)
  relogio?.unref?.()
  return relogio
}

module.exports = { ALVO, INTERVALO_MS, elevarPrioridade, manterPrioridade }
