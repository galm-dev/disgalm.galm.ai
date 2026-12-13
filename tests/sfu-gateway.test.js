import { test, beforeEach, afterEach } from 'node:test'
import { loadWorker, createBudget, makeSnapshot } from './worker.js'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'

globalThis.crypto ||= webcrypto


class Socket {
  constructor() { this.msgs = []; this.att = null }
  serializeAttachment(a) { this.att = structuredClone(a) }
  deserializeAttachment() { return structuredClone(this.att) }
  send(m) { this.msgs.push(JSON.parse(m)) }
  close(code, reason) { this.fechado = [code, reason] }
  ultima(t) { return this.msgs.filter(m => m.t === t).at(-1) }
}
globalThis.WebSocketPair = class { constructor() { this[0] = new Socket(); this[1] = new Socket() } }
globalThis.WebSocketRequestResponsePair = class { constructor(req, res) { Object.assign(this, { req, res }) } }
globalThis.Response = class {
  constructor(corpo, init) { this.body = corpo; this.status = 200; Object.assign(this, init) }
  get ok() { return this.status >= 200 && this.status < 300 }
  static json(body, init) { const r = new this(JSON.stringify(body), init); r.json = async () => body; return r }
}
const { Sala, Orcamento, default: worker, pasta } = await loadWorker()
const { rotaSfu, MAX_PEDIDO } = await import(`${pasta}/sfu.mjs`)

// Real budget with a freshly collected zero snapshot: allow everything.
let orcamento = createBudget(Orcamento)
const ENV = { SFU_APP_ID: 'app-ensaio', SFU_APP_SECRET: 'segredo-do-app', SFU_SALAS: 'ensaio, outra',
  get ORCAMENTO() { return orcamento.binding } }
const nowS = () => Math.floor(Date.now() / 1000)

// Simulated SFU API: record each call and respond as documented
// (https://developers.cloudflare.com/realtime/sfu/api/).
let api, logs, logOriginal
beforeEach(() => {
  orcamento = createBudget(Orcamento)
  logs = []
  logOriginal = console.log
  console.log = l => logs.push(String(l))
  api = { chamadas: [], seq: 0, falhar: null }
  globalThis.fetch = async (url, init) => {
    const u = new URL(url)
    const corpo = init.body ? JSON.parse(init.body) : undefined
    api.chamadas.push({ metodo: init.method, caminho: u.pathname, corpo, auth: init.headers.authorization })
    const json = obj => ({ status: 200, ok: true, json: async () => obj })
    if (api.falhar?.(u.pathname, corpo)) return { status: 406, ok: false, json: async () => ({ errorCode: 'invalid_session_description', errorDescription: 'x' }) }
    if (u.pathname.endsWith('/sessions/new')) return { status: 201, ok: true, json: async () => ({ sessionId: `sessao${String(++api.seq).padStart(26, '0')}` }) }
    if (u.pathname.endsWith('/tracks/new')) {
      if (corpo.sessionDescription) return json({ requiresImmediateRenegotiation: false,
        sessionDescription: { type: 'answer', sdp: 'v=0 answer' },
        tracks: corpo.tracks.map(t => ({ trackName: t.trackName, mid: t.mid })) })
      return json({ requiresImmediateRenegotiation: true, sessionDescription: { type: 'offer', sdp: 'v=0 offer' },
        tracks: corpo.tracks.map((t, i) => ({ sessionId: t.sessionId, trackName: t.trackName, mid: String(10 + i) })) })
    }
    if (u.pathname.endsWith('/renegotiate')) return json({})
    if (u.pathname.endsWith('/tracks/close')) return json({ requiresImmediateRenegotiation: false,
      ...(corpo.sessionDescription && { sessionDescription: { type: 'answer', sdp: 'v=0 answer' } }),
      tracks: corpo.tracks.map(t => ({ mid: t.mid })) })
    return { status: 404, ok: false, json: async () => ({ errorCode: 'not_found' }) }
  }
})
afterEach(() => { console.log = logOriginal })

// Storage clones on write and read, like the runtime: no shared references
// between the room and saved data.
function createStorage() {
  const saved = new Map()
  return { saved, alarmAt: null,
    async get(k) { return structuredClone(saved.get(k)) }, async put(k, v) { saved.set(k, structuredClone(v)) },
    async setAlarm(v) { this.alarmAt = v }, async deleteAlarm() { this.alarmAt = null } }
}

