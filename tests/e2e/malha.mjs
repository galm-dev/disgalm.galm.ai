// Mesh regression (tests/transporte.md): 3–4 headless Chromium tabs in a local
// room with production Sala and fixed-member login. Outside `node --test`: needs
// desktop/teste/e2e wrangler dev running and playwright-core installed outside
// the repo (the project has no dependencies).
//
//   node worker/node_modules/wrangler/bin/wrangler.js dev -c desktop/teste/e2e/wrangler.toml \
//     --ip 127.0.0.1 --port 8787 --persist-to /tmp/disgalm-e2e-persist
//   PLAYWRIGHT_CORE=/path/to/node_modules node tests/e2e/malha.mjs [origem] [saida.json]
import { createRequire } from 'module'
import { readdirSync, writeFileSync } from 'fs'
const require = createRequire((process.env.PLAYWRIGHT_CORE || process.cwd()).replace(/\/?$/, '/'))
const { chromium } = require('playwright-core')

const ORIGIN = process.argv[2] || 'http://127.0.0.1:8787'
const SAIDA = process.argv[3] || '/tmp/disgalm-malha.json'
const SALA = 'fase0-' + Date.now().toString(36)
// Chromium downloaded by Playwright on Mac; CHROME selects another.
const cache = process.env.HOME + '/Library/Caches/ms-playwright/'
const exe = process.env.CHROME || cache + readdirSync(cache).filter(d => d.startsWith('chromium-')).sort().pop() +
  '/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

const espera = ms => new Promise(r => setTimeout(r, ms))
const resultado = { origem: ORIGIN, sala: SALA, passos: [] }
const passo = (nome, ok, dados) => { resultado.passos.push({ nome, ok, dados }); console.log(ok ? 'OK ' : 'FALHOU', nome, JSON.stringify(dados ?? '')) }

// Fake screen: animated canvas; stereo system audio with distinct L/R tones.
const installFakeMedia = () => {
  // Headless without gesture: the noise worklet is not under test.
  localStorage.setItem('disgalm.ruido', 'navegador')
  navigator.mediaDevices.getDisplayMedia = async c => {
    const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360
    const g = cv.getContext('2d'); let n = 0
    setInterval(() => { g.fillStyle = `hsl(${n++ % 360},80%,50%)`; g.fillRect(0, 0, 640, 360) }, 33)
    const s = cv.captureStream(30)
    if (c?.audio) {
      const ac = new AudioContext(), d = ac.createMediaStreamDestination(), m = ac.createChannelMerger(2)
      const l = ac.createOscillator(), r = ac.createOscillator(); l.frequency.value = 440; r.frequency.value = 660
      l.connect(m, 0, 0); r.connect(m, 0, 1); m.connect(d); l.start(); r.start()
      s.addTrack(d.stream.getAudioTracks()[0])
    }
    return s
  }
}

// Reads that work in the new code (pessoas) and base code (pares).
const READ = `(() => {
  const gente = typeof pessoas !== 'undefined' ? pessoas : pares
  return {
    eu: meuId,
    pares: [...pares].map(([id, p]) => ({ id, conexao: p.pc.connectionState, polite: p.polite, canal: p.canal?.readyState })),
    pessoas: [...gente].map(([id, p]) => ({ id, nome: p.nome,
      telas: p.telas.size, telasVivas: [...p.telas.values()].filter(s => s.getVideoTracks().some(t => t.readyState === 'live')).length,
      cam: p.cam.getVideoTracks().length,
      audios: [...p.audios.values()].map(a => a.tipo).sort(),
      volumes: [...p.audios.values()].map(a => [a.tipo, a.el.volume]),
      fontes: (p.estado?.fontes || []).map(f => [f.tipo, f.geracao, f.tela || null]),
      compartilhando: !!p.estado?.compartilhando })),
    telas: telas.length, cam: !!camStream, mic: !!micStream,
    fontesLocais: typeof fontes !== 'undefined' ? fontes.lista().map(f => [f.id, f.tipo, f.geracao, f.dono]) : null,
    eventos: filaTelemetria.map(e => e.evento),
  }
})()`

const browser = await chromium.launch({ executablePath: exe, headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })

