import { test } from 'node:test'
import { loadWorker } from './worker.js'
import assert from 'node:assert/strict'


class Socket {
  constructor() { this.msgs = []; this.att = null }
  serializeAttachment(a) { this.att = structuredClone(a) }
  deserializeAttachment() { return this.att }
  send(m) { this.msgs.push(JSON.parse(m)) }
  close(code, reason) { this.fechado = [code, reason] }
  ultima(t) { return this.msgs.filter(m => m.t === t).at(-1) }
}
globalThis.WebSocketPair = class { constructor() { this[0] = new Socket(); this[1] = new Socket() } }
globalThis.WebSocketRequestResponsePair = class { constructor(req, res) { Object.assign(this, { req, res }) } }
globalThis.Response = class {
  constructor(corpo, init) { this.body = corpo; this.status = 200; Object.assign(this, init) }
  static json(body, init) { const response = new this(JSON.stringify(body), init); response.json = async () => body; return response }
}
const { Sala } = await loadWorker()

function sala(sockets = []) {
  const saved = new Map()
  const ctx = {
    auto: null,
    storage: { alarmAt: null, saved, async get(key) { return saved.get(key) },
      async put(key, value) { saved.set(key, value) },
      async setAlarm(value) { this.alarmAt = value }, async deleteAlarm() { this.alarmAt = null } },
    setWebSocketAutoResponse(par) { this.auto = par },
    acceptWebSocket(ws) { sockets.push(ws) },
    getWebSockets: () => sockets.filter(ws => !ws.fechado),
    getWebSocketAutoResponseTimestamp: ws => ws.pingEm ? new Date(ws.pingEm) : null,
  }
  const s = new Sala(ctx, {})
  s.sockets = sockets
  s.entra = async (params) => {
    const q = new URLSearchParams({ sala: 'galm', ...params })
    const r = await s.fetch({ url: `https://x/ws?${q}`,
      headers: new Headers({ 'x-disgalm-exp': String(Math.floor(Date.now() / 1000) + 600),
        'x-disgalm-role': 'member', 'x-disgalm-sub': params.sub || 'person-1' }) })
    return r.webSocket === undefined ? null : sockets.at(-1)
  }
  return { s, ctx }
}

test('heartbeat responds without waking the object', () => {
  const { ctx } = sala()
  assert.equal(ctx.auto.req, '{"t":"ping"}')
  assert.equal(ctx.auto.res, '{"t":"pong"}')
})

test('non-signal frames are ignored without effects even with an expired or missing sender', async t => {
  const frames = ['{', '', 'null', 'false', 'true', '0', '42', '"signal"', '[]', '[null]',
    '[{"t":"signal"}]', '{}', '{"t":"join"}', '{"t":null}', '{"t":"desconhecido"}']
  for (const estado of ['ativo', 'expirado', 'ausente']) {
    for (const bruto of frames) await t.test(`${estado}: ${JSON.stringify(bruto)}`, async () => {
      const a = new Socket(), b = new Socket()
      const exp = Math.floor(Date.now() / 1000) + 600
      a.att = estado === 'ausente' ? null : { id: 'a', exp: estado === 'expirado' ? 1 : exp }
      b.att = { id: 'b', exp }
      const { s, ctx } = sala([a, b])
      const chamadas = []
      for (const nome of ['get', 'put', 'setAlarm', 'deleteAlarm']) {
        const original = ctx.storage[nome].bind(ctx.storage)
        ctx.storage[nome] = (...args) => { chamadas.push([nome, ...args]); return original(...args) }
      }
      const antes = structuredClone([a, b])
      await s.webSocketMessage(a, bruto)
      assert.deepEqual(structuredClone([a, b]), antes)
      assert.deepEqual(chamadas, [])
      assert.equal(ctx.storage.alarmAt, null)
      assert.equal(ctx.storage.saved.size, 0)
    })
  }
})