function montar({ env = ENV, sockets = [], storage = createStorage() } = {}) {
  const tarefas = []
  const ctx = {
    storage, auto: null,
    setWebSocketAutoResponse(par) { this.auto = par },
    acceptWebSocket(ws) { sockets.push(ws) },
    getWebSockets: () => sockets.filter(ws => !ws.fechado),
    getWebSocketAutoResponseTimestamp: () => null,
    waitUntil: p => tarefas.push(p),
  }
  const s = new Sala(ctx, env)
  Object.assign(s, { sockets, storage, ctx, tarefas, esperar: () => Promise.all(tarefas) })
  s.entra = async ({ cap = 'sfu1', sala = 'ensaio', sub = 'pessoa-1', papel = 'member', convite, ...q } = {}) => {
    const params = new URLSearchParams({ sala, aba: `aba-${Math.random()}`, ...q, ...(cap && { cap }) })
    const headers = new Headers({ 'x-disgalm-exp': String(nowS() + 600), 'x-disgalm-role': papel })
    if (papel === 'member') headers.set('x-disgalm-sub', sub)
    else headers.set('x-disgalm-guest-token', convite)
    const r = await s.fetch({ url: `https://x/ws?${params}`, headers })
    const ws = sockets.at(-1)
    return Object.assign(ws, { resposta: r, id: ws.ultima('welcome')?.id, chave: ws.ultima('welcome')?.sfu?.chave, sub, papel, convite })
  }
  // Gateway request as forwarded by the Worker: role, sub or invitation, exp and key.
  s.pede = async (ws, op, corpo = {}, { chave = ws.chave, sub = ws.sub, exp = nowS() + 600, id = ws.id } = {}) => {
    const headers = new Headers({ 'x-disgalm-sfu': chave ?? '', 'x-disgalm-role': ws.papel, 'x-disgalm-exp': String(exp) })
    if (ws.papel === 'member') headers.set('x-disgalm-sub', sub)
    else headers.set('x-disgalm-guest-token', ws.convite)
    const r = await s.fetch({ url: 'https://x/sfu?sala=ensaio', method: 'POST', headers, json: async () => ({ op, id, ...corpo }) })
    return { status: r.status, corpo: await r.json() }
  }
  return s
}

const oferta = { type: 'offer', sdp: 'v=0 offer' }
const resposta = { type: 'answer', sdp: 'v=0 answer' }
const micOf = (stream = 's1') => ({ fonte: 'mic-1', mid: '0', stream, geracao: 1 })

async function publishMic(s, ws) {
  const { corpo: { sessao } } = await s.pede(ws, 'sessao')
  const r = await s.pede(ws, 'publicar', { sessao, sdp: oferta, fontes: [micOf()] })
  assert.equal(r.status, 200, JSON.stringify(r.corpo))
  return sessao
}

test('trial mode: SFU only in listed rooms with a capable client and configured app', async () => {
  const s = montar()
  const a = await s.entra()
  const w = a.ultima('welcome')
  assert.equal(w.modo, 'sfu')
  assert.equal(w.protocolo, 1)
  assert.match(w.sfu.chave, /^[0-9a-f]{64}$/)
  assert.deepEqual(w.sfu.fontes, [])
  // The attachment stores only the key hash.
  assert.notEqual(a.att.chaveSfu, w.sfu.chave)

  assert.equal((await montar().entra({ sala: 'galm' })).ultima('welcome').modo, 'mesh')
  assert.equal((await montar().entra({ cap: '' })).ultima('welcome').modo, 'mesh')
  assert.equal((await montar({ env: { ...ENV, SFU_APP_SECRET: '' } }).entra()).ultima('welcome').modo, 'mesh')
  assert.equal((await montar({ env: { SFU_APP_ID: 'a', SFU_APP_SECRET: 'b' } }).entra()).ultima('welcome').modo, 'mesh')
  assert.equal((await montar().entra({ sala: 'galm' })).ultima('welcome').sfu, undefined)
})

test('mode lasts for the whole call: opener decides, old client cannot join an SFU call', async () => {
  const s = montar()
  await s.entra()
  // Old client with tab: sees a "participant" with the message and stops
  // reconnecting on the familiar 'substituída' reason.
  const old = await s.entra({ cap: '' })
  assert.deepEqual(old.ultima('welcome').peers, [{ id: '00000000', name: 'Recarregue o Disgalm' }])
  assert.equal(old.ultima('cheia'), undefined)
  assert.deepEqual(old.fechado, [4001, 'substituída'])
  assert.equal(old.resposta.headers['sec-websocket-protocol'], 'disgalm')
  assert.equal(old.att, null)
  // Older still, without tab: 'cheia', which also stops the loop.
  const r = await s.fetch({ url: 'https://x/ws?sala=ensaio&nome=V', headers: new Headers({
    'x-disgalm-exp': String(nowS() + 600), 'x-disgalm-role': 'member', 'x-disgalm-sub': 'v' }) })
  const velho = s.sockets.at(-1)
  assert.equal(r.status, 101)
  assert.deepEqual(velho.ultima('cheia'), { t: 'cheia', motivo: 'versao' })
  assert.deepEqual(velho.fechado, [1013, 'cliente sem SFU'])
  assert.equal(r.headers['sec-websocket-protocol'], 'disgalm')

  // Old client opens the room: mesh for all, including SFU-capable clients.
  const m = montar()
  await m.entra({ cap: '' })
  const novo = await m.entra()
  assert.equal(novo.ultima('welcome').modo, 'mesh')
  assert.equal(novo.chave, undefined)
})