async function aba(nome) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'] })
  await ctx.addInitScript(installFakeMedia)
  const page = await ctx.newPage()
  const erros = []
  const enviados = []
  page.on('request', r => { if (r.url().includes('/telemetria')) try { enviados.push(...JSON.parse(r.postData()).eventos.map(e => e.evento)) } catch {} })
  page.on('pageerror', e => erros.push(e.message))
  await page.goto(`${ORIGIN}/?sala=${SALA}&nome=${nome}`)
  await page.waitForFunction(() => typeof meuId !== 'undefined' && meuId, null, { timeout: 30000 })
  return { nome, ctx, page, erros, enviados, ler: () => page.evaluate(READ), run: code => page.evaluate(code) }
}

async function ate(fn, ms = 20000, stepMs = 300) {
  const fim = Date.now() + ms
  let ultimo
  while (Date.now() < fim) { ultimo = await fn(); if (ultimo?.ok) return ultimo; await espera(stepMs) }
  return ultimo
}

const connected = async (abas, n) => ate(async () => {
  const ls = await Promise.all(abas.map(a => a.ler()))
  return { ok: ls.every(l => l.pares.length === n && l.pares.every(p => p.conexao === 'connected')), estados: ls.map(l => l.pares.map(p => p.conexao)) }
})

// Sender side: each transceiver with mid (null = never negotiated).
const transceivers = (X, para) => X.run(`(() => { const p = pares.get('${para}'); return { polite: p.polite, remota: !!p.pc.remoteDescription,
  sinal: p.pc.signalingState, t: p.pc.getTransceivers().map(t => [t.mid, t.sender.track?.kind ?? null, t.currentDirection]) } })()`)

// Stuck renegotiation left the sharer in have-local-offer with video lacking a
// mid: screen never reached late joiners or reloads.
const negotiated = t => t.sinal === 'stable' && t.t.every(([mid, kind]) => kind !== 'video' || mid !== null)
// Even with screen live at the receiver, renegotiation may still be in progress.
const negotiatedWith = (X, para) => ate(async () => { const t = await transceivers(X, para); return { ok: negotiated(t), t } })
const quadros = (X, de) => X.run(`(async () => [...(await pares.get('${de}').pc.getStats()).values()]
  .filter(s => s.type === 'inbound-rtp' && s.kind === 'video').reduce((n, s) => n + (s.framesDecoded || 0), 0))()`)
const framesGrow = async (X, de) => { const q0 = await quadros(X, de); await espera(1500); const q1 = await quadros(X, de); return { ok: q1 > q0, q0, q1 } }

const seen = async (quem, de, cond, ms) => ate(async () => {
  const l = await quem.ler()
  const p = l.pessoas.find(p => p.id === de)
  return { ok: !!p && cond(p), p }
})

