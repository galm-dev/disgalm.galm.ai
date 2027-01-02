// Disgalm's Electron shell. The UI is the same as the web; the app adds system
// audio without Discord, which the browser cannot capture.
//
// The window loads https://disgalm.galm.ai (login, /ice and /ws are production).
// In development static files come from this checkout's ../public to test the
// branch UI without publishing; installed builds use the published UI (UI_LOCAL
// below). /_desktop/* comes from ./renderer and exists only in the app.
const { app, BrowserWindow, MessageChannelMain, desktopCapturer, ipcMain, nativeImage, net, protocol, session,
  shell, utilityProcess, webContents } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { raizesDe } = require('./alvo.js')
const { holdMount, integrarLinux } = require('./linux.js')
const { criarRetorno, urlDeLoginValida } = require('./login.js')
const { criarBandeja, lerUltima, gravarUltima, acharUltima } = require('./bandeja.js')
const { criarSaude } = require('./saude.js')
const { criarAtualizacao } = require('./atualizacao.js')
const { manterPrioridade } = require('./prioridade.js')

// Single instance: reopening (shortcut or updater) brings the existing window
// forward instead of joining the room twice. Exit before counting the launch
// toward version health.
if (!process.argv.some(a => a.startsWith('--teste=')) && !app.requestSingleInstanceLock()) process.exit(0)

holdMount()

// Count this launch first: this detects crash loops (saude.js).
const saude = process.argv.some(a => a.startsWith('--teste=')) ? null : criarSaude(app)

manterPrioridade(app)

// On Wayland, Chromium marks the window as sRGB and KWin converts it to the
// display's gamma 2.2: blacks lighten (#07080b becomes #101113) and the UI
// turns gray compared with the browser. Without the tag, color passes unchanged.
if (process.platform === 'linux') app.commandLine.appendSwitch('disable-features', 'WaylandWpColorManagerV1')

const ORIGIN = new URL(process.env.DISGALM_URL || 'https://disgalm.galm.ai').origin
// A free command-line argument may be a Disgalm URL (invitation or room) to open.
const initialUrl = process.argv.slice(1).find(a => a.startsWith(ORIGIN)) || ORIGIN + '/'
// Installed builds load the published UI; development uses this checkout's
// ../public. DISGALM_UI_LOCAL=1/0 overrides the choice.
const UI_LOCAL = process.env.DISGALM_UI_LOCAL ? process.env.DISGALM_UI_LOCAL !== '0' : !app.isPackaged
const PUBLIC = path.join(__dirname, '..', 'public')
const RENDERER = path.join(__dirname, 'renderer')
// Test mode opens the recording page instead of a room and exits when done.
const TEST = process.argv.find(a => a.startsWith('--teste='))?.slice(8)
// Executables to exclude (Discord stable, PTB and Canary). DISGALM_EXCLUIR
// replaces the comma-separated list; tests supply a substitute.
const EXCLUDE = (process.env.DISGALM_EXCLUIR || 'Discord.exe,DiscordPTB.exe,DiscordCanary.exe')
  .split(',').map(n => n.trim()).filter(Boolean)

let nativo = null
let nativeError = null
if (process.platform === 'win32' || process.platform === 'darwin') {
  try {
    nativo = require('./native/build/Release/loopback.node')
  } catch (e) {
    nativeError = e.message
  }
} else nativeError = process.platform === 'linux' ? 'PipeWire indisponível (pw-dump, pactl)' : 'só existe no Windows e no Linux por enquanto'

// ---------- local files over the production origin ----------