test('every operation requires the requester’s live connection, key, credential and deadline', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const ok = await s.pede(a, 'sessao')
  assert.equal(ok.status, 200)

  const testCases = [
    ['chave de outra conexão', s.pede(a, 'sessao', {}, { chave: b.chave })],
    ['chave ausente', s.pede(a, 'sessao', {}, { chave: '' })],
    ['sub de outra pessoa', s.pede(a, 'sessao', {}, { sub: 'pessoa-b' })],
    ['token expirado', s.pede(a, 'sessao', {}, { exp: nowS() - 1 })],
    ['id de outra pessoa com a própria chave', s.pede(a, 'sessao', {}, { id: b.id })],
    ['id inventado', s.pede(a, 'sessao', {}, { id: 'deadbeef' })],
  ]
  for (const [nome, p] of testCases) assert.equal((await p).status, 403, nome)

  // Connection access expired, even with a new token.
  a.att.exp = nowS() - 1
  assert.equal((await s.pede(a, 'sessao')).status, 403)

  // Left the room: the key is no longer valid.
  await s.webSocketClose(b, 1000)
  assert.equal((await s.pede(b, 'sessao')).status, 403)
  assert.equal(api.chamadas.filter(c => c.caminho.endsWith('/sessions/new')).length, 1)
})

test('a guest needs a still-valid invitation on every operation', async () => {
  const s = montar()
  const m = await s.entra({ sub: 'membro' })
  assert.ok(m.id)
  const convite = 'c'.repeat(64)
  await s.storage.put(`invite:${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(convite))).toString('hex')}`, nowS() + 3600)
  const g = await s.entra({ papel: 'guest', convite })
  assert.equal(g.ultima('welcome').modo, 'sfu')
  assert.equal((await s.pede(g, 'sessao')).status, 200)
  // Invitation revoked or expired during the call.
  for (const k of s.storage.saved.keys()) if (k.startsWith('invite:')) s.storage.saved.set(k, nowS() - 1)
  assert.equal((await s.pede(g, 'sessao')).status, 403)
})

test('another person’s session and a missing session produce the same denial without calling the API', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const sessionA = await publishMic(s, a)
  const antes = api.chamadas.length
  for (const op of ['publicar', 'assinar', 'renegociar', 'fechar', 'encerrar']) {
    const alheia = await s.pede(b, op, { sessao: sessionA, sdp: oferta, fontes: [micOf()], alvos: [{ dono: a.id, fonte: 'mic-1' }], mids: ['0'] })
    const nonexistent = await s.pede(b, op, { sessao: 'sessao-que-nao-existe', sdp: oferta, mids: ['0'] })
    assert.deepEqual([alheia.status, alheia.corpo], [403, { erro: 'sessão alheia' }], op)
    assert.deepEqual([nonexistent.status, nonexistent.corpo], [403, { erro: 'sessão alheia' }], op)
  }
  assert.equal(api.chamadas.length, antes)
  assert.equal((await s.pede(b, 'qualquer', { sessao: sessionA })).status, 400)
})

