// Utility process dedicated to capture. In the main process, which also handles
// the window, IPC and UI files, 10 ms packets reached JS with gaps of up to
// ~100 ms and the worklet queue ran dry. This event loop has no other work.
//
// WASAPI excludes only ONE tree per capture: excluding Discord allowed audio
// played by Disgalm itself (the viewer's voice) into the share, causing echo.
// Instead, capture one INCLUDE per program with an audio session on the default
// output, except Disgalm and Discord, and mix them here on a 10 ms clock.
// Rebuild the list every second.
//
// Messages from main:
//   { abrir: id, excluir: [...], pidApp } + MessagePort do PCM
//   { fechar: id }
// To main: { id, tipo: 'alvo' | 'inicio' | 'erro', valor }
const nativo = require('./native/build/Release/loopback.node')
const { planejarInclusoes, objetosParaExcluir } = require('./alvo.js')
const { Reamostrador } = require('./reamostrar.js')

const TAXA = 48000
const CANAIS = 2
const MAX_FILA = TAXA / 5          // 200 ms per source; discard oldest beyond that
const MAX_FONTES = 16

const capturas = new Map()
const avisar = (id, tipo, valor) => process.parentPort.postMessage({ id, tipo, valor })

// Queue of interleaved frames from one source.
class Fila {
  constructor() { this.pedacos = []; this.n = 0 }
  empurrar(f32) {
    this.pedacos.push({ dados: f32, ini: 0 })
    this.n += f32.length / CANAIS
    while (this.n > MAX_FILA) this.tirar(this.n - MAX_FILA, null, 0)
  }
  // Add up to `quadros` frames to `saida` from `pos` (discard if saida is null).
  tirar(quadros, saida, pos) {
    let falta = quadros
    while (falta > 0 && this.pedacos.length) {
      const p = this.pedacos[0]
      const disp = (p.dados.length - p.ini) / CANAIS
      const usar = Math.min(disp, falta)
      if (saida) for (let i = 0; i < usar * CANAIS; i++) saida[(pos + quadros - falta) * CANAIS + i] += p.dados[p.ini + i]
      p.ini += usar * CANAIS
      falta -= usar
      this.n -= usar
      if (p.ini >= p.dados.length) this.pedacos.shift()
    }
  }
}

function abrir(id, excluir, pidApp, porta) {
  const c = { porta, fontes: new Map(), relogios: [], fechada: false, resumo: '' }
  capturas.set(id, c)

  const abrirFonte = pid => {
    const fila = new Fila()
    const f = { fila, nativa: null }
    f.nativa = new nativo.Captura(pid, true, (tipo, valor) => {
      if (tipo === 'dados') fila.empurrar(valor)
      else if (tipo === 'erro') {
        // Process exited or device changed: the next check reopens if needed.
        f.nativa?.parar()
        c.fontes.delete(pid)
      }
    })
    c.fontes.set(pid, f)
  }

  const conferir = () => {
    if (c.fechada) return
    const procs = nativo.listarProcessos()
    const nomes = new Map(procs.map(p => [p.pid, p.nome]))
    const querido = planejarInclusoes(procs, nativo.sessoesDeAudio(), { pidApp, nomes: excluir }).slice(0, MAX_FONTES)
    for (const [pid, f] of c.fontes) if (!querido.includes(pid)) { f.nativa.parar(); c.fontes.delete(pid) }
    for (const pid of querido) if (!c.fontes.has(pid)) abrirFonte(pid)
    const resumo = querido.map(pid => nomes.get(pid) || pid).join(', ')
    if (resumo !== c.resumo) {
      c.resumo = resumo
      avisar(id, 'alvo', { nome: excluir.concat('o próprio Disgalm').join(', '), pid: pidApp,
        incluidos: resumo || 'nenhum programa tocando' })
    }
  }

  // Mixing clock: deliver according to wall time in ~10 ms blocks. Start 40 ms
  // behind so each source has slack for packet delivery jitter; a source with
  // no data becomes silence.
  const FOLGA_MS = 40
  let t0 = performance.now() + FOLGA_MS
  let entregues = 0
  const misturar = () => {
    if (c.fechada) return
    const devidos = Math.round((performance.now() - t0) * TAXA / 1000) - entregues
    if (devidos <= 0) return
    // After a long event-loop stall, restart instead of dumping seconds of audio.
    const quadros = Math.min(devidos, TAXA / 10)
    if (devidos > TAXA / 10) { t0 = performance.now() + FOLGA_MS; entregues = 0; return }
    entregues += quadros
    const saida = new Float32Array(quadros * CANAIS)
    for (const f of c.fontes.values()) f.fila.tirar(quadros, saida, 0)
    porta.postMessage(saida)
  }

  porta.start()
  conferir()
  avisar(id, 'inicio', 'mistura de programas')
  c.relogios.push(setInterval(conferir, 1000), setInterval(misturar, 10))
}

// macOS: one tap accepts the exclusion list (Disgalm itself and Discord).
// A process that starts playing later gets a new audio object: rebuild the list
// every second and replace it while capture is running.
function abrirMac(id, pidApp, porta) {
  const conferir = () => objetosParaExcluir(nativo.listarProcessos(), nativo.processosDeAudio(), { pidApp })
  const reamostra = new Reamostrador(TAXA)
  let excluidos = conferir()
  const nativa = new nativo.CapturaMac(excluidos, (tipo, valor, taxa) => {
    if (tipo === 'dados') porta.postMessage(reamostra.processar(valor, taxa))
    else avisar(id, tipo, valor)
  })
  const c = { porta, fontes: new Map(), relogios: [], fechada: false, nativa }
  capturas.set(id, c)
  avisar(id, 'alvo', { nome: 'o Discord e o próprio Disgalm', pid: pidApp, incluidos: 'todo o resto do sistema' })
  c.relogios.push(setInterval(() => {
    const novos = conferir()
    if (novos.join() === excluidos.join()) return
    excluidos = novos
    if (!nativa.excluir(novos)) avisar(id, 'erro', 'não deu para atualizar a lista de processos excluídos')
  }, 1000))
  porta.start()
}

function fechar(id) {
  const c = capturas.get(id)
  if (!c) return
  c.fechada = true
  for (const r of c.relogios) clearInterval(r)
  for (const f of c.fontes.values()) f.nativa.parar()
  c.nativa?.parar()
  c.porta.close()
  capturas.delete(id)
}

process.parentPort.on('message', e => {
  const m = e.data
  if (m.abrir && process.platform === 'darwin') abrirMac(m.abrir, m.pidApp, e.ports[0])
  else if (m.abrir) abrir(m.abrir, m.excluir, m.pidApp, e.ports[0])
  else if (m.fechar) fechar(m.fechar)
})
