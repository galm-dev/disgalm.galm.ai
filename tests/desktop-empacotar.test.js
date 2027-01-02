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

test('the test package has every file the app loads', { skip: process.platform !== 'linux' && 'Linux only' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disgalm-pkg-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const desktop = path.join(root, 'desktop')
  fs.cpSync(DESKTOP, desktop, { recursive: true,
    filter: f => !['node_modules', 'dist'].includes(path.relative(DESKTOP, f)) })
  fs.mkdirSync(path.join(root, 'public'))
  const electron = path.join(desktop, 'node_modules', 'electron', 'dist')
  fs.mkdirSync(path.join(electron, 'resources'), { recursive: true })
  fs.writeFileSync(path.join(electron, 'electron'), '')

  execFileSync(process.execPath, ['empacotar.mjs'], { cwd: desktop })

  const app = path.join(desktop, 'dist', `Disgalm-linux-${process.arch}`, 'resources', 'app')
  const needed = ['main.js', 'captura.js'].flatMap(f => [...modulesFrom(path.join(desktop, f))])
    .concat(['preload.js', 'renderer/seletor.js', 'build/icon.png'].map(f => path.join(desktop, f)))
    .map(f => path.relative(desktop, f))
  assert.deepEqual(needed.filter(f => !fs.existsSync(path.join(app, f))), [])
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