function localFile(pathname) {
  if (pathname.startsWith('/_desktop/')) {
    const f = path.join(RENDERER, path.normalize(pathname.slice('/_desktop/'.length)))
    return f.startsWith(RENDERER + path.sep) ? f : null
  }
  if (!UI_LOCAL) return null
  // The Worker serves the index at / and /auth/callback.
  if (pathname === '/' || pathname === '/auth/callback') return path.join(PUBLIC, 'index.html')
  const f = path.join(PUBLIC, path.normalize(decodeURIComponent(pathname)))
  return f.startsWith(PUBLIC + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile() ? f : null
}

function serveLocal() {
  // Origin scheme: https in production, http in local tests
  // (DISGALM_URL=http://localhost:8787).
  protocol.handle(new URL(ORIGIN).protocol.slice(0, -1), async req => {
    const url = new URL(req.url)
    const f = url.origin === ORIGIN && req.method === 'GET' ? localFile(url.pathname) : null
    if (f) {
      const r = await net.fetch(pathToFileURL(f).href)
      const headers = new Headers(r.headers)
      headers.set('cache-control', 'no-store')
      if (f.endsWith('.js')) headers.set('content-type', 'text/javascript; charset=utf-8')
      if (f.endsWith('.wasm')) headers.set('content-type', 'application/wasm')
      return new Response(r.body, { status: r.status, headers })
    }
    // The handler receives requests without Origin, but the Worker rejects
    // POST without it (/auth/refresh, /guest/redeem). Only the app window
    // loads this origin, so the request comes from the page itself.
    if (url.origin === ORIGIN && req.method !== 'GET' && req.method !== 'HEAD') {
      const headers = new Headers(req.headers)
      headers.set('origin', ORIGIN)
      return net.fetch(req.url, {
        method: req.method,
        headers,
        body: await req.arrayBuffer(),
        credentials: 'include',
        bypassCustomProtocolHandlers: true,
      })
    }
    // Cookies (GALM session, invitation) only for our origin: forcing
    // credentials on third parties breaks wildcard CORS (Google Fonts).
    const credentials = url.origin === ORIGIN ? 'include' : undefined
    return net.fetch(req, { bypassCustomProtocolHandlers: true, credentials }).catch(e => {
      console.error('failed', req.method, req.url, e.message)
      throw e
    })
  })
}

// ---------- screen sharing ----------

// Renderer getDisplayMedia arrives here. One screen is shared directly; with
// more sources, ask which one. audio: 'loopback' is the whole system, as in
// Chrome on Windows; the Discord-free path does not request audio here.
// Sources include thumbnails for the app picker (preload.js). Exclude the
// Disgalm window itself to avoid a tunnel effect.
async function sourcesWithThumbnail(wc) {
  const fontes = await desktopCapturer.getSources({
    types: ['screen', 'window'], thumbnailSize: { width: 480, height: 270 }, fetchWindowIcons: true,
  })
  const own = BrowserWindow.fromWebContents(wc)?.getMediaSourceId()
  return fontes.filter(f => f.id !== own).map(f => ({
    id: f.id,
    nome: f.name,
    tipo: f.id.startsWith('screen:') ? 'tela' : 'janela',
    miniatura: f.thumbnail.isEmpty() ? null : `data:image/jpeg;base64,${f.thumbnail.toJPEG(72).toString('base64')}`,
    icone: f.appIcon && !f.appIcon.isEmpty() ? f.appIcon.toDataURL() : null,
  }))
}

// The tray menu marks the next getDisplayMedia as its own request.
let trayRequest = false
let bandeja = null
let leaving = false
let currentUpdate = null

// One getDisplayMedia request at a time waits for a picker selection.
const choices = new Map()
let nextRequest = 1
ipcMain.on('tela-escolhida', (_e, pedido, id) => {
  choices.get(pedido)?.(id)
  choices.delete(pedido)
})

// Renderer getDisplayMedia arrives here. The app shows its own picker with
// updating thumbnails, like Discord. On Linux Wayland the system portal has
// already selected one source, so it is used directly.
function handleGetDisplayMedia() {
  session.defaultSession.setDisplayMediaRequestHandler(async (req, respond) => {
    const wc = webContents.fromFrame(req.frame)
    let relogio = null
    try {
      let fontes = await sourcesWithThumbnail(wc)
      let id = fontes[0]?.id
      // Tray request: use the last source without a picker. If it no longer
      // exists (closed window, disconnected monitor), show the picker.
      const fromTray = trayRequest
      trayRequest = false
      const ultima = fromTray ? acharUltima(fontes, lerUltima()) : null
      // DISGALM_TELA_AUTO=1 skips the prompt (automated tests).
      if (TEST || process.env.DISGALM_TELA_AUTO || fontes.length <= 1)
        id = (fontes.find(f => f.tipo === 'tela') || fontes[0])?.id
      else if (ultima) id = ultima.id
      else {
        if (fromTray) bandeja?.mostrar()
        const pedido = nextRequest++
        const escolha = new Promise(r => {
          choices.set(pedido, r)
          wc.once('destroyed', () => r(null))
        })
        wc.send('tela-escolher', { pedido, fontes })
        // Live thumbnails while the picker is open; new windows are added.
        relogio = setInterval(async () => {
          try {
            fontes = await sourcesWithThumbnail(wc)
            if (!wc.isDestroyed()) wc.send('tela-atualizar', { pedido, fontes })
          } catch {}
        }, 2000)
        id = await escolha
      }
      const fonte = fontes.find(f => f.id === id)
      if (!fonte) return respond({})
      if (fontes.length > 1) gravarUltima(fonte)
      // Electron supports system audio ('loopback') only on Windows. On Linux
      // the UI falls back to the PipeWire monitor (loopback.sh); Mac has no audio.
      const audio = req.audioRequested && process.platform === 'win32' ? { audio: 'loopback' } : {}
      respond({ video: { id: fonte.id, name: fonte.nome }, ...audio })
    } catch (e) {
      console.error('getDisplayMedia:', e)
      respond({})
    } finally {
      clearInterval(relogio)
    }
  })
}

// ---------- system audio without Discord ----------

// Capture runs in a utility process (captura.js): in main, packets reached JS
// with gaps of up to ~100 ms. PCM goes from there directly to the AudioWorklet
// over a MessagePort; main only forwards events.
let utility = null
const captures = new Map() // id → webContents
let nextId = 1

function warn(id, tipo, valor) {
  const wc = captures.get(id)
  if (wc && !wc.isDestroyed()) wc.send('audio-evento', { id, tipo, valor })
}

function captureProcess() {
  if (utility) return utility
  utility = utilityProcess.fork(path.join(__dirname, 'captura.js'), [], { serviceName: 'Disgalm: áudio' })
  utility.on('message', m => warn(m.id, m.tipo, m.valor))
  // If the process crashes, open tracks go silent; notify the page. The next
  // capture starts a new process.
  utility.on('exit', codigo => {
    utility = null
    for (const id of captures.keys()) warn(id, 'erro', `processo de captura saiu (${codigo})`)
  })
  return utility
}

function openCapture(webContents) {
  const id = nextId++
  const { port1, port2 } = new MessageChannelMain()
  captures.set(id, webContents)
  captureProcess().postMessage({ abrir: id, excluir: EXCLUDE, pidApp: process.pid }, [port1])
  webContents.postMessage('audio-porta', { id, taxa: 48000, canais: 2 }, [port2])
  webContents.once('destroyed', () => closeCapture(id))
  return id
}

function closeCapture(id) {
  const linux = linuxCaptures.get(id)
  if (linux) { linuxCaptures.delete(id); linux.fechar(); return }
  if (!captures.delete(id)) return
  utility?.postMessage({ fechar: id })
}

// Linux: the same feature via PipeWire (pipewire.js); the track comes from an
// audio input created by the app, not a MessagePort.
const pipewire = process.platform === 'linux' ? require('./pipewire.js') : null
let pipewireOk = false
const linuxCaptures = new Map()

ipcMain.on('audio-disponivel', e => {
  const disponivel = !!nativo || pipewireOk
  e.returnValue = { disponivel, motivo: disponivel ? null : nativeError, excluir: EXCLUDE.join(', '),
    modo: nativo ? (process.platform === 'darwin' ? 'coreaudio' : 'wasapi') : pipewireOk ? 'pipewire' : null,
    teste: TEST || null }
})
app.on('will-quit', () => { for (const c of linuxCaptures.values()) c.fecharJa() })
ipcMain.handle('audio-linux-abrir', async e => {
  if (!pipewireOk) throw new Error(nativeError)
  // One at a time: the virtual output has a fixed name.
  for (const [id, c] of linuxCaptures) { linuxCaptures.delete(id); await c.fechar() }
  const id = nextId++
  const wc = e.sender
  const aviso = valor => { if (!wc.isDestroyed()) wc.send('audio-evento', { id, tipo: 'aviso', valor }) }
  const c = await pipewire.abrir({ pidApp: process.pid, aoAviso: aviso })
  linuxCaptures.set(id, c)
  wc.once('destroyed', () => closeCapture(id))
  return { id, rotulo: c.rotulo }
})
ipcMain.handle('audio-abrir', e => {
  if (!nativo) throw new Error(nativeError)
  return openCapture(e.sender)
})
ipcMain.on('audio-fechar', (_e, id) => closeCapture(id))

// Test mode only: the renderer returns recordings and the summary.
ipcMain.handle('teste-salvar', (_e, nome, dados) => {
  if (!TEST) throw new Error('fora do modo de teste')
  const destino = path.resolve(TEST)
  fs.mkdirSync(destino, { recursive: true })
  const f = path.join(destino, path.basename(nome))
  fs.writeFileSync(f, Buffer.from(dados))
  return f
})
// With DISGALM_TESTE_INCLUIR=1, also record ONLY the excluded tree (INCLUDE
// mode) to incluido.wav: this proves the excluded process was playing even
// when its sound is not a known tone (real Discord).
let incluido = null
if (TEST && process.env.DISGALM_TESTE_INCLUIR && nativo) {
  app.whenReady().then(() => {
    const raiz = raizesDe(nativo.listarProcessos(), EXCLUDE, nativo.criadoEm)[0]
    const alvo = raiz ? { pid: raiz.pid, nome: raiz.nome } : { pid: process.pid, nome: 'o próprio Disgalm' }
    const pedacos = []
    const captura = new nativo.Captura(alvo.pid, true, (tipo, valor) => {
      if (tipo === 'dados') pedacos.push(Buffer.from(valor.buffer, valor.byteOffset, valor.byteLength))
    })
    incluido = { alvo, pedacos, captura }
  })
}

function wavFloat(dados, taxa, canais) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + dados.length, 4); h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(3, 20); h.writeUInt16LE(canais, 22); h.writeUInt32LE(taxa, 24)
  h.writeUInt32LE(taxa * canais * 4, 28); h.writeUInt16LE(canais * 4, 32); h.writeUInt16LE(32, 34)
  h.write('data', 36); h.writeUInt32LE(dados.length, 40)
  return Buffer.concat([h, dados])
}