test('publish: server owns trackName, source is validated and catalog broadcasts without SFU locators', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const { corpo: { sessao } } = await s.pede(a, 'sessao')

  const invalidOnes = [
    { fonte: '../../x', mid: '0', stream: 's', geracao: 1 },
    { fonte: 'mic-1', mid: 'abc', stream: 's', geracao: 1 },
    { fonte: 'mic-1', mid: '0', stream: 'tem espaço', geracao: 1 },
    { fonte: 'tela-1/legenda', mid: '0', stream: 's', geracao: 1 },
    { fonte: 'mic-1', mid: '0', stream: 's', geracao: 0 },
  ]
  for (const f of invalidOnes) assert.equal((await s.pede(a, 'publicar', { sessao, sdp: oferta, fontes: [f] })).status, 400, f.fonte)
  assert.equal((await s.pede(a, 'publicar', { sessao, sdp: { type: 'answer', sdp: 'x' }, fontes: [micOf()] })).status, 400)

  const r = await s.pede(a, 'publicar', { sessao, sdp: oferta, fontes: [
    micOf('voz'), { fonte: 'tela-1/video', mid: '1', stream: 'tela', geracao: 2 }, { fonte: 'tela-1/audio', mid: '2', stream: 'tela', geracao: 2 }] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.corpo.sdp, resposta)
  const chamada = api.chamadas.at(-1)
  assert.equal(chamada.caminho, `/v1/apps/app-ensaio/sessions/${sessao}/tracks/new`)
  assert.equal(chamada.auth, 'Bearer segredo-do-app')
  assert.deepEqual(chamada.corpo.tracks.map(t => t.trackName), [`${a.id}_mic-1`, `${a.id}_tela-1_video`, `${a.id}_tela-1_audio`])

  const cat = b.ultima('sfu')
  assert.equal(cat.versao, 2)
  assert.deepEqual(cat.fontes, [
    { dono: a.id, fonte: 'mic-1', tipo: 'mic', stream: 'voz', geracao: 1 },
    { dono: a.id, fonte: 'tela-1/video', tipo: 'tela-video', stream: 'tela', geracao: 2, tela: 'tela-1' },
    { dono: a.id, fonte: 'tela-1/audio', tipo: 'tela-audio', stream: 'tela', geracao: 2, tela: 'tela-1' },
  ])
  assert.ok(!JSON.stringify(b.msgs).includes(sessao))

  // The same source or mid cannot be published again.
  assert.equal((await s.pede(a, 'publicar', { sessao, sdp: oferta, fontes: [{ ...micOf(), mid: '5' }] })).status, 409)
  assert.equal((await s.pede(a, 'publicar', { sessao, sdp: oferta, fontes: [{ fonte: 'camera-2', mid: '0', stream: 'c', geracao: 1 }] })).status, 409)
})

test('subscribe: only catalog sources of people present; resolve locator on the server', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const sessionA = await publishMic(s, a)
  const { corpo: { sessao } } = await s.pede(b, 'sessao')

  assert.equal((await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'camera-9' }] })).status, 404)
  assert.equal((await s.pede(b, 'assinar', { sessao, alvos: [{ dono: 'deadbeef', fonte: 'mic-1' }] })).status, 404)
  assert.equal((await s.pede(b, 'assinar', { sessao, alvos: [{ dono: b.id, fonte: 'mic-1' }] })).status, 400)
  // Ignore client-supplied locator fields: the catalog resolves them.
  const r = await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1', sessionId: 'outra', trackName: 'x' }] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.corpo, { sdp: oferta, renegociar: true, alvos: [{ dono: a.id, fonte: 'mic-1', mid: '10' }] })
  assert.deepEqual(api.chamadas.at(-1).corpo, { tracks: [{ location: 'remote', sessionId: sessionA, trackName: `${a.id}_mic-1` }] })

  // Pending SFU offer: no other mutation until the answer.
  assert.deepEqual(await s.pede(b, 'fechar', { sessao, mids: ['10'] }), { status: 409, corpo: { erro: 'sessão ocupada' } })
  assert.equal((await s.pede(b, 'renegociar', { sessao, sdp: oferta })).status, 400)
  assert.equal((await s.pede(b, 'renegociar', { sessao, sdp: resposta })).status, 200)
  assert.equal(api.chamadas.at(-1).caminho, `/v1/apps/app-ensaio/sessions/${sessao}/renegotiate`)
  assert.equal((await s.pede(b, 'renegociar', { sessao, sdp: resposta })).status, 409)
  assert.equal((await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })).status, 409)

  // A departed person is no longer a target.
  await s.webSocketClose(a, 1001)
  await s.esperar()
  const c = await s.entra({ sub: 'pessoa-c' })
  assert.deepEqual(c.ultima('welcome').sfu.fontes, [])
})

test('close: only own-session mids; remove the publication from catalog before closing', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const sessao = await publishMic(s, a)
  assert.equal((await s.pede(a, 'fechar', { sessao, mids: ['7'] })).status, 403)
  assert.equal((await s.pede(a, 'fechar', { sessao, mids: ['0', '0'] })).status, 403)
  const r = await s.pede(a, 'fechar', { sessao, mids: ['0'], sdp: oferta })
  assert.equal(r.status, 200)
  assert.deepEqual(r.corpo, { sdp: resposta, mids: [{ mid: '0' }] })
  assert.deepEqual(api.chamadas.at(-1).corpo, { tracks: [{ mid: '0' }], force: false, sessionDescription: oferta })
  assert.deepEqual(b.ultima('sfu').fontes, [])
  assert.equal((await s.pede(a, 'fechar', { sessao, mids: ['0'] })).status, 403)
})

