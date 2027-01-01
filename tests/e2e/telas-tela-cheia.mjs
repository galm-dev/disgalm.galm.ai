// Switch between two shared screens with real mouse clicks, in the window and in
// fullscreen, with the sharer's camera off and on. Same setup as
// camera-miniatura.mjs (desktop/teste/e2e wrangler dev, PLAYWRIGHT_CORE, CHROME).
//
//   PLAYWRIGHT_CORE=/path/to/node_modules CHROME=/path/to/chrome \
//     node tests/e2e/telas-tela-cheia.mjs http://127.0.0.1:8787 [screenshot-dir]
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire((process.env.PLAYWRIGHT_CORE || process.cwd()).replace(/\/?$/, '/'))
const { chromium } = require('playwright-core')
const ORIGIN = process.argv[2] || 'http://127.0.0.1:8787'
const SHOTS = process.argv[3]
const ROOM = 'telacheia-' + Date.now().toString(36)

// Fake screens: each canvas has its own color and number.
const installFakeMedia = () => {
  localStorage.setItem('disgalm.ruido', 'navegador')
  let count = 0
  navigator.mediaDevices.getDisplayMedia = async () => {
    const n = ++count
    const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 720
    const g = cv.getContext('2d')
    setInterval(() => {
      g.fillStyle = n === 1 ? '#264b8a' : '#8a5a26'; g.fillRect(0, 0, 1280, 720)
      g.fillStyle = '#fff'; g.font = '120px sans-serif'; g.fillText('Tela ' + n, 460, 400)
      g.fillRect(Date.now() / 5 % 1280, 700, 40, 20)
    }, 33)
    return cv.captureStream(30)
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true,
  args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
const failures = []

async function join(name) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 720 } })
  await ctx.addInitScript(installFakeMedia)
  const page = await ctx.newPage()
  page.setDefaultTimeout(20000)
  page.on('pageerror', e => failures.push(`${name}: ${e.message}`))
  await page.route('https://fonts.**', route => route.abort())
  await page.goto(`${ORIGIN}/?sala=${ROOM}&nome=${name}`)
  await page.waitForFunction(() => typeof meuId !== 'undefined' && meuId)
  return page
}

try {
  const sharer = await join('Ana'), viewer = await join('Bia')
  const id = await sharer.evaluate('meuId')
  await sharer.evaluate('adicionarTela()')
  await sharer.evaluate('adicionarTela()')
  await viewer.waitForFunction(id => pessoas.get(id)?.telas.size === 2, id)
  await viewer.evaluate(id => focar(id), id)

  async function checkSwitch(label, screens = [2, 1]) {
    for (const n of screens) {
      const button = viewer.locator('#palco-telas button').nth(n - 1)
      const box = await button.boundingBox()
      const at = [box.x + box.width / 2, box.y + box.height / 2]
      await viewer.mouse.move(at[0] - 200, at[1] + 200)
      await viewer.mouse.move(...at)
      const over = await viewer.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y)
        return el.id || el.textContent
      }, at)
      await viewer.mouse.click(...at)
      const pressed = await button.getAttribute('aria-pressed')
      const ok = pressed === 'true'
      console.log(ok ? 'OK    ' : 'FAILED', `${label}: Tela ${n}`, JSON.stringify({ over }))
      if (!ok) failures.push(`${label}: Tela ${n} click landed on ${over}`)
    }
    if (SHOTS) {
      await viewer.waitForTimeout(600)
      await viewer.screenshot({ path: `${SHOTS}/${label.replace(/\W+/g, '-')}.png` })
    }
  }
  const enterFullscreen = async () => {
    await viewer.evaluate(() => document.getElementById('palco').classList.add('mostrar-capa'))
    await viewer.locator('#b-full').click()
    await viewer.waitForFunction(() => document.fullscreenElement)
  }
  const leaveFullscreen = () => viewer.evaluate(() => document.exitFullscreen())

  await checkSwitch('window')
  await enterFullscreen()
  await checkSwitch('fullscreen')
  await leaveFullscreen()

  await sharer.evaluate('alternarCam()')
  await viewer.waitForFunction(() => !document.getElementById('v-palco-mini').hidden)
  await checkSwitch('window camera')
  await enterFullscreen()
  await checkSwitch('fullscreen camera')

  // Narrow screen: the call bar must not cover the stage controls.
  for (const width of [800, 390]) {
    await viewer.setViewportSize({ width, height: 720 })
    await checkSwitch(`fullscreen camera ${width}`)
    await viewer.locator('#b-full').click({ trial: true })
  }

  // Many screens: the selector grows but stays clear of the call bar.
  for (let i = 0; i < 6; i++) await sharer.evaluate('adicionarTela()')
  await viewer.waitForFunction(id => pessoas.get(id)?.telas.size === 8, id)
  for (const width of [1280, 1024, 390]) {
    await viewer.setViewportSize({ width, height: 720 })
    await checkSwitch(`fullscreen 8 screens ${width}`, [8, 7, 6, 5, 4, 3, 2, 1])
  }

  // The thumbnail still swaps camera and screen.
  await viewer.locator('#v-palco-mini').click()
  assert.equal(await viewer.evaluate('camNoCentro'), true)
  assert.deepEqual(failures, [])
} finally {
  await browser.close()
}
