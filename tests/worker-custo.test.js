// Hostile request cost (architecture review R14 and R15): a token with an
// unknown kid must not fetch JWKS on every request, and a large body must not
// be read in full before enforcing the limit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { loadWorker } from './worker.js'

globalThis.crypto ||= webcrypto

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
const b64 = v => Buffer.from(typeof v === 'string' ? v : new Uint8Array(v)).toString('base64url')
const agora = () => Math.floor(Date.now() / 1000)
async function token(kid) {
  const head = b64(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid }))
  const body = b64(JSON.stringify({ iss: 'https://auth.galm.ai', sub: 'p-1', aud: 'disgalm', client_id: 'disgalm',
    scope: 'disgalm:use', amr: ['passkey'], iat: agora(), exp: agora() + 600 }))
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
    new TextEncoder().encode(`${head}.${body}`))
  return `${head}.${body}.${b64(sig)}`
}

// Each load is a new module with an empty JWKS cache.
async function withJwks(fn) {
  const { default: worker } = await loadWorker()
  const jwks = { kids: ['k1'], buscas: 0 }
  const fetchOriginal = globalThis.fetch, nowOriginal = Date.now
  let offset = 0
  globalThis.fetch = async () => {
    jwks.buscas++
    return Response.json({ keys: jwks.kids.map(kid => ({ ...publicJwk, kid })) })
  }
  Date.now = () => nowOriginal() + offset
  const ice = async kid => (await worker.fetch(new Request('https://disgalm.galm.ai/ice',
    { headers: { authorization: `Bearer ${await token(kid)}` } }), {})).status
  try { await fn({ worker, jwks, ice, avancar: ms => { offset += ms } }) }
  finally { globalThis.fetch = fetchOriginal; Date.now = nowOriginal }
}

// Worker response or 'sem resposta' if it keeps reading the body indefinitely.
const withDeadline = promise => Promise.race([promise,
  new Promise(ok => setTimeout(() => ok({ status: 'sem resposta' }), 2000))])

test('JWKS: known kid uses cache and refreshes only when it expires', () => withJwks(async ({ jwks, ice, avancar }) => {
  for (let i = 0; i < 10; i++) assert.equal(await ice('k1'), 200)
  assert.equal(jwks.buscas, 1)
  avancar(6 * 60_000)
  assert.equal(await ice('k1'), 200)
  assert.equal(jwks.buscas, 2)
}))

test('JWKS: repeated unknown kid does not fetch on every request', () => withJwks(async ({ jwks, ice }) => {
  assert.equal(await ice('k1'), 200)
  for (let i = 0; i < 50; i++) assert.equal(await ice('forjado'), 401)
  // One initial cache fetch and at most one refresh for the new kid.
  assert.ok(jwks.buscas <= 2, `buscou o JWKS ${jwks.buscas} vezes`)
}))

test('JWKS: simultaneous unknown kid with cache does not multiply fetches', () => withJwks(async ({ jwks, ice, avancar }) => {
  assert.equal(await ice('k1'), 200)
  avancar(60_000)
  const r = await Promise.all(Array.from({ length: 20 }, () => ice('forjado')))
  assert.ok(r.every(s => s === 401))
  assert.ok(jwks.buscas <= 2, `buscou o JWKS ${jwks.buscas} vezes`)
}))

test('JWKS: a failed refresh also respects the 30 s limit', () => withJwks(async ({ jwks, ice, avancar }) => {
  assert.equal(await ice('k1'), 200)
  avancar(60_000)
  const fetchMock = globalThis.fetch
  globalThis.fetch = async () => { jwks.buscas++; return new Response('fora', { status: 503 }) }
  for (let i = 0; i < 20; i++) assert.equal(await ice('forjado'), 401)
  assert.equal(jwks.buscas, 2)
  globalThis.fetch = fetchMock
  assert.equal(await ice('k1'), 200)
  assert.equal(jwks.buscas, 2)
}))

test('JWKS: new auth key arrives through unknown-kid refresh', () => withJwks(async ({ jwks, ice, avancar }) => {
  assert.equal(await ice('k1'), 200)
  avancar(60_000)
  jwks.kids = ['k1', 'k2']
  assert.equal(await ice('k2'), 200)
  assert.equal(jwks.buscas, 2)
}))

// 64 MiB body in 16 KiB chunks, counting how many were read.
function endlessBody() {
  const c = { puxados: 0 }
  c.stream = new ReadableStream({ pull(ctrl) {
    if (++c.puxados > 4096) return ctrl.close()
    ctrl.enqueue(new Uint8Array(16 * 1024).fill(120))
  } })
  return c
}
const ORIGIN = 'https://disgalm.galm.ai'

