// Run against desktop/teste/e2e/wrangler.toml with PLAYWRIGHT_CORE and CHROME
// as in camera-miniatura.mjs. Pass the mock origin explicitly.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire((process.env.PLAYWRIGHT_CORE || process.cwd()).replace(/\/?$/, '/'))
const { chromium } = require('playwright-core')
const url = new URL('/?sala=tema-teste', process.argv[2])
const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } })
  page.setDefaultTimeout(5000)
  await page.route('https://fonts.**', route => route.abort())
  const control = page.getByRole('switch', { name: 'Tema claro' })
  async function checkTheme(light) {
    assert.equal(await control.isChecked(), light)
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
      light ? 'light' : 'dark')
  }

  // Hold login until the next navigation so the entry switch stays visible.
  const holdLogin = () => page.route('**/auth.js', route => route.fulfill({
    contentType: 'text/javascript', body: 'window.disgalmAuth = {ready: new Promise(() => {})}',
  }), { times: 1 })
  await holdLogin()
  await page.goto(url.href)
  await checkTheme(false)
  await control.press('Space')
  await checkTheme(true)
  await page.reload()
  await page.getByRole('button', { name: 'Ajustes da chamada' }).click()
  await checkTheme(true)
  await control.click()
  await checkTheme(false)
  assert.equal(await page.evaluate(() => localStorage.getItem('disgalm.tema')), 'escuro')

  await holdLogin()
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('Unavailable') } })
  })
  await page.reload()
  await checkTheme(false)
  await control.press('Space')
  await checkTheme(true)
} finally {
  await browser.close()
}