test('signal only forwards between live peers', async t => {
  for (const estado of ['ativo', 'destino desconhecido', 'destino expirado', 'expirado', 'ausente']) {
    await t.test(estado, async () => {
      const a = new Socket(), b = new Socket(), c = new Socket()
      const exp = Math.floor(Date.now() / 1000) + 600
      a.att = estado === 'ausente' ? null : { id: 'a', exp: estado === 'expirado' ? 1 : exp }
      b.att = { id: 'b', exp: estado === 'destino expirado' ? 1 : exp }
      c.att = { id: 'c', exp }
      const { s, ctx } = sala([a, b, c])
      const chamadas = []
      for (const nome of ['get', 'put', 'setAlarm', 'deleteAlarm']) {
        const original = ctx.storage[nome].bind(ctx.storage)
        ctx.storage[nome] = (...args) => { chamadas.push([nome, ...args]); return original(...args) }
      }
      const data = { candidate: 'ice sintético' }
      await s.webSocketMessage(a, JSON.stringify({ t: 'signal', to: estado === 'destino desconhecido' ? 'x' : 'b', data }))
      assert.deepEqual(a.msgs, [])
      if (estado === 'expirado') {
        assert.deepEqual(a.fechado, [1000, 'acesso expirado'])
        assert.equal(a.att, null)
        assert.deepEqual(b.msgs, [{ t: 'peer-left', id: 'a', volta: false }])
        assert.deepEqual(c.msgs, b.msgs)
        assert.deepEqual(chamadas, [['setAlarm', exp * 1000]])
      } else {
        assert.equal(a.fechado, undefined)
        assert.deepEqual(b.msgs, estado === 'ativo' ? [{ t: 'signal', from: 'a', data }] : [])
        assert.deepEqual(c.msgs, [])
        assert.deepEqual(chamadas, [])
      }
      assert.equal(ctx.storage.saved.size, 0)
    })
  }
})

test('ordinary join: welcome to the joiner, peer-join to existing peers', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const b = await s.entra({ nome: 'B', aba: 'aba-b' })
  const idA = a.ultima('welcome').id
  assert.deepEqual(b.ultima('welcome').peers.map(({ id, name }) => ({ id, name })), [{ id: idA, name: 'A' }])
  assert.equal(b.ultima('welcome').retomada, false)
  assert.equal(a.ultima('peer-join').name, 'B')
})

test('same tab reconnecting with its id resumes without departure and sends peer-back', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const b = await s.entra({ nome: 'B', aba: 'aba-b' })
  const idB = b.ultima('welcome').id
  const b2 = await s.entra({ nome: 'B', aba: 'aba-b', id: idB })
  assert.deepEqual(b.fechado, [1000, 'substituída'])
  assert.equal(b2.ultima('welcome').id, idB)
  assert.equal(b2.ultima('welcome').retomada, true)
  assert.equal(a.ultima('peer-left'), undefined)
  assert.equal(a.ultima('peer-back').id, idB)
  // The replaced socket closing later does not generate a departure.
  await s.webSocketClose(b, 1006)
  assert.equal(a.ultima('peer-left'), undefined)
})

test('the replaced socket learns whether its own page or another one took over', async () => {
  const { s } = sala()
  const first = await s.entra({ nome: 'A', aba: 'aba-a', pagina: 'p1' })
  const id = first.ultima('welcome').id
  const again = await s.entra({ nome: 'A', aba: 'aba-a', pagina: 'p1', id })
  assert.deepEqual(first.fechado, [1000, 'reconectada'])
  const duplicated = await s.entra({ nome: 'A', aba: 'aba-a', pagina: 'p2' })
  assert.deepEqual(again.fechado, [1000, 'substituída'])
  assert.equal(duplicated.fechado, undefined)
})

test('F5: the same tab without the id removes the ghost and joins as a new person', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const b = await s.entra({ nome: 'B', aba: 'aba-b' })
  const idB = b.ultima('welcome').id
  const b2 = await s.entra({ nome: 'B', aba: 'aba-b' })
  assert.deepEqual(a.msgs.filter(m => m.t === 'peer-left'), [{ t: 'peer-left', id: idB, volta: false }])
  assert.notEqual(b2.ultima('welcome').id, idB)
  assert.equal(b2.ultima('welcome').peers.length, 1)
  assert.equal(a.ultima('peer-join').id, b2.ultima('welcome').id)
})