test('API failure: rejected item stays out of catalog and telemetry contains no secret', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const { corpo: { sessao } } = await s.pede(a, 'sessao')
  api.falhar = caminho => caminho.endsWith('/tracks/new')
  const r = await s.pede(a, 'publicar', { sessao, sdp: oferta, fontes: [micOf()] })
  assert.equal(r.status, 502)
  assert.equal(r.corpo.codigo, 'invalid_session_description')
  await s.esperar()
  const est = await s.storage.get('sfu')
  assert.deepEqual(est.pubs, {})
  assert.equal(est.sessoes[sessao].ocupada, null)
  const eventos = logs.map(l => JSON.parse(l))
  assert.ok(eventos.some(e => e.evento === 'sfu_api_erro' && e.op === 'publicar' && e.codigo === 'invalid_session_description'))
  const texto = logs.join('\n')
  for (const forbidden of ['segredo-do-app', a.chave, sessao]) assert.ok(!texto.includes(forbidden), forbidden)
})

test('catalog and sessions survive hibernation; ping remains automatic', async () => {
  const storage = createStorage(), sockets = []
  const s = montar({ storage, sockets })
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const sessionA = await publishMic(s, a)
  const { corpo: { sessao: sessionB } } = await s.pede(b, 'sessao')

  // Object unloaded: new instance with the same storage and sockets.
  const s2 = montar({ storage, sockets })
  assert.equal(s2.ctx.auto.req, '{"t":"ping"}')
  assert.equal(s2.ctx.auto.res, '{"t":"pong"}')
  const c = await s2.entra({ sub: 'pessoa-c' })
  assert.deepEqual(c.ultima('welcome').sfu.fontes.map(f => [f.dono, f.fonte]), [[a.id, 'mic-1']])
  const r = await s2.pede(b, 'assinar', { sessao: sessionB, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  assert.equal(r.status, 200)
  assert.equal(api.chamadas.at(-1).corpo.tracks[0].sessionId, sessionA)
  // The owner remains the owner after waking.
  assert.equal((await s2.pede(c, 'fechar', { sessao: sessionA, mids: ['0'] })).status, 403)
  assert.equal((await s2.pede(a, 'fechar', { sessao: sessionA, mids: ['0'] })).status, 200)
})

test('permanent departure cleans the catalog and force-closes; resumable outage retains it', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  const sessao = await publishMic(s, a)

  await s.webSocketClose(a, 1006)          // drop: should return with the same id
  await s.esperar()
  assert.equal(b.ultima('sfu').fontes.length, 1)
  assert.ok(!api.chamadas.some(c => c.caminho.endsWith('/tracks/close')))

  const a2 = await s.entra({ sub: 'pessoa-a', id: a.id })
  assert.equal(a2.ultima('welcome').retomada, true)
  await s.webSocketClose(a2, 1000)         // saiu de vez
  await s.esperar()
  assert.deepEqual(b.ultima('sfu').fontes, [])
  const closeCall = api.chamadas.find(c => c.caminho.endsWith('/tracks/close'))
  assert.deepEqual(closeCall, { metodo: 'PUT', caminho: `/v1/apps/app-ensaio/sessions/${sessao}/tracks/close`,
    corpo: { tracks: [{ mid: '0' }], force: true }, auth: 'Bearer segredo-do-app' })
  const est = await s.storage.get('sfu')
  assert.deepEqual(est.sessoes, {})
})

test('an emptied room opens a new call and closes leftovers from the previous one', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const sessao = await publishMic(s, a)
  const chamada = (await s.storage.get('sfu')).chamada
  a.fechado = [1006, 'rede']                // disappears without webSocketClose
  const b = await s.entra({ sub: 'pessoa-b' })
  await s.esperar()
  const est = await s.storage.get('sfu')
  assert.notEqual(est.chamada, chamada)
  assert.deepEqual(est.pubs, {})
  assert.deepEqual(b.ultima('welcome').sfu.fontes, [])
  assert.ok(api.chamadas.some(c => c.caminho.endsWith(`${sessao}/tracks/close`) && c.corpo.force))
})

