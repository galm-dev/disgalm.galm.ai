// On Linux, KDE's application menu and taskbar take the name and icon from the
// user's .desktop file, not the window or the AppImage. When written once by
// hand, they kept the old Electron icon indefinitely. The AppImage rewrites
// them on every launch so the path and icon follow each version, including
// versions installed by the updater.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const NOME = 'disgalm'
const TAMANHOS = [256, 512]

// Quote Exec arguments containing spaces or quotes, as required by the spec.
function argumento(s) {
  return /[\s"'\\$`]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s
}

function entradaDesktop(appimage) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Disgalm',
    'GenericName=Compartilhamento de tela',
    'Comment=Salas de voz e tela da GALM, com o áudio do sistema sem o Discord',
    `Exec=${argumento(appimage)} %U`,
    `Icon=${NOME}`,
    'Terminal=false',
    'Categories=Network;',
    // The window identifies as "Disgalm" (productName), which is how KDE
    // associates it with this file.
    'StartupWMClass=Disgalm',
    'X-AppImage-Integrate=false',
    '',
  ].join('\n')
}

// Write only changes to avoid needlessly invalidating the icon cache.
function gravar(arquivo, conteudo) {
  try {
    if (fs.readFileSync(arquivo).equals(Buffer.from(conteudo))) return false
  } catch {}
  fs.mkdirSync(path.dirname(arquivo), { recursive: true })
  fs.writeFileSync(arquivo, conteudo)
  return true
}

function integrarLinux({ nativeImage, icone, appimage = process.env.APPIMAGE, env = process.env }) {
  if (process.platform !== 'linux' || !appimage) return
  const dados = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  try {
    const imagem = nativeImage.createFromPath(icone)
    const hicolor = path.join(dados, 'icons', 'hicolor')
    let mudou = false
    for (const px of TAMANHOS) {
      const png = imagem.resize({ width: px, height: px, quality: 'best' }).toPNG()
      mudou = gravar(path.join(hicolor, `${px}x${px}`, 'apps', `${NOME}.png`), png) || mudou
    }
    // The theme root's mtime invalidates the icon cache.
    if (mudou) fs.utimesSync(hicolor, new Date(), new Date())
    gravar(path.join(dados, 'applications', `${NOME}.desktop`), entradaDesktop(appimage))
  } catch (e) {
    console.error('Linux desktop integration failed:', e.message)
  }
}

module.exports = { entradaDesktop, integrarLinux }