ipcMain.on('teste-fim', (_e, codigo) => {
  if (!TEST) return
  if (incluido) {
    incluido.captura.parar()
    fs.writeFileSync(path.join(path.resolve(TEST), 'incluido.wav'), wavFloat(Buffer.concat(incluido.pedacos), 48000, 2))
    console.log('incluido.wav: only', incluido.alvo.nome, 'PID', incluido.alvo.pid)
  }
  app.exit(codigo || 0)
})

// ---------- login through the system browser ----------

// Login inside the app requires typing a password without the browser's manager.
// The page (auth.js) generates PKCE and keeps the verifier; the app only opens
// /authorize in the browser and loads /auth/callback with the loopback query
// in the window, where auth.js completes the exchange.
let janela = null
const loginCallback = criarRetorno(query => {
  if (!janela || janela.isDestroyed()) return
  janela.loadURL(`${ORIGIN}/auth/callback?${query}`)
  if (janela.isMinimized()) janela.restore()
  janela.show()
  app.focus({ steal: true })
})
app.on('will-quit', () => loginCallback.fechar())

ipcMain.handle('login-preparar', () => loginCallback.preparar())
ipcMain.handle('login-abrir', async (_e, href, state) => {
  if (!urlDeLoginValida(href, state, ORIGIN)) throw new Error('login inválido')
  loginCallback.esperar(state)
  await shell.openExternal(href)
})

