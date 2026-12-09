// Package the app for the current platform without a distribution tool: copy
// Electron from node_modules/electron/dist, place the app in resources/app and
// the UI in resources/public (main.js looks for ../public), and compress it.
// No installer or distribution signing.
//
//   npm install && node empacotar.mjs      → dist/Disgalm-<platform>-<arch>.{zip,tar.gz}
//
// On Windows and Mac, run `npm run build:native` first: the .node is included.
// On Mac the bundle is re-signed (changing Electron.app breaks its signature);
// use instalar-mac.sh to install on the same Mac.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const AQUI = import.meta.dirname
const PUBLIC = resolve(AQUI, '..', 'public')
const ELECTRON = join(AQUI, 'node_modules', 'electron', 'dist')
const { version } = JSON.parse(readFileSync(join(AQUI, 'package.json'), 'utf8'))
const plataforma = { win32: 'windows', darwin: 'mac', linux: 'linux' }[process.platform]
const nome = `Disgalm-${plataforma}-${process.arch}`
const saida = join(AQUI, 'dist', nome)

if (!existsSync(ELECTRON)) throw new Error('Electron is missing: run npm install (and node node_modules/electron/install.js)')
rmSync(saida, { recursive: true, force: true })
mkdirSync(saida, { recursive: true })

// App files; the rest of desktop/ (tests, C++ sources, node_modules) stays out.
const APP = ['main.js', 'preload.js', 'captura.js', 'alvo.js', 'reamostrar.js', 'login.js', 'pipewire.js', 'bandeja.js',
  'saude.js', 'atualizacao.js', 'renderer']
function copiarApp(destino) {
  mkdirSync(destino, { recursive: true })
  for (const f of APP) cpSync(join(AQUI, f), join(destino, f), { recursive: true })
  writeFileSync(join(destino, 'package.json'),
    JSON.stringify({ name: 'disgalm', productName: 'Disgalm', version, main: 'main.js' }, null, 2))
  const nativo = join(AQUI, 'native', 'build', 'Release', 'loopback.node')
  if (process.platform === 'win32' || process.platform === 'darwin') {
    if (!existsSync(nativo)) throw new Error('native module is missing: run npm run build:native')
    mkdirSync(join(destino, 'native', 'build', 'Release'), { recursive: true })
    cpSync(nativo, join(destino, 'native', 'build', 'Release', 'loopback.node'))
  }
}

let recursos
if (process.platform === 'darwin') {
  const bundle = join(saida, 'Disgalm.app')
  cpSync(join(ELECTRON, 'Electron.app'), bundle, { recursive: true, verbatimSymlinks: true })
  recursos = join(bundle, 'Contents', 'Resources')
  // Menu bar and Dock name, and permission request text.
  const plist = join(bundle, 'Contents', 'Info.plist')
  const set = (chave, valor) => execFileSync('plutil', ['-replace', chave, '-string', valor, plist])
  set('CFBundleName', 'Disgalm')
  set('CFBundleDisplayName', 'Disgalm')
  set('CFBundleIdentifier', 'ai.galm.disgalm')
  set('NSMicrophoneUsageDescription', 'O Disgalm usa o microfone na chamada.')
  set('NSCameraUsageDescription', 'O Disgalm usa a câmera quando você liga o vídeo.')
} else {
  cpSync(ELECTRON, saida, { recursive: true, verbatimSymlinks: true })
  recursos = join(saida, 'resources')
  const exe = process.platform === 'win32' ? ['electron.exe', 'Disgalm.exe'] : ['electron', 'disgalm']
  renameSync(join(saida, exe[0]), join(saida, exe[1]))
}
rmSync(join(recursos, 'default_app.asar'), { force: true })
copiarApp(join(recursos, 'app'))
cpSync(PUBLIC, join(recursos, 'public'), { recursive: true })

// DISGALM_ASSINATURA selects the identity (instalar-mac.sh sets a stable one).
// Without it, an ad hoc signature changes with every package and macOS forgets
// Screen Recording permission.
if (process.platform === 'darwin')
  execFileSync('codesign', ['--force', '--deep', '--sign', process.env.DISGALM_ASSINATURA || '-',
    join(saida, 'Disgalm.app')], { stdio: 'inherit' })

// Compress using tools available on each system.
const dist = join(AQUI, 'dist')
let pacote
if (process.platform === 'win32') {
  pacote = join(dist, `${nome}.zip`)
  rmSync(pacote, { force: true })
  // Windows tar writes zip; Compress-Archive fails on old timestamps.
  execFileSync('tar', ['-a', '-cf', pacote, '-C', dist, nome])
} else if (process.platform === 'darwin') {
  pacote = join(dist, `${nome}.zip`)
  rmSync(pacote, { force: true })
  execFileSync('ditto', ['-c', '-k', '--keepParent', join(saida, 'Disgalm.app'), pacote])
} else {
  pacote = join(dist, `${nome}.tar.gz`)
  execFileSync('tar', ['-czf', pacote, '-C', dist, nome])
}
console.log(pacote)