test('telemetry: large body stops at the limit without being read fully', () => withJwks(async ({ worker }) => {
  const corpo = endlessBody()
  const pedido = new Request(`${ORIGIN}/telemetria?sala=galm`, { method: 'POST', duplex: 'half', body: corpo.stream,
    headers: { origin: ORIGIN, authorization: `Bearer ${await token('k1')}` } })
  const r = await withDeadline(worker.fetch(pedido, {}, { waitUntil() {} }))
  assert.equal(r.status, 413)
  assert.ok(corpo.puxados <= 8, `puxou ${corpo.puxados} pedaços`)
}))

test('telemetry: content-length above the limit is rejected without reading the body', () => withJwks(async ({ worker }) => {
  const corpo = endlessBody()
  const pedido = new Request(`${ORIGIN}/telemetria?sala=galm`, { method: 'POST', duplex: 'half', body: corpo.stream,
    headers: { origin: ORIGIN, authorization: `Bearer ${await token('k1')}`, 'content-length': String(10 * 1024 * 1024) } })
  const r = await withDeadline(worker.fetch(pedido, {}, { waitUntil() {} }))
  assert.equal(r.status, 413)
  assert.ok(corpo.puxados <= 2, `puxou ${corpo.puxados} pedaços`)
}))

test('telemetry: a batch within the limit remains accepted', () => withJwks(async ({ worker }) => {
  const tarefas = []
  const r = await worker.fetch(new Request(`${ORIGIN}/telemetria?sala=galm`, { method: 'POST',
    body: JSON.stringify({ eventos: [{ evento: 'teste', n: 1 }] }),
    headers: { origin: ORIGIN, authorization: `Bearer ${await token('k1')}` } }), {},
  { waitUntil: p => tarefas.push(p) })
  assert.equal(r.status, 204)
  await Promise.all(tarefas)
}))

test('/sfu: large body stops at the limit before authentication', () => withJwks(async ({ worker, jwks }) => {
  const corpo = endlessBody()
  const relayedOnes = []
  const env = { SFU_SALAS: 'ensaio', SFU_APP_ID: 'app', SFU_APP_SECRET: 'segredo',
    SALA: { idFromName: n => n, get: () => ({ fetch: async r => { relayedOnes.push(r); return Response.json({}) } }) } }
  const pedido = new Request(`${ORIGIN}/sfu?sala=ensaio`, { method: 'POST', duplex: 'half', body: corpo.stream,
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-disgalm-sfu': 'a'.repeat(64),
      authorization: `Bearer ${await token('k1')}` } })
  const r = await withDeadline(worker.fetch(pedido, env, {}))
  assert.equal(r.status, 413)
  assert.ok(corpo.puxados <= 12, `puxou ${corpo.puxados} pedaços`)
  assert.equal(jwks.buscas, 0)
  assert.equal(relayedOnes.length, 0)
}))

test('/auth/code: large body stops at the limit without calling auth', () => withJwks(async ({ worker, jwks }) => {
  const corpo = endlessBody()
  const pedido = new Request(`${ORIGIN}/auth/code`, { method: 'POST', duplex: 'half', body: corpo.stream,
    headers: { origin: ORIGIN, 'content-type': 'application/json' } })
  const r = await withDeadline(worker.fetch(pedido, {}, {}))
  assert.equal(r.status, 413)
  assert.ok(corpo.puxados <= 2, `puxou ${corpo.puxados} pedaços`)
  assert.equal(jwks.buscas, 0)
}))

test('/guest/redeem: interrupted upload remains 401, not 500', () => withJwks(async ({ worker }) => {
  const stream = new ReadableStream({ pull(ctrl) { ctrl.error(new Error('conexão caiu')) } })
  const r = await worker.fetch(new Request(`${ORIGIN}/guest/redeem?sala=galm`, { method: 'POST', duplex: 'half',
    body: stream, headers: { origin: ORIGIN, 'content-type': 'application/json' } }), {}, {})
  assert.equal(r.status, 401)
}))

test('/guest/redeem: large body stops at the limit', () => withJwks(async ({ worker }) => {
  const corpo = endlessBody()
  const pedido = new Request(`${ORIGIN}/guest/redeem?sala=galm`, { method: 'POST', duplex: 'half', body: corpo.stream,
    headers: { origin: ORIGIN, 'content-type': 'application/json' } })
  const r = await withDeadline(worker.fetch(pedido, {}, {}))
  assert.equal(r.status, 413)
  assert.ok(corpo.puxados <= 2, `puxou ${corpo.puxados} pedaços`)
}))