// ---------- window ----------

app.whenReady().then(async () => {
  if (pipewire) pipewireOk = await pipewire.disponivel()
  integrarLinux({ nativeImage, icone: path.join(__dirname, 'build', 'icon.png') })
  serveLocal()
  handleGetDisplayMedia()
  // Microphone, camera, screen and fullscreen: the UI asks, the app grants.
  // Without 'fullscreen' here, the stage's requestFullscreen remains pending.
  // Notifications and other permissions remain denied.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, ok) =>
    ok(['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen'].includes(permission)))

  const win = janela = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'Disgalm',
    // Mac and Windows use the package icon; on Linux the window needs it.
    ...(process.platform === 'linux' && { icon: path.join(__dirname, 'build', 'icon.png') }),
    autoHideMenuBar: true,
    backgroundColor: '#07080b',
    // No system title bar, like Discord: the UI's top strip (40 px, .app-top)
    // drags the window. On Mac the traffic lights sit inside it; on Windows and
    // Linux the system buttons overlay the right corner in the UI's colors.
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: { color: '#07080b', symbolColor: '#edeef2', height: 39 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Native audio's AudioContext is created outside a click in tests.
      autoplayPolicy: 'no-user-gesture-required',
      // Calls continue with the window closed to the tray; without this Chromium
      // throttles timers and the hidden page's worklet.
      backgroundThrottling: false,
    },
  })
  // Closing hides the window: the app stays in the room with a tray icon. Exit
  // through the tray menu (or ⌘Q on Mac).
  win.on('close', e => {
    if (leaving || TEST) return
    e.preventDefault()
    win.hide()
  })
  // Escape also exits window fullscreen (the green button on Mac). Stage
  // fullscreen (HTML) is handled by preload.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape' && win.isFullScreen()) {
      e.preventDefault()
      win.setFullScreen(false)
    }
  })

  // Version health: count only after the window loads; a crashed renderer is
  // reloaded up to three times per minute (as in t3code) and resets the count.
  const drops = []
  win.webContents.on('did-finish-load', () => saude?.janelaCarregada())
  win.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return
    saude?.rendererCaiu()
    const agora = Date.now()
    drops.push(agora)
    while (drops.length && agora - drops[0] > 60_000) drops.shift()
    if (drops.length <= 3) setTimeout(() => !win.isDestroyed() && win.reload(), 500)
  })

  const atualizacao = TEST ? null : criarAtualizacao({
    saude,
    // Tray and badge at the top of the window (renderer/atualizacao-ui.js).
    aoMudar: estado => {
      bandeja?.redesenhar()
      if (!win.isDestroyed()) win.webContents.send('atualizacao', estado)
    },
    antesDeInstalar: () => { leaving = true },
  })
  currentUpdate = atualizacao
  // Reopened by the installer after an update: bring the window forward (on
  // Windows it used to reopen behind others, appearing to do nothing).
  if (atualizacao?.estado.recemAtualizado) win.once('ready-to-show', () => { win.show(); win.focus() })
  // If a new version fails to open, roll back to the last healthy one and block
  // this version. The app stays open during download and installs when it ends.
  if (saude?.crashLoop && atualizacao) {
    saude.bloquear(app.getVersion())
    atualizacao.voltarPara(saude.estado.ultimaSaudavel)
  }

  if (!TEST) {
    bandeja = await criarBandeja({
      janela: () => (win.isDestroyed() ? null : win),
      sair: () => { saude?.saidaLimpa(); leaving = true; app.quit() },
      atualizacao,
      comando: c => {
        if (c === 'tela') trayRequest = true
        // userGesture: getDisplayMedia requires a user gesture, and the tray
        // menu click does not reach the page as one.
        win.webContents.executeJavaScript(`globalThis.disgalmComando?.(${JSON.stringify(c)})`, true)
          .catch(e => console.error('tray:', e))
      },
    })
  }
  // Login and external links: our origin stays in the window; auth.galm.ai
  // does too, because login redirects back here.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.loadURL(TEST ? `${ORIGIN}/_desktop/teste.html?${process.env.DISGALM_TESTE_QUERY || ''}` : initialUrl)
})

app.on('before-quit', () => {
  // Exiting through the menu (or ⌘Q) before the version is healthy is not failure.
  if (!leaving) saude?.saidaLimpa()
  leaving = true
})
app.on('window-all-closed', () => app.quit())
// Mac: clicking the Dock icon brings back the hidden window.
app.on('activate', () => bandeja?.mostrar())
ipcMain.on('estado', (_e, novo) => bandeja?.estado(novo))
app.on('second-instance', () => {
  if (!janela || janela.isDestroyed()) return
  if (janela.isMinimized()) janela.restore()
  janela.show()
  janela.focus()
})
ipcMain.handle('atualizacao-estado', () => currentUpdate?.estado ?? null)
ipcMain.on('atualizacao-instalar', () => currentUpdate?.instalar())