test('Worker: /sfu only in listed rooms, same origin, with key and credential', async () => {
  const delegates = []
  const convite = 'd'.repeat(64)
  const env = { ...ENV, SALA: { idFromName: n => n, get: () => ({ fetch: async req => {
    delegates.push(req)
    if (new URL(req.url).pathname === '/guest/check') return Response.json({ exp: nowS() + 900 })
    return Response.json({ ok: true })
  } }) } }
  const pede = ({ sala = 'ensaio', origem = 'https://disgalm.galm.ai', chave = 'a'.repeat(64), cookie = `__Host-disgalm_guest=${convite}`,
    tipo = 'application/json', metodo = 'POST', corpo = '{"op":"sessao","id":"abcd1234"}' } = {}) =>
    worker.fetch(new Request(`https://disgalm.galm.ai/sfu?sala=${sala}`, { method: metodo, ...(metodo !== 'GET' && { body: corpo }),
      headers: { origin: origem, 'content-type': tipo, ...(chave && { 'x-disgalm-sfu': chave }), ...(cookie && { cookie }) } }), env, {})
  assert.equal((await pede({ metodo: 'GET' })).status, 405)
  assert.equal((await pede({ origem: 'https://evil.example' })).status, 403)
  assert.equal((await pede({ sala: 'galm' })).status, 404)
  assert.equal((await pede({ tipo: 'text/plain' })).status, 415)
  assert.equal((await pede({ chave: '' })).status, 401)
  assert.equal((await pede({ corpo: 'x'.repeat(200 * 1024) })).status, 413)
  assert.equal(delegates.length, 0)
  assert.equal((await pede({ cookie: '' })).status, 401)
  for (const tipo of ['Application/JSON', 'application/json ; charset=utf-8', 'APPLICATION/JSON\t; charset=UTF-8']) {
    const antes = delegates.length
    assert.equal((await pede({ tipo })).status, 200, tipo)
    assert.equal(delegates.length, antes + 2)
    assert.equal(delegates.at(-1).headers.get('content-type'), 'application/json')
    assert.equal(await delegates.at(-1).text(), '{"op":"sessao","id":"abcd1234"}')
  }
  const r = await pede()
  assert.equal(r.status, 200)
  const relayed = delegates.at(-1)
  assert.equal(new URL(relayed.url).pathname, '/sfu')
  assert.equal(relayed.headers.get('x-disgalm-role'), 'guest')
  assert.equal(relayed.headers.get('x-disgalm-guest-token'), convite)
  assert.equal(relayed.headers.get('x-disgalm-sfu'), 'a'.repeat(64))
  assert.ok(Number(relayed.headers.get('x-disgalm-exp')) > nowS())
})

test('SFU route: normalized exact MIME preserves guards, identity and forwarding', async t => {
  const tipos = ['application/json', 'Application/JSON', 'APPLICATION/JSON; charset=UTF-8',
    'application/json ; charset=utf-8', 'Application/JSON\t; charset=utf-8',
    null, '', 'text/plain', 'application/jsonp', 'application/problem+json',
    'application/jsonx; charset=utf-8', 'application/json, text/plain', 'application/ json']
  const chave = 'a'.repeat(64)
  for (const tipo of tipos) {
    const valid = tipos.indexOf(tipo) < 5
    for (const testCase of ['member', 'guest', 'metodo', 'origem', 'sala', 'config', 'chave', 'tamanho', 'anonimo']) {
      await t.test(`${JSON.stringify(tipo)}/${testCase}`, async () => {
        let identifications = 0
        const relayCalls = []
        const corpo = testCase === 'tamanho' ? 'x'.repeat(MAX_PEDIDO + 1) : '{"op":"sessao","id":"abcd1234","texto":"á"}'
        const autor = testCase === 'anonimo' ? null : testCase === 'guest'
          ? { papel: 'guest', convite: 'd'.repeat(64), exp: 2000000000 }
          : { papel: 'member', sub: 'membro-sintetico', exp: 2000000000 }
        const req = { method: testCase === 'metodo' ? 'GET' : 'POST',
          headers: new Headers({ ...(tipo !== null && { 'content-type': tipo }),
            'x-disgalm-sfu': testCase === 'chave' ? 'invalida' : chave }), body: new Blob([corpo]).stream() }
        const resposta = Response.json({ fixture: true }, { status: 202 })
        const r = await rotaSfu(req, testCase === 'config' ? {} : ENV, {
          sala: testCase === 'sala' ? 'fora' : 'ensaio', mesmaOrigem: testCase !== 'origem', origem: 'https://fixture.invalid',
          identificar: async () => { identifications++; return autor },
          objeto: { fetch: async r => { relayCalls.push(r); return resposta } },
        })
        const status = testCase === 'metodo' ? 405 : testCase === 'origem' ? 403 : ['sala', 'config'].includes(testCase) ? 404
          : !valid ? 415 : testCase === 'chave' ? 401 : testCase === 'tamanho' ? 413 : testCase === 'anonimo' ? 401 : 202
        assert.equal(r.status, status, `${tipo}/${testCase}`)
        assert.equal(identifications, valid && ['member', 'guest', 'anonimo'].includes(testCase) ? 1 : 0)
        assert.equal(relayCalls.length, status === 202 ? 1 : 0)
        if (status !== 202) return
        assert.equal(r, resposta)
        const relayCall = relayCalls[0]
        assert.equal(relayCall.method, 'POST')
        assert.equal(relayCall.url, 'https://fixture.invalid/sfu?sala=ensaio')
        assert.equal(await relayCall.text(), corpo)
        assert.deepEqual(Object.fromEntries(relayCall.headers), {
          'content-type': 'application/json', 'x-disgalm-sfu': chave,
          'x-disgalm-role': autor.papel, 'x-disgalm-exp': String(autor.exp),
          ...(autor.papel === 'member' ? { 'x-disgalm-sub': autor.sub } : { 'x-disgalm-guest-token': autor.convite }),
        })
      })
    }
  }
  assert.equal(api.chamadas.length, 0)
})

