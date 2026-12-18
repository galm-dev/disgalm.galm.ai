// Camera + screen in the real DOM: thumbnail in tile and stage with decoding
// video for sender, receiver, late joiner and after F5 and WS outage. Same setup
// as tests/e2e/malha.mjs (desktop/teste/e2e wrangler dev and playwright-core
// outside the repo). CHROME points to Chromium outside Mac.
//
//   PLAYWRIGHT_CORE=/path/to/node_modules node tests/e2e/camera-miniatura.mjs [origem] [saida.json]
import { createRequire } from 'module'
import { readdirSync, writeFileSync } from 'fs'
const require = createRequire((process.env.PLAYWRIGHT_CORE || process.cwd()).replace(/\/?$/, '/'))
const { chromium } = require('playwright-core')

const ORIGIN = process.argv[2] || 'http://127.0.0.1:8787'
const SAIDA = process.argv[3] || '/tmp/disgalm-camera-miniatura.json'
const SALA = 'cammini-' + Date.now().toString(36)
const cache = process.env.HOME + '/Library/Caches/ms-playwright/'
const exe = process.env.CHROME || cache + readdirSync(cache).filter(d => d.startsWith('chromium-')).sort().pop() +
  '/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

const espera = ms => new Promise(r => setTimeout(r, ms))
const resultado = { origem: ORIGIN, sala: SALA, passos: [] }
const passo = (nome, ok, dados) => { resultado.passos.push({ nome, ok, dados }); console.log(ok ? 'OK ' : 'FALHOU', nome, JSON.stringify(dados ?? '')) }

// Fake screen: animated canvas. Camera comes from --use-fake-device-for-media-stream.
const installFakeMedia = () => {
  localStorage.setItem('disgalm.ruido', 'navegador')
  navigator.mediaDevices.getDisplayMedia = async () => {
    const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360
    const g = cv.getContext('2d'); let n = 0
    setInterval(() => { g.fillStyle = `hsl(${n++ % 360},80%,50%)`; g.fillRect(0, 0, 640, 360) }, 33)
    return cv.captureStream(30)
  }
}

// What the page shows for a person: tile and, if focused, stage. "vivo" = live
// track, decoded image and new frames reaching the element. "track" is the
// displayed track id, to check screen and camera placement.
const VIEW = id => `(async () => {
  const quadros = el => el?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
  const els = el => [el, el?.srcObject?.getVideoTracks()[0], quadros(el)]
  const t = document.getElementById('t-${id}')
  const todos = { tela: els(t?.querySelector('.v-tela')), cam: els(t?.querySelector('.v-cam')),
    palco: els(document.getElementById('v-palco')), palcoMini: els(document.getElementById('v-palco-mini')) }
  await new Promise(r => setTimeout(r, 700))
  const v = ([el, tr, q0]) => el && { track: tr?.id ?? null, estado: tr?.readyState ?? null, largura: el.videoWidth,
    paused: el.paused, quadros: quadros(el) - q0, semFonte: el.srcObject === null, vivo: tr?.readyState === 'live' && el.videoWidth > 0 && quadros(el) > q0, oculto: el.hidden }
  const r = Object.fromEntries(Object.entries(todos).map(([k, x]) => [k, v(x)]))
  return { foco, focused: foco === '${id}', camNoCentro, tile: t && { tela: r.tela, cam: r.cam, mini: !!t.querySelector('.v-cam.mini') },
    palco: r.palco, palcoMini: r.palcoMini }
})()`

