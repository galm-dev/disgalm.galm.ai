// Bridge between the page (no Node, contextIsolation enabled) and the main
// process. The page only sees window.disgalmDesktop; PCM arrives on a
// MessagePort, which cannot cross contextBridge and uses window.postMessage.
const { contextBridge, ipcRenderer } = require('electron')

const info = ipcRenderer.sendSync('audio-disponivel')

// The app's CSS (without a title bar) requires these classes; the web lacks them.
window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('desktop-app', `desktop-${process.platform}`)
  // Screen picker with thumbnails (renderer/seletor.js), app only.
  const s = document.createElement('script')
  s.type = 'module'
  s.src = '/_desktop/seletor.js'
  document.head.append(s)
  // Update badge at the top of the window.
  const u = document.createElement('script')
  u.type = 'module'
  u.src = '/_desktop/atualizacao-ui.js'
  document.head.append(u)
})

const mudancas = new Set()
ipcRenderer.on('atualizacao', (_e, a) => { for (const f of mudancas) f(a) })

// Escape exits stage fullscreen: Chrome's browser interface handles this,
// but the app does not have that interface.
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.fullscreenElement) document.exitFullscreen().catch(() => {})
}, true)

const escolher = new Set()
const atualizar = new Set()
ipcRenderer.on('tela-escolher', (_e, m) => { for (const f of escolher) f(m) })
ipcRenderer.on('tela-atualizar', (_e, m) => { for (const f of atualizar) f(m) })

ipcRenderer.on('audio-porta', (e, msg) => {
  window.postMessage({ disgalmAudioPorta: msg }, location.origin, e.ports)
})

const ouvintes = new Set()
ipcRenderer.on('audio-evento', (_e, ev) => {
  for (const f of ouvintes) f(ev)
})

contextBridge.exposeInMainWorld('disgalmDesktop', {
  plataforma: process.platform,
  // System audio without Discord (WASAPI process loopback, Windows).
  audioSemDiscord: { disponivel: info.disponivel, motivo: info.motivo, excluir: info.excluir, modo: info.modo },
  abrirAudio: () => ipcRenderer.invoke('audio-abrir'),
  // Linux: return { id, rotulo } for the audio input created in PipeWire.
  abrirAudioLinux: () => ipcRenderer.invoke('audio-linux-abrir'),
  fecharAudio: id => ipcRenderer.send('audio-fechar', id),
  aoEventoAudio: f => {
    ouvintes.add(f)
    return () => ouvintes.delete(f)
  },
  // The page reports room, microphone and screens; the tray displays them.
  estado: e => ipcRenderer.send('estado', { sala: e.sala ?? null, mic: !!e.mic, telas: Number(e.telas) || 0 }),
  // App screen picker: main sends sources and waits for the selection.
  atualizacao: {
    aoMudar: f => { mudancas.add(f) },
    estado: () => ipcRenderer.invoke('atualizacao-estado'),
    instalar: () => ipcRenderer.send('atualizacao-instalar'),
  },
  tela: {
    aoEscolher: f => { escolher.add(f) },
    aoAtualizar: f => { atualizar.add(f) },
    escolher: (pedido, id) => ipcRenderer.send('tela-escolhida', pedido, id),
  },
  // GALM login in the system browser, returning to the app.
  login: {
    preparar: () => ipcRenderer.invoke('login-preparar'),
    abrir: (url, state) => ipcRenderer.invoke('login-abrir', url, state),
  },
  ...(info.teste
    ? {
        teste: {
          salvar: (nome, dados) => ipcRenderer.invoke('teste-salvar', nome, dados),
          fim: codigo => ipcRenderer.send('teste-fim', codigo),
        },
      }
    : {}),
})