// ---------- budget ----------

test('budget denial on opening: the trial room stays in mesh and warns', async () => {
  orcamento = createBudget(Orcamento, { snapshot: makeSnapshot({ turn_bytes: 900e9 }) })
  const s = montar()
  const a = await s.entra()
  const w = a.ultima('welcome')
  assert.deepEqual([w.modo, w.aviso, w.sfu], ['mesh', 'sfu_cota', undefined])
  // Later joiners in the same call also learn why.
  assert.equal((await s.entra()).ultima('welcome').aviso, 'sfu_cota')
  orcamento = createBudget(Orcamento, { snapshot: null })
  assert.equal((await montar().entra()).ultima('welcome').aviso, 'sfu_cota')
})

test('publish and subscribe above 90% are denied without API calls or locking the session', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  await publishMic(s, a)
  const { corpo: { sessao } } = await s.pede(b, 'sessao')
  // Quota is exhausted during the call.
  orcamento.storage.saved.set('snapshot', makeSnapshot({ turn_bytes: 900e9 }))
  const antes = api.chamadas.length
  const pub = await s.pede(a, 'publicar', { sessao: Object.keys((await s.storage.get('sfu')).sessoes)[0], sdp: oferta,
    fontes: [{ fonte: 'camera-2', mid: '1', stream: 'c', geracao: 1 }] })
  assert.deepEqual([pub.status, pub.corpo.erro, pub.corpo.motivo], [503, 'cota', 'limite'])
  const sub = await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  assert.deepEqual([sub.status, sub.corpo.motivo], [503, 'limite'])
  assert.equal(api.chamadas.length, antes)
  const est = await s.storage.get('sfu')
  assert.ok(Object.values(est.sessoes).every(x => x.ocupada === null && x.pend === null))
  // Close and end remain available: cutting spending is never denied.
  assert.equal((await s.pede(b, 'encerrar', { sessao })).status, 200)
})

test('subscription reserves its type ceiling and releases on close and exit', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  await publishMic(s, a)
  const { corpo: { sessao } } = await s.pede(b, 'sessao')
  await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  await s.pede(b, 'renegociar', { sessao, sdp: resposta })
  const openReservations = () => Object.values(orcamento.storage.saved.get('reservas') ?? {}).filter(r => r.fim === null)
  assert.equal(openReservations().length, 1)
  assert.ok(openReservations()[0].ref.startsWith(`sfu:${sessao}:${a.id}/mic-1#`))
  assert.equal(openReservations()[0].bps, 0.5e6 / 8)
  await s.pede(b, 'fechar', { sessao, mids: ['10'] })
  assert.equal(openReservations().length, 0)
  await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  await s.pede(b, 'renegociar', { sessao, sdp: resposta })
  assert.equal(openReservations().length, 1)
  await s.webSocketClose(b, 1000)
  await s.esperar()
  assert.equal(openReservations().length, 0)
  // Both closed reservations remain for the month: they are the SFU estimate.
  assert.equal(Object.keys(orcamento.storage.saved.get('reservas')).length, 2)
})

test('unmeasured: trial room opens in SFU without snapshot and subscription counts for the month', async () => {
  orcamento = createBudget(Orcamento, { snapshot: null, semMedicao: true })
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' })
  const b = await s.entra({ sub: 'pessoa-b' })
  assert.equal(a.ultima('welcome').modo, 'sfu')
  await publishMic(s, a)
  const { corpo: { sessao } } = await s.pede(b, 'sessao')
  assert.equal((await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })).status, 200)
  const r = Object.values(orcamento.storage.saved.get('reservas'))
  assert.deepEqual(r.map(x => [x.tipo, x.fim]), [['sfu', null]])
})

test('a rejected SFU answer closes the reservation even without a client cleanup request', async () => {
  const s = montar()
  const a = await s.entra({ sub: 'pessoa-a' }), b = await s.entra({ sub: 'pessoa-b' })
  await publishMic(s, a)
  const { corpo: { sessao } } = await s.pede(b, 'sessao')
  await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  const reservas = () => Object.values(orcamento.storage.saved.get('reservas'))
  assert.equal(reservas()[0].fim, null)
  api.falhar = path => path.endsWith('/renegotiate')
  assert.equal((await s.pede(b, 'renegociar', { sessao, sdp: resposta })).status, 502)
  assert.equal((await s.storage.get('sfu')).sessoes[sessao], undefined)
  assert.equal(reservas().length, 1)
  assert.ok(Number.isFinite(reservas()[0].fim))
})

