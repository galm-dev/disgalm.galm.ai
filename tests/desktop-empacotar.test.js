import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

const DESKTOP = path.join(import.meta.dirname, '..', 'desktop')

// Relative requires reachable from a file. The native module is built per
// platform and has its own check in empacotar.mjs.
function modulesFrom(file, seen = new Set()) {
  if (seen.has(file)) return seen
  seen.add(file)
  for (const [, id] of fs.readFileSync(file, 'utf8').matchAll(/require\('(\.[^']+)'\)/g))
    if (!id.endsWith('.node')) modulesFrom(path.join(path.dirname(file), id), seen)
  return seen
}

const LINUX_ONLY = { skip: process.platform !== 'linux' && 'Linux only' }

// Copy of desktop/ in a temporary folder, with an empty public/ and no Electron.
function desktopCopy(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disgalm-pkg-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const desktop = path.join(root, 'desktop')
  fs.cpSync(DESKTOP, desktop, { recursive: true,
    filter: f => !['node_modules', 'dist'].includes(path.relative(DESKTOP, f)) })
  fs.mkdirSync(path.join(root, 'public'))
  return { root, desktop, electron: path.join(desktop, 'node_modules', 'electron', 'dist') }
}

test('the test package has every file the app loads', LINUX_ONLY, t => {
  const { desktop, electron } = desktopCopy(t)
  fs.mkdirSync(path.join(electron, 'resources'), { recursive: true })
  fs.writeFileSync(path.join(electron, 'electron'), '')

  execFileSync(process.execPath, ['empacotar.mjs'], { cwd: desktop })

  const app = path.join(desktop, 'dist', `Disgalm-linux-${process.arch}`, 'resources', 'app')
  const needed = ['main.js', 'captura.js'].flatMap(f => [...modulesFrom(path.join(desktop, f))])
    .concat(['preload.js', 'renderer/seletor.js', 'build/icon.png'].map(f => path.join(desktop, f)))
    .map(f => path.relative(desktop, f))
  assert.deepEqual(needed.filter(f => !fs.existsSync(path.join(app, f))), [])
})

// Runs the Mac branch on Linux: stand-ins replace the Mac tools, and plutil's
// appends "key=text" to the Info.plist it receives.
test('the Mac test package asks for permissions with the release texts', LINUX_ONLY, t => {
  const { root, desktop, electron } = desktopCopy(t)
  const contents = path.join(electron, 'Electron.app', 'Contents')
  fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true })
  fs.writeFileSync(path.join(contents, 'Info.plist'), '')
  const native = path.join(desktop, 'native', 'build', 'Release')
  fs.mkdirSync(native, { recursive: true })
  fs.writeFileSync(path.join(native, 'loopback.node'), '')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  tool('plutil', `[ "$1 $3" = '-replace -string' ] && [ -f "$5" ] && printf '%s=%s\\n' "$2" "$4" >> "$5"`)
  tool('codesign', 'exit 0')
  tool('ditto', 'exit 0')
  const mac = path.join(root, 'mac.cjs')
  fs.writeFileSync(mac, "Object.defineProperty(process, 'platform', { value: 'darwin' })")

  execFileSync(process.execPath, ['--require', mac, 'empacotar.mjs'],
    { cwd: desktop, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })

  const plist = path.join(desktop, 'dist', `Disgalm-mac-${process.arch}`, 'Disgalm.app', 'Contents', 'Info.plist')
  const written = fs.readFileSync(plist, 'utf8').split('\n').filter(l => l.startsWith('NS'))
  const { extendInfo } = createRequire(import.meta.url)('../desktop/electron-builder.config.cjs').mac
  assert.ok(extendInfo.NSAudioCaptureUsageDescription)
  assert.deepEqual(written, Object.entries(extendInfo).map(([key, text]) => `${key}=${text}`))
})

// Disgalm.exe counts as packaged for Electron, in the test package too.
test('without a release feed, the Windows package opens without the updater', t => {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), 'disgalm-resources-'))
  t.after(() => fs.rmSync(resourcesPath, { recursive: true }))
  const script = path.join(DESKTOP, 'atualizacao.js')
  const require = createRequire(script)
  const app = { isPackaged: true, getVersion: () => '0.5.0', getPath: () => resourcesPath }
  const module = {}
  let loaded = 0
  runInNewContext(fs.readFileSync(script, 'utf8'), {
    module, process: { platform: 'win32', env: {}, resourcesPath }, setTimeout() {}, setInterval() {},
    require: id => {
      if (id === 'electron') return { app }
      if (id !== 'electron-updater') return require(id)
      loaded++
      return { autoUpdater: { on() {} } }
    },
  })
  assert.equal(module.exports.criarAtualizacao({}).estado.suportado, false)
  assert.equal(loaded, 0)
  fs.writeFileSync(path.join(resourcesPath, 'app-update.yml'), 'provider: github')
  assert.equal(module.exports.criarAtualizacao({}).estado.suportado, true)
  assert.equal(loaded, 1)
})
