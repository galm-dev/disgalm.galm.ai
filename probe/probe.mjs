import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(process.cwd() + '/probe/')
const { chromium } = require('playwright-core')
const ORIGIN = 'http://127.0.0.1:8787', ROOM = 'mac-' + Date.now().toString(36)
mkdirSync('probe/out', { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const mouse = (...a) => execFileSync('probe/mouse', a.map(String))
const shot = n => { try { execFileSync('screencapture', ['-x', `probe/out/${n}.png`]) } catch (e) { console.log('shot', e.message) } }
const fake = `localStorage.setItem('disgalm.ruido','navegador');{let c=0;
navigator.mediaDevices.getUserMedia=async()=>new AudioContext().createMediaStreamDestination().stream;
navigator.mediaDevices.getDisplayMedia=async()=>{const n=++c,v=document.createElement('canvas');v.width=1280;v.height=720;const g=v.getContext('2d');
setInterval(()=>{g.fillStyle=n===1?'#264b8a':'#8a5a26';g.fillRect(0,0,1280,720);g.fillStyle='#fff';g.font='120px sans-serif';g.fillText('Tela '+n,460,400);g.fillRect(Date.now()/5%1280,700,40,20)},33);return v.captureStream(30)}}`
const until = async (f, what) => { for (let i = 0; i < 60; i++) { try { const v = await f(); if (v) return v } catch {} await sleep(500) } throw new Error('timeout ' + what) }
const log = openSync('probe/out/app.log', 'w')
const app = spawn('desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
  ['desktop', `${ORIGIN}/?sala=${ROOM}&nome=Bia`, '--remote-debugging-port=9333'],
  { env: { ...process.env, DISGALM_URL: ORIGIN, DISGALM_UI_LOCAL: '0' }, stdio: ['ignore', log, log] })
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] })
try {
  const sharer = await browser.newPage()
  await sharer.addInitScript(fake)
  await sharer.goto(`${ORIGIN}/?sala=${ROOM}&nome=Ana`)
  await sharer.waitForFunction(() => typeof meuId !== 'undefined' && meuId)
  const id = await sharer.evaluate('meuId')
  await sharer.evaluate('adicionarTela()'); await sharer.evaluate('adicionarTela()')
  const target = await until(async () => (await (await fetch('http://127.0.0.1:9333/json')).json()).find(t => t.type === 'page' && t.url.startsWith(ORIGIN)), 'app page')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(r => ws.onopen = r)
  let n = 0; const wait = new Map()
  ws.onmessage = e => { const m = JSON.parse(e.data); wait.get(m.id)?.(m); wait.delete(m.id) }
  const cdp = (method, params = {}) => new Promise(r => { wait.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const run = async expression => { const m = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (m.result.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails)); return m.result.result.value }
  await cdp('Page.enable'); await cdp('Page.addScriptToEvaluateOnNewDocument', { source: fake }); await cdp('Page.reload')
  await until(() => run(`typeof pessoas !== 'undefined' && pessoas.get('${id}')?.telas.size === 2`), 'two screens')
  await run(`focar('${id}'); window.hits = []; addEventListener('pointerdown', e => hits.push([e.clientX, e.clientY, e.target.id || e.target.textContent]), true)`)
  const pill = k => run(`(()=>{const r=document.querySelectorAll('#palco-telas button')[${k}].getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,top:r.top,bottom:r.bottom,sx:screenX,sy:screenY,ih:innerHeight,sh:screen.height}})()`)
  const at = async (x, y) => { await run('hits.length = 0'); mouse('click', x, y); await sleep(250); return run('JSON.stringify(hits)') }
  async function pills(label) {
    for (const k of [1, 0]) {
      const p = await pill(k)
      mouse('move', p.sx + p.x - 150, p.sy + p.y + 250); await sleep(300)
      const hit = await at(p.sx + p.x, p.sy + p.y)
      const ok = await run(`document.querySelectorAll('#palco-telas button')[${k}].getAttribute('aria-pressed')`)
      console.log(label, 'Tela', k + 1, 'pressed=' + ok, 'hit=' + hit, JSON.stringify(p))
    }
    shot(label)
  }
  await sleep(1500)
  await pills('window')
  await run(`document.getElementById('area-sala').requestFullscreen()`)
  await sleep(4000)
  await pills('fullscreen')
  const p = await pill(1)
  async function sweep(label) {
    for (const y of [60, 50, 44, 40, 36, 33, 31, 29, 27, 24, 20, 15, 10, 5, 1]) {
      mouse('move', p.x - 150, 400); await sleep(500)
      console.log(label, 'y=' + y, await at(p.sx + p.x, y))
    }
  }
  await sweep('sweep')
  // Reach the top edge first: macOS slides its menu and title bars down.
  mouse('move', p.x, 300); mouse('move', p.x, 0); await sleep(1500); shot('edge')
  for (const y of [5, 20, 29, 36, 44, 50, 60, 70]) console.log('after-edge y=' + y, await at(p.sx + p.x, y))
  shot('after-edge')
} finally { await browser.close(); app.kill('SIGKILL') }
process.exit(0)