async function pendingAnswer() {
  const s = montar()
  const a = await s.entra({ sub: 'a' }), b = await s.entra({ sub: 'b' })
  await publishMic(s, a)
  const sessao = await publishMic(s, b)
  await s.pede(b, 'assinar', { sessao, alvos: [{ dono: a.id, fonte: 'mic-1' }] })
  return { s, b, sessao, answer: () => s.pede(b, 'renegociar', { sessao, sdp: resposta }) }
}

test('failed forced close retains budget across hibernation and partial MID failures', async t => {
  const { s, b, sessao, answer } = await pendingAnswer()
  const reservation = () => Object.values(orcamento.storage.saved.get('reservas'))[0]
  const original = fetch
  let failure = 'network'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/renegotiate') || failure === 'network') throw Error('offline')
    if (failure === 'partial') return Response.json({ tracks: [{ mid: '0' }, { mid: '10', errorCode: 'internal_error' }] })
    return original(url, init)
  })
  assert.equal((await answer()).status, 502)
  assert.equal((await s.storage.get('sfu')).pubs[b.id + '/mic-1'], undefined)
  assert.equal(reservation().fim, null)
  assert.ok(s.storage.alarmAt < Date.now() + 60000)
  let now = s.storage.alarmAt
  t.mock.method(Date, 'now', () => now)
  const wake = () => montar({ storage: s.storage }).alarm()
  failure = 'partial'
  await wake()
  assert.equal(reservation().fim, null)
  assert.ok(s.storage.alarmAt > now)
  now = s.storage.alarmAt
  failure = null
  await wake()
  assert.deepEqual(api.chamadas.at(-1).corpo.tracks, [{ mid: '10' }])
  assert.ok(Number.isFinite(reservation().fim))
})

for (const expired of [false, true]) test('renegotiation respects operation ownership, expired=' + expired, async t => {
  const { s, sessao, answer } = await pendingAnswer()
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const original = fetch
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!url.endsWith('/renegotiate') || ++attempts > 1) return original(url, init)
    started.resolve()
    return resume.promise
  })
  const first = answer()
  await started.promise
  if (expired) {
    const est = await s.storage.get('sfu')
    est.sessoes[sessao].ocupada.ate = 0
    await s.storage.put('sfu', est)
  }
  const duplicate = await answer()
  resume.resolve(expired ? Response.json({ errorCode: 'late' }) : Response.json({}))
  const result = await first
  assert.equal(duplicate.status, expired ? 200 : 409)
  assert.equal(attempts, expired ? 2 : 1)
  assert.equal(result.status, expired ? 409 : 200)
  assert.equal((await s.storage.get('sfu')).sessoes[sessao].pend, null)
})

test('the alarm expires every due socket before waiting for SFU cleanup', async t => {
  const s = montar()
  const old = await s.entra({ sub: 'old' })
  const a = await s.entra({ sub: 'a' }), b = await s.entra({ sub: 'b' })
  const live = await s.entra({ sub: 'live' })
  await publishMic(s, old)
  await publishMic(s, a)
  api.falhar = path => path.endsWith('/tracks/close')
  await s.webSocketClose(old, 1000)
  api.falhar = null

  // A previous close is due for retry at the same time as two expirations.
  const now = s.storage.alarmAt
  t.mock.method(Date, 'now', () => now)
  a.att.exp = b.att.exp = nowS()
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const original = fetch
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/tracks/close')) { started.resolve(); await resume.promise }
    return original(url, init)
  })
  const alarm = s.alarm()
  await started.promise
  try {
    for (const ws of [a, b]) {
      assert.equal(ws.att, null)
      assert.deepEqual(ws.fechado, [1000, 'acesso expirado'])
    }
    assert.deepEqual(live.msgs.filter(m => m.t === 'peer-left').slice(-2).map(m => m.id), [a.id, b.id])
  } finally {
    resume.resolve()
    await alarm
  }
  assert.equal((await s.storage.get('sfu')).fechamentos, undefined)
  assert.equal(s.storage.alarmAt, live.att.exp * 1000)
})

test('a new call retains pending closures until the SFU confirms session expiry', async t => {
  const { s, b, sessao } = await pendingAnswer()
  const reservation = () => Object.values(orcamento.storage.saved.get('reservas'))[0]
  api.falhar = path => path.endsWith('/tracks/close')
  await s.webSocketClose(b, 1000)
  const next = montar({ storage: s.storage })
  await next.entra({ cap: null })
  await next.esperar()
  assert.equal(reservation().fim, null)
  const now = s.storage.alarmAt
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.endsWith('/' + sessao + '/tracks/close'))
    return Response.json({ errorCode: 'session_error' }, { status: 410 })
  })
  await next.alarm()
  assert.ok(Number.isFinite(reservation().fim))
})
