// Auto-update through GitHub Releases (electron-updater), with a user-selected
// Stable ("latest" feed) or Nightly (prereleases) channel. Following t3code:
// persist the channel, derive the default from the installed version, and
// allow downgrades only when switching channels. Unlike t3code, download in
// the background and install on exit or immediately from the tray menu; never
// restart automatically during a call.
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const REPO = { owner: 'galm-dev', repo: 'disgalm.galm.ai' }
const FIRST_CHECK_MS = 15_000
const INTERVAL_MS = 30 * 60_000

const ehNightly = v => /-nightly\./.test(v)
const file = () => path.join(app.getPath('userData'), 'atualizacao.json')
function readChannel() {
  try {
    const c = JSON.parse(fs.readFileSync(file(), 'utf8')).canal
    if (c === 'stable' || c === 'nightly') return c
  } catch {}
  return ehNightly(app.getVersion()) ? 'nightly' : 'stable'
}
function writeChannel(canal) {
  try { fs.writeFileSync(file(), JSON.stringify({ canal })) } catch {}
}

// Linux updates only the AppImage (the updater replaces the file), never dev.
// Only releases carry app-update.yml, the feed the updater reads; the test
// package (empacotar.mjs) has neither the feed nor electron-updater.
function suportado() {
  if (!app.isPackaged || process.env.DISGALM_SEM_ATUALIZACAO) return false
  if (!fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return false
  return process.platform !== 'linux' || !!process.env.APPIMAGE
}

function criarAtualizacao({ saude, aoMudar, antesDeInstalar }) {
  const estado = {
    suportado: suportado(),
    canal: readChannel(),
    versao: app.getVersion(),
    situacao: 'parado',      // parado | procurando | baixando | pronta | instalando | erro | em-dia
    // Version just installed by an update ("Atualizado para…" badge).
    recemAtualizado: saude?.estado?.tentativas === 1 && saude.estado.ultimaSaudavel &&
      saude.estado.ultimaSaudavel !== app.getVersion() ? app.getVersion() : null,
    nova: null,
    progresso: 0,
    erro: null,
  }
  const mudou = () => aoMudar?.(estado)
  if (!estado.suportado) return { estado, procurar() {}, trocarCanal() {}, instalar() {}, voltarPara: async () => false }

  const { autoUpdater } = require('electron-updater')
  autoUpdater.logger = null
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true

  const applyChannel = () => {
    autoUpdater.channel = estado.canal === 'nightly' ? 'nightly' : 'latest'
    autoUpdater.allowPrerelease = estado.canal === 'nightly'
    autoUpdater.allowDowngrade = false
  }
  applyChannel()

  let installOnDownload = false
  autoUpdater.on('checking-for-update', () => { estado.situacao = 'procurando'; mudou() })
  autoUpdater.on('update-not-available', () => { estado.situacao = 'em-dia'; mudou() })
  autoUpdater.on('update-available', info => {
    // Do not reinstall a version that already entered a crash loop here.
    if (saude.bloqueada(info.version)) { estado.situacao = 'em-dia'; mudou(); return }
    estado.situacao = 'baixando'
    estado.nova = info.version
    estado.progresso = 0
    mudou()
    autoUpdater.downloadUpdate().catch(() => {})
  })
  autoUpdater.on('download-progress', p => { estado.progresso = Math.round(p.percent); mudou() })
  autoUpdater.on('update-downloaded', info => {
    estado.situacao = 'pronta'
    estado.nova = info.version
    mudou()
    if (installOnDownload) instalar()
  })
  autoUpdater.on('error', e => {
    estado.situacao = 'erro'
    estado.erro = String(e?.message || e).split('\n')[0].slice(0, 200)
    mudou()
  })

  const procurar = () => autoUpdater.checkForUpdates().catch(() => {})

  function instalar() {
    antesDeInstalar?.()
    // Notify before disappearing: the Windows installer runs silently for ~10 s.
    estado.situacao = 'instalando'
    mudou()
    // Use isSilent on Windows (no NSIS wizard), then reopen.
    setTimeout(() => autoUpdater.quitAndInstall(true, true), 800)
  }

  // On channel switch, save, apply and check immediately, allowing downgrade
  // (nightly to stable) only for this check.
  async function trocarCanal(canal) {
    if (canal === estado.canal) return
    estado.canal = canal
    estado.nova = null
    writeChannel(canal)
    applyChannel()
    autoUpdater.allowDowngrade = true
    try { await autoUpdater.checkForUpdates() } catch {} finally { autoUpdater.allowDowngrade = false }
  }

  // Rollback: point the updater to a specific release and install after
  // download. Return false if the check could not start.
  async function voltarPara(versao) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: `https://github.com/${REPO.owner}/${REPO.repo}/releases/download/v${versao}`,
      channel: ehNightly(versao) ? 'nightly' : 'latest',
    })
    autoUpdater.allowDowngrade = true
    installOnDownload = true
    try {
      const r = await autoUpdater.checkForUpdates()
      return !!r
    } catch { return false }
  }

  setTimeout(procurar, FIRST_CHECK_MS)
  setInterval(procurar, INTERVAL_MS)
  return { estado, procurar, trocarCanal, instalar, voltarPara }
}

module.exports = { criarAtualizacao, ehNightly }
