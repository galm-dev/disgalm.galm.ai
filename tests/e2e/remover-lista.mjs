// "Remover da lista" in the room sidebar (3cea9fa): headless Chromium against
// desktop/teste/e2e wrangler dev (production Sala, fixed-member login). Guest:
// same origin, with /auth.js replaced only in that tab by an invitation stub.
// Outside `node --test`, like tests/e2e/malha.mjs.
//
//   node worker/node_modules/wrangler/bin/wrangler.js dev -c desktop/teste/e2e/wrangler.toml \
//     --ip 127.0.0.1 --port 8787 --persist-to /tmp/disgalm-e2e-persist
//   PLAYWRIGHT_CORE=/path/to/node_modules node tests/e2e/remover-lista.mjs [origem] [saida.json]
import { createRequire } from 'module'
import { readdirSync, writeFileSync } from 'fs'
const require = createRequire((process.env.PLAYWRIGHT_CORE || process.cwd()).replace(/\/?$/, '/'))
const { chromium } = require('playwright-core')

const ORIGIN = process.argv[2] || 'http://127.0.0.1:8787'
const SAIDA = process.argv[3] || '/tmp/disgalm-remover-lista.json'
const suffix = Date.now().toString(36)
const ALPHA = 'alfa-' + suffix, BETA = 'beta-' + suffix
const cache = process.env.HOME + '/Library/Caches/ms-playwright/'
const exe = process.env.CHROME || cache + readdirSync(cache).filter(d => d.startsWith('chromium-')).sort().pop() +
  '/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

const resultado = { origem: ORIGIN, salas: [ALPHA, BETA], passos: [] }
const passo = (nome, ok, dados) => { resultado.passos.push({ nome, ok, dados }); console.log(ok ? 'OK ' : 'FALHOU', nome, JSON.stringify(dados ?? '')) }

// Same interface as public/auth.js for a guest with an existing room session.
const AUTH_GUEST = sala => `window.disgalmAuth = {
  ready: Promise.resolve(), login() {}, logout: async () => {}, accessToken: async () => null,
  currentToken: () => null, isGuest: r => r === ${JSON.stringify(sala)}, member: () => false,
  guestInvite: () => ${JSON.stringify(sala)}, account: async () => null,
}
// As auth.js showStatus: an accepted invitation shows the name form.
document.addEventListener('DOMContentLoaded', () => { document.getElementById('guest-entry').hidden = false })`

// Seed the list only on initial context load: reload must read what the page
// saved, not the seed.
const seedStorage = ([salas, ultima]) => {
  localStorage.setItem('disgalm.ruido', 'navegador')
  if (localStorage.getItem('e2e.semeado')) return
  localStorage.setItem('e2e.semeado', '1')
  localStorage.setItem('disgalm.salas', JSON.stringify(salas))
  localStorage.setItem('disgalm.ultima', ultima)
}

const READ = `(() => ({
  ativa: sala?.cod ?? null,
  conectado: !!meuId,
  salas: JSON.parse(localStorage.getItem('disgalm.salas') || 'null'),
  ultima: localStorage.getItem('disgalm.ultima'),
  canais: [...document.querySelectorAll('#channels > *')].filter(e => !e.matches('.people')).map(e => ({
    sala: e.matches('.ativa') ? e.querySelector('strong').textContent : e.querySelector('[data-sala]')?.dataset.sala,
    ativa: e.matches('.ativa'),
    remover: !!e.querySelector('.channel-remove'),
  })),
  botoesRemover: document.querySelectorAll('.channel-remove').length,
}))()`

const browser = await chromium.launch({ executablePath: exe, headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })

async function aba(seed, authStub) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'] })
  await ctx.addInitScript(seedStorage, seed)
  if (authStub) await ctx.route('**/auth.js', r => r.fulfill({ contentType: 'text/javascript', body: authStub }))
  const page = await ctx.newPage()
  // Every HTTP request and sent WebSocket frame, for the network criterion.
  const rede = []
  page.on('request', r => rede.push({ t: Date.now(), metodo: r.method(), url: r.url() }))
  page.on('websocket', ws => ws.on('framesent', f => rede.push({ t: Date.now(), metodo: 'WS', url: ws.url(), dado: String(f.payload).slice(0, 200) })))
  const erros = []
  page.on('pageerror', e => erros.push(e.message))
  return { ctx, page, rede, erros, ler: () => page.evaluate(READ) }
}

const naSala = (X, cod) => X.page.waitForFunction(c => sala?.cod === c && meuId, cod, { timeout: 30000 })

// Click remove and return network output from the click through 1.5 s later.
async function remover(X, cod) {
  const t0 = Date.now()
  await X.page.click(`[data-esquecer="${cod}"]`)
  await X.page.waitForTimeout(1500)
  return X.rede.filter(r => r.t >= t0)
}
// Telemetry and signaling round trips delete nothing; count the rest.
const suspects = rs => rs.filter(r => r.metodo === 'DELETE' || /remov|esquec|delet|forget/i.test(r.url + (r.dado || '')))