try {
  const A = await aba('Ana'), B = await aba('Bia'), C = await aba('Caio')
  const idA = (await A.ler()).eu
  passo('3 abas conectadas em malha', ...Object.values(await connected([A, B, C], 2)).slice(0, 1), (await connected([A, B, C], 2)).estados)
  const lB = await B.ler()
  passo('canal de telemetria aberto e papéis simétricos', lB.pares.every(p => p.canal === 'open'), lB.pares)

  // screen + camera + voice + audio
  await A.run('adicionarTela()')
  await A.run('alternarCam()')
  for (const X of [B, C]) {
    const r = await seen(X, idA, p => p.telasVivas === 1 && p.cam === 1 && p.audios.includes('tela') && p.audios.includes('voz'))
    passo(`${X.nome} recebe tela, câmera, voz e som de Ana`, r.ok, r.p)
  }
  // Base has no source registry: this step applies only to the new mesh.
  const locais = (await A.ler()).fontesLocais
  const screenOf = tipo => locais?.find(f => f[1] === tipo)?.[0].split('/')[0]
  passo('Ana: fontes com tipo, dono e a mesma tela no vídeo e no áudio', !locais ||
    (screenOf('tela-video') === screenOf('tela-audio') && locais.every(f => f[3] === idA)), locais)

  // separate volumes
  await B.run(`(() => { const g = typeof pessoas !== 'undefined' ? pessoas : pares; const p = g.get('${idA}'); p.volumes.tela = 0.25; aplicarVolumes('${idA}') })()`)
  const vol = (await B.ler()).pessoas.find(p => p.id === idA).volumes
  passo('volume de tela separado do de voz', vol.some(([t, v]) => t === 'tela' && v === 0.25) && vol.some(([t, v]) => t === 'voz' && v === 1), vol)

  // deafen: silence voice; screen keeps its volume, even if adjusted mid-call
  const ouvir = () => B.run(`(() => { const p = pessoas.get('${idA}'); return { surdo, mic: micStream?.getAudioTracks()[0]?.enabled,
    audios: [...p.audios.values()].map(a => [a.tipo, a.el.volume, a.el.muted, a.el.paused, !!a.el.srcObject]) } })()`)
  const tocando = o => o.audios.every(([, , muted, paused, src]) => !muted && !paused && src)
  await B.page.locator('#b-surdo').click()
  let o = await ouvir()
  passo('surdo cala a voz e mantém a tela no volume dela', o.surdo && o.mic === false && tocando(o) &&
    o.audios.some(([t, v]) => t === 'voz' && v === 0) && o.audios.some(([t, v]) => t === 'tela' && v === 0.25), o)
  await B.run(`(() => { const p = pessoas.get('${idA}'); p.volumes.tela = 0.4; aplicarVolumes('${idA}') })()`)
  o = await ouvir()
  passo('volume de tela mudado no surdo vale na hora', o.audios.some(([t, v]) => t === 'tela' && v === 0.4) &&
    o.audios.some(([t, v]) => t === 'voz' && v === 0), o)
  await B.page.locator('#b-surdo').click()
  o = await ouvir()
  passo('sair do surdo devolve a voz e o mic', !o.surdo && o.mic === true && tocando(o) &&
    o.audios.some(([t, v]) => t === 'voz' && v === 1) && o.audios.some(([t, v]) => t === 'tela' && v === 0.4), o)

  // multiple screens
  await A.run('adicionarTela()')
  let r = await seen(B, idA, p => p.telasVivas === 2)
  passo('segunda tela chega como outra tela', r.ok, r.p)

  // recapture (first screen)
  await espera(2000)
  const measure = () => B.run(`(async () => { const p = pares.get('${idA}'); return { transceivers: p.pc.getTransceivers().length, sdp: p.pc.remoteDescription?.sdp.length,
    quadros: [...(await p.pc.getStats()).values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'video').map(s => s.framesDecoded) } })()`)
  const antes = await measure()
  await A.run('recapturar()')
  await espera(2500)
  const depois = await measure()
  r = await seen(B, idA, p => p.telasVivas === 2 && p.audios.includes('tela'))
  passo('recaptura mantém as duas telas e o som, sem renegociar', r.ok && depois.transceivers === antes.transceivers &&
    depois.sdp === antes.sdp && depois.quadros.every((q, i) => q > antes.quadros[i]), { antes, depois, p: r.p })

  // stop source
  await A.run('pararTela(telas[0])')
  // Only the first screen carries audio: when stopped, its <audio> is removed rather than becoming voice.
  r = await seen(B, idA, p => p.telasVivas === 1 && p.audios.join() === 'voz')
  passo('parar a primeira tela deixa uma, e o som dela sai', r.ok, r.p)
  await A.run('pararCam()')
  r = await seen(B, idA, p => p.cam === 0)
  passo('parar câmera tira a câmera', r.ok, r.p)
  const ciclos = []
  for (let i = 0; i < 3; i++) {
    await A.run('adicionarTela()')
    const liga = await seen(B, idA, p => p.telasVivas === 2 && p.audios.join() === 'tela,voz')
    await A.run('pararTela(telas.at(-1))')
    const desliga = await seen(B, idA, p => p.telasVivas === 1 && p.audios.join() === 'voz')
    ciclos.push([liga.ok, desliga.ok, desliga.p?.audios])
  }
  passo('ligar e parar a tela com som 3 vezes não acumula áudio', ciclos.every(([l, d]) => l && d), ciclos)

  // late join
  const D = await aba('Davi')
  passo('4 abas conectadas', (await connected([A, B, C, D], 3)).ok, (await connected([A, B, C, D], 3)).estados)
  r = await seen(D, idA, p => p.telasVivas === 1 && p.audios.includes('voz'))
  const idD = (await D.ler()).eu
  let n = await negotiatedWith(A, idD), q = await framesGrow(D, idA)
  passo('quem entra tarde recebe a tela e a voz de quem já compartilhava', r.ok && n.ok && q.ok, { p: r.p, AparaD: n.t, quadros: q })

  // offer collision: B and C enable cameras at the same time
  await Promise.all([B.run('alternarCam()'), C.run('alternarCam()')])
  const idB = (await B.ler()).eu, idC = (await C.ler()).eu
  const rb = await seen(C, idB, p => p.cam === 1), rc = await seen(B, idC, p => p.cam === 1)
  passo('câmeras ligadas ao mesmo tempo chegam dos dois lados', rb.ok && rc.ok, { CvêB: rb.p, BvêC: rc.p })
  const conflicts = (await Promise.all([B, C].map(X => X.run("filaTelemetria.filter(e => ['oferta_ignorada', 'sinal_erro', 'negociacao_erro'].includes(e.evento)).map(e => e.evento)"))))
  passo('eventos de colisão (informativo)', true, conflicts)

  // WebSocket outage: resume with same id and preserved media
  const pcBefore = await C.run(`pares.get('${idA}').pc.connectionState`)
  await C.run('ws.close()')
  const ret = await ate(async () => {
    const l = await C.ler()
    return { ok: l.eu === (await C.run('meuId')) && (await C.run("ws?.readyState")) === 1, eu: l.eu }
  })
  const idCdepois = await C.run('meuId')
  r = await seen(C, idA, p => p.telasVivas === 1)
  passo('queda do WS: volta com o mesmo id e mantém a mídia', ret.ok && idCdepois === idC && r.ok && pcBefore === 'connected', { idC, idCdepois, p: r.p })

  // B reloads with the camera on and voices off. Only audio choices persist.
  await B.page.locator('#b-surdo').click()
  await B.page.reload()
  await B.page.waitForFunction(() => typeof meuId !== 'undefined' && meuId, null, { timeout: 30000 })
  passo('depois do F5 todos voltam a se conectar', (await connected([A, B, C, D], 3)).ok, (await connected([A, B, C, D], 3)).estados)
  r = await seen(B, idA, p => p.telasVivas === 1 && p.audios.includes('voz'))
  o = await ouvir()
  passo('F5 mantém vozes e microfone silenciados e inicia com câmera desligada',
    o.surdo && o.mic === false && o.audios.some(([t, v]) => t === 'voz' && v === 0) && !(await B.ler()).cam, o)
  await B.page.locator('#b-surdo').click()
  o = await ouvir()
  passo('reativar as vozes depois do F5 devolve o microfone', !o.surdo && o.mic === true, o)
  n = await negotiatedWith(A, (await B.ler()).eu); q = await framesGrow(B, idA)
  passo('quem recarregou recebe a tela de Ana de novo', r.ok && n.ok && q.ok, { p: r.p, AparaB: n.t, quadros: q })

  // departure
  await D.page.close()
  const saiu = await ate(async () => { const l = await A.ler(); return { ok: l.pares.length === 2 && l.pessoas.length === 2, n: l.pares.length } })
  passo('quem fecha a aba sai dos outros', saiu.ok, saiu)

  await espera(11000)                         // the batch is sent every 10 s
  const ev = [...A.enviados, ...await A.run('filaTelemetria.map(e => e.evento)')]
  passo('telemetria registrou os eventos da malha', ['par_criado', 'ice', 'conexao', 'track', 'video_classificado'].every(e => ev.includes(e)), [...new Set(ev)])
  resultado.erros = Object.fromEntries([A, B, C].map(X => [X.nome, X.erros]))
  passo('sem erro de página', [A, B, C].every(X => !X.erros.length), resultado.erros)
} catch (e) {
  passo('roteiro', false, e.stack)
} finally {
  writeFileSync(SAIDA, JSON.stringify(resultado, null, 1))
  await browser.close()
}