// P11: A's volume choice for B follows B's tab, which survives F5. Send the
// hash, never the raw tab: otherwise anyone in the room could replace B.
test('F5: B’s new tab reaches others with the same hash, without the raw tab', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const b = await s.entra({ nome: 'B', aba: 'aba-b' })
  const hashB = a.ultima('peer-join').abaHash
  assert.match(hashB, /^[0-9a-f]{16}$/)
  assert.match(b.ultima('welcome').peers[0].abaHash, /^[0-9a-f]{16}$/)
  await s.entra({ nome: 'B', aba: 'aba-b' })
  assert.equal(a.ultima('peer-join').abaHash, hashB)
  const c = await s.entra({ nome: 'C', aba: 'aba-c' })
  assert.notEqual(a.ultima('peer-join').abaHash, hashB)
  assert.deepEqual(c.ultima('welcome').peers.map(p => p.abaHash).slice(1), [hashB])
  const allMessages = JSON.stringify([...a.msgs, ...b.msgs, ...c.msgs])
  assert.ok(!/aba-[abc]/.test(allMessages), allMessages)
})

test('tab hash changes by room and is absent without a tab', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  await s.entra({ nome: 'B', aba: 'aba-b' })
  const outra = sala().s
  const x = await outra.entra({ nome: 'X', aba: 'aba-x', sala: 'outra' })
  await outra.entra({ nome: 'B', aba: 'aba-b', sala: 'outra' })
  assert.notEqual(x.ultima('peer-join').abaHash, a.ultima('peer-join').abaHash)
  await s.entra({ nome: 'Antigo' })
  assert.equal('abaHash' in a.ultima('peer-join'), false)
})

test('after object restart, the id resumes even with nobody in the room', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a', id: 'abcd1234' })
  assert.equal(a.ultima('welcome').id, 'abcd1234')
  assert.equal(a.ultima('welcome').retomada, true)
})

test('an id used by another tab is not taken over', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const idA = a.ultima('welcome').id
  const intruder = await s.entra({ nome: 'X', aba: 'aba-x', id: idA })
  assert.notEqual(intruder.ultima('welcome').id, idA)
  assert.equal(a.fechado, undefined)
})

test('a ghost without heartbeat leaves with volta=true; an old client without aba is exempt', async () => {
  const { s } = sala()
  const velho = await s.entra({ nome: 'Antigo' })
  const vivo = await s.entra({ nome: 'Vivo', aba: 'aba-v' })
  const fantasma = await s.entra({ nome: 'F', aba: 'aba-f' })
  for (const ws of [velho, vivo, fantasma]) ws.att.desde -= 120_000
  vivo.pingEm = Date.now() - 10_000
  const idF = fantasma.ultima('welcome').id

  const novo = await s.entra({ nome: 'N', aba: 'aba-n' })
  assert.deepEqual(fantasma.fechado, [1000, 'sem batimento'])
  assert.equal(velho.fechado, undefined)
  assert.equal(vivo.fechado, undefined)
  assert.deepEqual(vivo.ultima('peer-left'), { t: 'peer-left', id: idF, volta: true })
  assert.deepEqual(novo.ultima('welcome').peers.map(p => p.name), ['Antigo', 'Vivo'])
})

test('a full room accepts the subprotocol, warns and closes with 1013', async () => {
  const { s } = sala()
  for (const n of ['A', 'B', 'C', 'D']) await s.entra({ nome: n, aba: `aba-${n}` })
  const r = await s.fetch({ url: 'https://x/ws?sala=galm&nome=E&aba=aba-e',
    headers: new Headers({ 'x-disgalm-exp': String(Math.floor(Date.now() / 1000) + 600),
      'x-disgalm-role': 'member', 'x-disgalm-sub': 'person-1' }) })
  // Without the returned subprotocol, the browser rejects upgrade and loses 'cheia'.
  assert.equal(r.status, 101)
  assert.equal(r.headers['sec-websocket-protocol'], 'disgalm')
  const e = s.sockets.at(-1)
  assert.deepEqual(e.ultima('cheia'), { t: 'cheia' })
  assert.deepEqual(e.fechado, [1013, 'sala cheia'])
})

test('a ghost does not occupy a slot in a full room', async () => {
  const { s } = sala()
  const four = []
  for (const n of ['A', 'B', 'C', 'D']) four.push(await s.entra({ nome: n, aba: `aba-${n}` }))
  four[3].att.desde -= 120_000
  const e = await s.entra({ nome: 'E', aba: 'aba-e' })
  assert.equal(e.ultima('cheia'), undefined)
  assert.equal(e.ultima('welcome').peers.length, 3)
})