try {
  // ---------- member ----------
  const M = await aba([['galm', ALPHA, BETA], ALPHA])
  await M.page.goto(`${ORIGIN}/?sala=${ALPHA}&nome=Ana`)
  await naSala(M, ALPHA)
  let l = await M.ler()
  passo('1. membro: botão só nas salas não ativas', await M.page.evaluate('disgalmAuth.member()') &&
    l.canais.length >= 3 && l.canais.every(c => c.remover === !c.ativa) && l.canais.filter(c => c.ativa).length === 1, l)

  const r1 = await remover(M, BETA)
  l = await M.ler()
  passo('3a. remover sala não ativa tira da lista; ponteiro (outra sala) fica', !l.salas.includes(BETA) &&
    !l.canais.some(c => c.sala === BETA) && l.ultima === ALPHA && l.ativa === ALPHA, l)

  // Outside a room, the last room becomes a normal item with a button again.
  await M.page.click('#b-sair')
  await M.page.waitForFunction(() => !sala)
  l = await M.ler()
  passo('1b. fora da sala: a última sala ganha o botão', l.ativa === null && l.ultima === ALPHA &&
    l.canais.find(c => c.sala === ALPHA)?.remover === true, l)
  const r2 = await remover(M, ALPHA)
  l = await M.ler()
  passo('3b. remover a última sala limpa o ponteiro', !l.salas.includes(ALPHA) && l.ultima === null &&
    !l.canais.some(c => c.sala === ALPHA), l)

  const beforeReload = M.rede.length
  await M.page.goto(`${ORIGIN}/?nome=Ana`)
  await naSala(M, 'galm')
  l = await M.ler()
  passo('3c. depois de recarregar a remoção persiste (entra na padrão, sem alfa/beta)',
    JSON.stringify(l.salas) === '["galm"]' && l.ultima === 'galm' &&
    !l.canais.some(c => c.sala === ALPHA || c.sala === BETA), l)

  // Rejoin by name via the "Nova sala" UI.
  await M.page.click('#b-new-room')
  await M.page.fill('#new-room-name', BETA)
  await M.page.press('#new-room-name', 'Enter')
  await naSala(M, BETA)
  l = await M.ler()
  passo('4a. entrar pelo nome da sala removida funciona e ela volta à lista', l.conectado &&
    l.salas.includes(BETA) && l.ultima === BETA && l.canais.find(c => c.sala === BETA)?.ativa === true, l)
  await M.page.goto(`${ORIGIN}/?sala=${ALPHA}&nome=Ana`)
  await naSala(M, ALPHA)
  l = await M.ler()
  passo('4b. entrar por ?sala= na outra sala removida também funciona e ela volta', l.conectado &&
    l.salas.includes(ALPHA) && l.salas.includes(BETA) && l.canais.find(c => c.sala === BETA)?.remover === true, l)

  const windows = [...r1, ...r2]
  const todos = M.rede.slice(0, beforeReload)
  passo('5. nenhuma chamada de exclusão no servidor', windows.length === 0 && suspects(M.rede).length === 0, {
    duranteRemocao: windows, suspeitosNaSessao: suspects(M.rede),
    metodosNaSessao: [...new Set(M.rede.map(r => r.metodo))], requestsAteReload: todos.length,
    caminhosHttp: [...new Set(M.rede.filter(r => r.metodo !== 'WS').map(r => r.metodo + ' ' + new URL(r.url).pathname))] })
  passo('membro: sem erro de página', !M.erros.length, M.erros)

  // ---------- guest ----------
  const C = await aba([['galm', BETA, ALPHA], 'galm'], AUTH_GUEST(ALPHA))
  await C.page.goto(`${ORIGIN}/?sala=${ALPHA}`)
  await C.page.fill('#nome', 'Bia')
  await C.page.click('#entrar')
  await naSala(C, ALPHA)
  const dentro = await C.ler()
  await C.page.click('#b-sair')
  await C.page.waitForFunction(() => !sala)
  const fora = await C.ler()
  passo('2. convidado não vê o botão (na sala e fora dela)', !(await C.page.evaluate('disgalmAuth.member()')) &&
    dentro.botoesRemover === 0 && fora.botoesRemover === 0 &&
    fora.canais.length === 1 && fora.canais[0].sala === ALPHA && !fora.canais[0].ativa, { dentro, fora })
  passo('convidado: sem erro de página', !C.erros.length, C.erros)
} catch (e) {
  passo('roteiro', false, e.stack)
} finally {
  writeFileSync(SAIDA, JSON.stringify(resultado, null, 1))
  await browser.close()
  process.exitCode = resultado.passos.every(p => p.ok) ? 0 : 1
}
