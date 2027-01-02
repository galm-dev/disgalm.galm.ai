// On Linux, KDE's application menu and taskbar take the name and icon from the
// user's .desktop file, not the window or the AppImage. When written once by
// hand, they kept the old Electron icon indefinitely. The AppImage rewrites
// them on every launch so the path and icon follow each version, including
// versions installed by the updater.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const NOME = 'disgalm'
const SIZES = [256, 512]

// Quote Exec arguments containing the spec's reserved characters, such as the
// parentheses of a repeated download, "Disgalm(1).AppImage".
function argument(s) {
  return /[\s"'\\$`<>~|&;*?#()]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s
}

function entradaDesktop(appimage) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Disgalm',
    'GenericName=Compartilhamento de tela',
    'Comment=Salas de voz e tela da GALM, com o áudio do sistema sem o Discord',
    `Exec=${argument(appimage)} %U`,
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
function gravar(file, content) {
  try {
    if (fs.readFileSync(file).equals(Buffer.from(content))) return false
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return true
}

function integrarLinux({ nativeImage, icone, appimage = process.env.APPIMAGE, env = process.env }) {
  if (process.platform !== 'linux' || !appimage) return
  const dados = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  try {
    const image = nativeImage.createFromPath(icone)
    const hicolor = path.join(dados, 'icons', 'hicolor')
    let mudou = false
    for (const px of SIZES) {
      const png = image.resize({ width: px, height: px, quality: 'best' }).toPNG()
      mudou = gravar(path.join(hicolor, `${px}x${px}`, 'apps', `${NOME}.png`), png) || mudou
    }
    // The theme root's mtime invalidates the icon cache.
    if (mudou) fs.utimesSync(hicolor, new Date(), new Date())
    gravar(path.join(dados, 'applications', `${NOME}.desktop`), entradaDesktop(appimage))
  } catch (e) {
    console.error('Linux desktop integration failed:', e.message)
  }
}

// The AppImage runtime unmounts the app when the last read end of its keepalive
// pipe closes, and Chromium's children do not inherit that pipe. When main dies
// before them (compositor gone at logout, crash), their code disappears and they
// die with SIGBUS. A shell holds the pipe as well: `cat` returns when main exits,
// then it waits until nothing runs from the mount, for at most 10 s.
const HOLD_MOUNT = `
cat >/dev/null
max_checks=100
interval_seconds=0.1
checks=0
while [ $checks -lt $max_checks ] && ls -l /proc/[0-9]*/exe 2>/dev/null | grep -qF -- "-> $1/"; do
  sleep $interval_seconds
  checks=$((checks + 1))
done
`

// Only for a mounted AppImage: the runtime names the mount .mount_*. The shell
// inherits the keepalive because Electron leaves it without O_CLOEXEC. AppRun's
// environment points into the mount, so the shell gets a clean one.
function holdMount(mount = path.dirname(process.execPath)) {
  if (process.platform !== 'linux' || !path.basename(mount).startsWith('.mount_')) return
  const shell = spawn('/bin/sh', ['-c', HOLD_MOUNT, 'disgalm-mount', mount],
    { cwd: '/', env: { PATH: '/usr/bin:/bin' }, detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  shell.on('error', e => console.error('AppImage mount:', e.message))
  shell.unref()
  return shell
}

module.exports = { entradaDesktop, holdMount, integrarLinux }