const browser = await chromium.launch({ executablePath: exe, headless: true,
  args: ['--headless=new', '--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })

async function aba(nome) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'] })
  await ctx.addInitScript(installFakeMedia)
  const page = await ctx.newPage()
  const erros = []
  page.on('pageerror', e => erros.push(e.message))
  await page.goto(`${ORIGIN}/?sala=${SALA}&nome=${nome}`)
  await page.waitForFunction(() => typeof meuId !== 'undefined' && meuId, null, { timeout: 30000 })
  return { nome, page, erros, run: code => page.evaluate(code), ver: id => page.evaluate(VIEW(id)) }
}

async function ate(fn, ms = 20000, stepMs = 300) {
  const fim = Date.now() + ms
  let ultimo
  while (Date.now() < fim) { ultimo = await fn(); if (ultimo?.ok) return ultimo; await espera(stepMs) }
  return ultimo
}
const quando = (X, id, cond, ms) => ate(async () => { const v = await X.ver(id); return { ok: cond(v), v } }, ms)

// Tile with large screen and camera in corner; stage with screen and camera thumbnail.
const tileVideo = (v, video) => v.focused
  ? video?.paused && video.estado === 'live' && video.largura > 0 && video.quadros === 0 &&
    [v.palco, v.palcoMini].some(p => p?.vivo && p.track === video.track)
  : video?.vivo && !video.paused
const tileWithMini = v => v.tile?.mini && tileVideo(v, v.tile.tela) && tileVideo(v, v.tile.cam)
// Without swap, tile screen is centered and tile camera is thumbnail; with swap, vice versa.
const stageWithMini = (v, swapped = false) => v.palco?.vivo && v.palcoMini?.vivo && !v.palcoMini.oculto &&
  v.palco.track === (swapped ? v.tile?.cam?.track : v.tile?.tela?.track) &&
  v.palcoMini.track === (swapped ? v.tile?.tela?.track : v.tile?.cam?.track)
const noMiniOnStage = v => v.palco?.vivo && v.palco.track === v.tile?.tela?.track && v.palcoMini?.oculto && v.palcoMini.semFonte

try {
  const A = await aba('Ana'), B = await aba('Bia')
  const idA = await A.run('meuId')

  // Screen first, camera second: local screen preview starts hidden by default
  // while remote viewers receive the live screen + camera immediately.
  await A.run('adicionarTela()')
  await A.run('alternarCam()')
  let r = await quando(A, 'local', v => v.foco === 'local' && v.palco?.semFonte && !v.tile?.tela && v.palcoMini?.vivo)
  passo('Ana (tela e depois câmera): prévia local da tela começa oculta e câmera aparece na miniatura', r.ok, r.v)

  await A.page.locator('#b-mostrar-previa').click()
  r = await quando(A, 'local', v => v.foco === 'local' && tileWithMini(v) && stageWithMini(v))
  passo('Ana habilita a prévia local: tile e palco locais com a câmera na miniatura', r.ok, r.v)

  r = await quando(B, idA, tileWithMini)
  passo('Bia vê o tile de Ana com a tela e a câmera no canto', r.ok, r.v)
  await B.run(`focar('${idA}')`)
  r = await quando(B, idA, v => stageWithMini(v) && tileWithMini(v))
  passo('Bia foca Ana: tela no palco e câmera na miniatura', r.ok, r.v)

  await B.run('focar(null)')
  r = await quando(B, idA, v => !v.foco && tileWithMini(v))
  passo('Na grade, tela e câmera voltam a exibir quadros no tile', r.ok, r.v)
  await B.run(`focar('${idA}')`)

  // Swap on stage and back.
  await B.page.locator('#v-palco-mini').click()
  r = await quando(B, idA, v => v.camNoCentro && stageWithMini(v, true))
  passo('clique na miniatura troca câmera e tela no palco', r.ok, r.v)
  await B.page.locator('#v-palco-mini').click()

  // Camera disabled during screen: no stopped camera on the sender's stage.
  await A.page.locator('#v-palco-mini').click()          // camera centered before turning off
  await A.run('pararCam()')
  r = await quando(A, 'local', v => !v.tile?.mini && noMiniOnStage(v) && !v.camNoCentro)
  passo('Ana desliga a câmera: a tela volta ao centro e a miniatura some', r.ok, r.v)
  r = await quando(B, idA, v => !v.tile?.mini && tileVideo(v, v.tile?.tela) && noMiniOnStage(v))
  passo('Bia: sem câmera de Ana, tile e palco só com a tela', r.ok, r.v)

  await A.run('alternarCam()')
  r = await quando(A, 'local', v => tileWithMini(v) && stageWithMini(v) && !v.camNoCentro)
  passo('Ana religa a câmera: volta à miniatura, não ao centro', r.ok, r.v)
  r = await quando(B, idA, v => tileWithMini(v) && stageWithMini(v))
  passo('Bia vê a câmera de Ana de volta na miniatura', r.ok, r.v)

  // Join late.
  const C = await aba('Caio')
  r = await quando(C, idA, tileWithMini, 30000)
  passo('Caio entra tarde e vê a tela de Ana com a câmera no canto', r.ok, r.v)

  // Sender WebSocket outage: media and thumbnail continue.
  const idBefore = idA
  await A.run('ws.close()')
  await ate(async () => ({ ok: (await A.run('ws?.readyState')) !== 1 }), 5000, 50)
  const volta = await ate(async () => ({ ok: (await A.run('ws?.readyState')) === 1 && (await A.run('meuId')) === idBefore }))
  r = await quando(B, idA, v => tileWithMini(v) && stageWithMini(v))
  passo('queda do WS de Ana: ela volta com o mesmo id e Bia segue com a miniatura', !!volta?.ok && r.ok, { volta, v: r.v })

  // Receiver F5.
  await B.page.reload()
  await B.page.waitForFunction(() => typeof meuId !== 'undefined' && meuId, null, { timeout: 30000 })
  r = await quando(B, idA, tileWithMini, 30000)
  passo('Bia recarrega e vê de novo a tela de Ana com a câmera no canto', r.ok, r.v)

  // Camera alone after stopping screen.
  await A.run('pararTela(telas[0])')
  r = await quando(C, idA, v => !v.tile?.mini && tileVideo(v, v.tile?.cam) && !v.tile?.tela)
  passo('Ana para a tela: Caio vê só a câmera, sem miniatura', r.ok, r.v)

  resultado.erros = Object.fromEntries([A, B, C].map(X => [X.nome, X.erros]))
  passo('sem erro de página', [A, B, C].every(X => !X.erros.length), resultado.erros)
} catch (e) {
  passo('roteiro', false, e.stack)
} finally {
  writeFileSync(SAIDA, JSON.stringify(resultado, null, 1))
  await browser.close()
  process.exitCode = resultado.passos.every(p => p.ok) ? 0 : 1
}
