import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const { entradaDesktop, holdMount, integrarLinux } = createRequire(import.meta.url)('../desktop/linux.js')
const linux = { skip: process.platform !== 'linux' && 'Linux only' }

// Fake nativeImage: the PNG is the requested size as text.
const nativeImage = {
  createFromPath: () => ({ resize: ({ width }) => ({ toPNG: () => Buffer.from(`png ${width}`) }) }),
}

function dados() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'disgalm-xdg-'))
}

test('the .desktop points to the AppImage, uses the theme icon and matches the window by WM class', () => {
  const t = entradaDesktop('/home/x/Applications/Disgalm.AppImage')
  assert.match(t, /^Exec=\/home\/x\/Applications\/Disgalm\.AppImage %U$/m)
  assert.match(t, /^Icon=disgalm$/m)
  assert.match(t, /^StartupWMClass=Disgalm$/m)
})

test('a path with spaces is quoted in Exec', () => {
  assert.match(entradaDesktop('/home/x/Meus Apps/Disgalm.AppImage'), /^Exec="\/home\/x\/Meus Apps\/Disgalm\.AppImage" %U$/m)
})

test('a path with reserved shell characters is quoted in Exec', () => {
  for (const c of '<>~|&;*?#()')
    assert.ok(entradaDesktop(`/home/x/Disgalm${c}1.AppImage`).includes(`\nExec="/home/x/Disgalm${c}1.AppImage" %U\n`), c)
})

test('the AppImage writes the .desktop and 256 and 512 px icons', linux, () => {
  const d = dados()
  integrarLinux({ nativeImage, icone: 'icon.png', appimage: '/a/Disgalm.AppImage', env: { XDG_DATA_HOME: d } })
  assert.match(fs.readFileSync(path.join(d, 'applications', 'disgalm.desktop'), 'utf8'), /Exec=\/a\/Disgalm\.AppImage/)
  for (const px of [256, 512])
    assert.equal(fs.readFileSync(path.join(d, 'icons', 'hicolor', `${px}x${px}`, 'apps', 'disgalm.png'), 'utf8'), `png ${px}`)
})

test('replaces the old icon and does not rewrite identical content', linux, () => {
  const d = dados()
  const png = path.join(d, 'icons', 'hicolor', '256x256', 'apps', 'disgalm.png')
  fs.mkdirSync(path.dirname(png), { recursive: true })
  fs.writeFileSync(png, 'ícone do Electron')
  const opcoes = { nativeImage, icone: 'icon.png', appimage: '/a/Disgalm.AppImage', env: { XDG_DATA_HOME: d } }
  integrarLinux(opcoes)
  assert.equal(fs.readFileSync(png, 'utf8'), 'png 256')
  const antes = fs.statSync(png).mtimeMs
  integrarLinux(opcoes)
  assert.equal(fs.statSync(png).mtimeMs, antes)
})

test('outside AppImage (dev) writes nothing', linux, () => {
  const d = dados()
  integrarLinux({ nativeImage, icone: 'icon.png', appimage: '', env: { XDG_DATA_HOME: d } })
  assert.deepEqual(fs.readdirSync(d), [])
})

test('the mount is held until its last process ends, even after main exits', linux, async t => {
  const mount = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), '.mount_test-'))
  fs.copyFileSync('/bin/sleep', path.join(mount, 'sleep'))
  const child = spawn(path.join(mount, 'sleep'), ['60'])
  t.after(() => { child.kill(); fs.rmSync(mount, { recursive: true }) })
  await once(child, 'spawn')
  const shell = holdMount(mount)
  shell.ref() // the app does not wait for the shell; the test does
  shell.stdin.end() // main exited
  const exit = once(shell, 'exit')
  assert.equal(await Promise.race([exit, new Promise(r => setTimeout(r, 1000, 'held'))]), 'held')
  child.kill()
  assert.deepEqual(await exit, [0, null])
})

test('outside a mounted AppImage (dev) holds nothing', linux, () => {
  assert.equal(holdMount(), undefined)
})