test('close 1000/1001 is departure; 1006, 4000 and error are disconnects', async () => {
  const { s } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const testCases = [[1001, false], [1000, false], [1006, true], [4000, true]]
  for (const [code, volta] of testCases) {
    const b = await s.entra({ nome: 'B', aba: `aba-${code}` })
    await s.webSocketClose(b, code)
    assert.equal(a.ultima('peer-left').volta, volta, `código ${code}`)
  }
  const c = await s.entra({ nome: 'C', aba: 'aba-c' })
  await s.webSocketError(c)
  assert.equal(a.ultima('peer-left').volta, true)
})

test('expired passkey closes signaling and notifies the room', async () => {
  const { s, ctx } = sala()
  const a = await s.entra({ nome: 'A', aba: 'aba-a' })
  const b = await s.entra({ nome: 'B', aba: 'aba-b' })
  assert.ok(ctx.storage.alarmAt > Date.now())
  b.att.exp = Math.floor(Date.now() / 1000) - 1
  await s.alarm()
  assert.deepEqual(b.fechado, [1000, 'acesso expirado'])
  assert.deepEqual(a.ultima('peer-left'), { t: 'peer-left', id: b.ultima('welcome').id, volta: false })
})

test('a present member creates a 24-hour invitation for multiple guests; a guest cannot create one', async () => {
  const { s } = sala()
  const invite = sub => s.fetch({ url: 'https://x/invite', method: 'POST',
    headers: new Headers({ 'x-disgalm-sub': sub }) })
  assert.equal((await invite('person-1')).status, 403)
  const member = await s.entra({ nome: 'Membro', aba: 'aba-m', sub: 'person-1' })
  const issued = await invite('person-1')
  const { token, expiresAt } = await issued.json()
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.ok(expiresAt > Math.floor(Date.now() / 1000) + 86000)
  assert.equal((await invite('other-person')).status, 403)
  const check = value => s.fetch({ url: 'https://x/guest/check', method: 'POST',
    headers: new Headers({ 'x-disgalm-guest-token': value }) })
  assert.equal((await check('bad')).status, 401)
  assert.equal((await check(token)).status, 200)
  const guest = async aba => {
    const response = await s.fetch({ url: `https://x/ws?nome=Convidado&aba=${aba}`, method: 'GET',
      headers: new Headers({ 'x-disgalm-role': 'guest', 'x-disgalm-guest-token': token }) })
    assert.equal(response.status, 101)
    return s.sockets.at(-1)
  }
  const a = await guest('aba-a')
  const b = await guest('aba-b')
  assert.equal(a.att.role, 'guest')
  assert.equal(b.att.role, 'guest')
  assert.equal((await invite('')).status, 403)
  assert.equal(member.att.role, 'member')
  s.ctx.storage.saved.set([...s.ctx.storage.saved.keys()].find(k => k.startsWith('invite:')), Math.floor(Date.now() / 1000) - 1)
  assert.equal((await check(token)).status, 401)
})

test('join records whether each peer shares the public IP, without names or IPs in logs', async () => {
  const { s } = sala()
  const linhas = [], original = console.log
  console.log = l => linhas.push(l)
  try {
    const entra = (nome, aba, ip) => s.fetch({ url: `https://x/ws?sala=galm&nome=${nome}&aba=${aba}`,
      headers: new Headers({ 'x-disgalm-exp': String(Math.floor(Date.now() / 1000) + 600),
        'x-disgalm-role': 'member', 'x-disgalm-sub': 'person-1', 'cf-connecting-ip': ip }) })
    await entra('Fulana', 'aba-a', '203.0.113.7')
    await entra('Beltrana', 'aba-b', '203.0.113.7')
    await entra('Ciclana', 'aba-c', '198.51.100.9')
  } finally { console.log = original }
  const entradas = linhas.map(l => JSON.parse(l)).filter(l => l.evento === 'entrou')
  const [a, b, c] = entradas.map(e => e.id)
  assert.deepEqual(entradas[1].pares, [{ id: a, mesmoIpPublico: true }])
  assert.deepEqual(entradas[2].pares, [{ id: a, mesmoIpPublico: false }, { id: b, mesmoIpPublico: false }])
  assert.equal(entradas[0].sala, 'galm')
  const texto = linhas.join('\n')
  for (const forbidden of ['Fulana', 'Beltrana', 'Ciclana', '203.0.113.7', '198.51.100.9'])
    assert.ok(!texto.includes(forbidden), forbidden)
  assert.ok(c)
})
