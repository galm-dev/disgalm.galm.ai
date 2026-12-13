// Disgalm signaling on Cloudflare. Only forwards SDP/ICE; never handles media.
//
// One Durable Object per room. Ordinary Workers run in independent isolates:
// browsers could reach different instances and messages would never pass.
// idFromName(sala) brings them to the same place.
import { DurableObject } from 'cloudflare:workers'
import { bearer, session, sessionPaths, verifyAccess, websocketToken } from './auth.js'
import { readBody } from './corpo.js'
import { sendLogs, workerLine } from './logs.js'
import { TAG_MESH, TAG_SFU, TAXA_TURN, TTL_TURN_S, autorizarCom, coletarUso, releaseWith, budgetOf }
  from './orcamento.js'

export { Orcamento } from './orcamento.js'
import { CAPACITY, catalogo, callApi, endCall, retryClosures, clearPerson, novoEstado, operar, rotaSfu,
  rehearsalRoom, sfuConfigured } from './sfu.js'

const MAX = 4  // in mesh each person uploads to the other 3; beyond that upload cannot keep up
const INVITE_SECONDS = 24 * 60 * 60
const GUEST_COOKIE = '__Host-disgalm_guest'
const noStore = { 'cache-control': 'no-store' }
const roomName = url => (url.searchParams.get('sala') || '').trim().toLowerCase()
const validRoom = room => room.length > 0 && room.length <= 80
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)),
  n => n.toString(16).padStart(2, '0')).join('')
const tokenHash = async token => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(token))), n => n.toString(16).padStart(2, '0')).join('')
const guestCookie = req => /^([0-9a-f]{64})$/.exec((req.headers.get('cookie') || '')
  .split(';').map(s => s.trim()).find(s => s.startsWith(`${GUEST_COOKIE}=`))?.split('=')[1] || '')?.[1] || null
const roomObject = (env, room) => env.SALA.get(env.SALA.idFromName(room))
const internal = (url, method, headers = {}, body) => new Request(url, { method, headers, body })

// Browser events about its own connections. Limit batch and body size and
// accept only simple fields so one client cannot exhaust the quota.
const MAX_EVENTS = 100, MAX_BODY = 64 * 1024
// Invitation redemption: only {"token": 64 hex}.
const MAX_INVITE = 1024
const simpleField = v => v === null || ['string', 'number', 'boolean'].includes(typeof v)
function clearEvent(e) {
  if (!e || typeof e !== 'object' || typeof e.evento !== 'string') return null
  const out = {}
  for (const [k, v] of Object.entries(e).slice(0, 30)) {
    if (simpleField(v)) out[k] = typeof v === 'string' ? v.slice(0, 500) : v
    else if (Array.isArray(v) || typeof v === 'object') out[k] = JSON.stringify(v).slice(0, 2000)
  }
  return out
}

// Cloudflare TURN has no fixed username or password: expiring credentials are
// generated via API. The key id and API token are secrets and NEVER reach the
// browser; only the ephemeral username/password go to the client.
//
// The short TTL_TURN_S makes the budget guard effective within minutes: an
// expired credential stops being billed immediately and its allocation drops.
// customIdentifier separates TURN-to-SFU traffic in analytics, which is not
// charged again.
// https://developers.cloudflare.com/realtime/turn/generate-credentials/
const turnConfigured = env => !!(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN)
async function turnCloudflare(env, tag) {
  if (!turnConfigured(env)) return []
  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${env.CF_TURN_API_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TTL_TURN_S, customIdentifier: tag }),
      })
    if (!r.ok) { await sendLogs(env, [workerLine('turn_cloudflare_falhou', { status: r.status })]); return [] }
    return (await r.json()).iceServers || []
  } catch (e) {
    await sendLogs(env, [workerLine('turn_cloudflare_falhou', { erro: e.message })])
    return []
  }
}

// Home coturn as a second option. Having both is free and covers either being
// unreachable to a peer, a coturn failure mode never ruled out (only hairpin
// was tested).
const selfHostedTurn = env => {
  if (!env.TURN_HOST || !env.TURN_USER || !env.TURN_PASS) return []
  // If TURN_HOST is already Cloudflare, this entry would duplicate its addresses
  // with a nonexistent static password, causing dozens of 701 retries.
  if (/turn\.cloudflare\.com$/.test(env.TURN_HOST)) return []
  const host = `${env.TURN_HOST}:${env.TURN_PORT || '3478'}`
  return [{
    urls: [`turn:${host}?transport=udp`, `turn:${host}?transport=tcp`],
    username: env.TURN_USER, credential: env.TURN_PASS,
  }]
}

// Cloudflare TURN only when the budget permits it. If denied, the client keeps
// STUN (and free home coturn) and the reason goes in a header; the body remains
// the usual list understood by old clients.
async function env2ice(env, { sala, modo }) {
  let cf = [], negado = null
  if (turnConfigured(env)) {
    const sfu = modo === 'sfu'
    const r = await autorizarCom(env, { recurso: 'turn', op: 'ice', sala,
      // Relay to SFU is not billed as TURN: the reservation is on the subscription.
      reservas: sfu ? [] : [{ tipo: 'turn', bps: TAXA_TURN, duracao_ms: TTL_TURN_S * 1000 }] })
    if (r.ok) cf = await turnCloudflare(env, sfu ? TAG_SFU : TAG_MESH)
    else negado = r.motivo
  }
  const lista = [...cf, ...selfHostedTurn(env)]
  return { lista: lista.length ? lista : [{ urls: 'stun:stun.cloudflare.com:3478' }], negado, validade: cf.length ? TTL_TURN_S : null }
}

// Client heartbeat. Automatic response does not wake the hibernating object;
// the last response time per socket distinguishes live peers from ghosts.
const PING = '{"t":"ping"}', PONG = '{"t":"pong"}'
// Name an old client shows in place of a person (fits the tile's 24 characters).
const VERSION_WARNING = 'Recarregue o Disgalm'
const GHOST_MS = 60_000   // cliente pinga a cada 20 s: três batidas perdidas

export class Sala extends DurableObject {
  // Deliberately NO in-memory state. Hibernation unloads the object and any Map
  // would be empty on wake, making the room forget participants in long calls.
  // Everything derives from getWebSockets() and socket attachments, which survive.
  constructor(ctx, env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG))
  }

  #peers(except) {
    return this.ctx.getWebSockets()
      .filter(ws => ws !== except)
      .map(ws => ({ ws, a: ws.deserializeAttachment() }))
      .filter(p => p.a)
  }

  // The object has no request context: waitUntil keeps it alive for sending.
  #registrar(evento, fields) {
    const envio = sendLogs(this.env, [workerLine(evento, fields)])
    if (this.ctx.waitUntil) this.ctx.waitUntil(envio)
  }

  // An unsalted IPv4 SHA can be brute-forced; a random room salt prevents that.
  async #ipHash(req) {
    const ip = req.headers.get('cf-connecting-ip')
    if (!ip) return null
    let sal = await this.ctx.storage.get('sal-ip')
    if (!sal) await this.ctx.storage.put('sal-ip', sal = randomToken())
    return (await tokenHash(sal + ip)).slice(0, 16)
  }

  #envia(ws, obj) {
    try { ws.send(JSON.stringify(obj)) } catch {}
  }

  // ---------- SFU (phase 1, trial) ----------
  // Catalog and sessions live in storage (see sfu.js), not memory: the room
  // hibernates between operations.

  async #estadoSfu() {
    const est = await this.ctx.storage.get('sfu')
    return est ? structuredClone(est) : null
  }

  #contextoSfu(autor, sala) {
    return {
      autor,
      presentes: new Set(this.#peers().filter(p => p.a.modo === 'sfu').map(p => p.a.id)),
      carregar: () => this.#estadoSfu(),
      salvar: async est => {
        await this.ctx.storage.put('sfu', est)
        if (est.fechamentos) await this.#alarme(est)
      },
      api: (metodo, caminho, corpo) => callApi(this.env, metodo, caminho, corpo),
      registrar: (evento, fields) => this.#registrar(evento, { sala, ...fields }),
      difundir: est => {
        const msg = { t: 'sfu', versao: est.versao, fontes: catalogo(est) }
        for (const p of this.#peers()) if (p.a.modo === 'sfu') this.#envia(p.ws, msg)
      },
      agora: () => Date.now(),
      orcamento: {
        autorizar: pedido => autorizarCom(this.env, { sala, ...pedido }),
        liberar: pedido => releaseWith(this.env, pedido),
      },
    }
  }

  // A person who leaves permanently loses catalog sources. Call the API outside
  // the triggering exit's path.
  #saiuDoSfu(a, motivo) {
    if (a?.modo !== 'sfu') return
    const tarefa = clearPerson(this.#contextoSfu({ id: a.id }, a.sala), a.id, motivo).catch(e => console.log('sfu:', e.message))
    if (this.ctx.waitUntil) this.ctx.waitUntil(tarefa)
    return tarefa
  }

  // The requester must be the live connection with that id in this room, using
  // its welcome key before expiry and the same credential: member by sub, or
  // guest by an invitation that must still be valid.
  async #autorSfu(req, id) {
    if (!/^[0-9a-f]{8}$/.test(id || '')) return null
    const chave = req.headers.get('x-disgalm-sfu') || ''
    const p = this.#peers().find(p => p.a.id === id)
    const agora = Math.floor(Date.now() / 1000)
    const exp = Number(req.headers.get('x-disgalm-exp'))
    if (!p || p.a.modo !== 'sfu' || !p.a.chaveSfu || p.a.exp <= agora || !(exp > agora)) return null
    if (p.a.chaveSfu !== await tokenHash(chave)) return null
    const role = req.headers.get('x-disgalm-role')
    if (role !== p.a.role) return null
    if (role === 'member' && (!p.a.sub || req.headers.get('x-disgalm-sub') !== p.a.sub)) return null
    if (role === 'guest' && !await this.#guestExpiry(req.headers.get('x-disgalm-guest-token'))) return null
    return { id, exp: Math.min(exp, p.a.exp), sala: p.a.sala }
  }

  async #sfu(req) {
    let corpo = null
    try { corpo = await req.json() } catch {}
    const op = typeof corpo?.op === 'string' ? corpo.op.slice(0, 20) : null
    const autor = op && await this.#autorSfu(req, corpo.id)
    if (!autor) {
      this.#registrar('sfu_recusado', { sala: new URL(req.url).searchParams.get('sala'), op,
        motivo: op ? 'fora da sala' : 'pedido inválido' })
      return Response.json({ erro: op ? 'fora da sala' : 'pedido inválido' }, { status: op ? 403 : 400, headers: noStore })
    }
    const r = await operar(this.#contextoSfu(autor, autor.sala), op, corpo)
    if (r.status >= 400 && r.status !== 502)
      this.#registrar('sfu_recusado', { sala: autor.sala, id: autor.id, op, motivo: r.corpo.erro, status: r.status })
    return Response.json(r.corpo, { status: r.status, headers: noStore })
  }

  // Remove the socket without webSocketClose: without an attachment it leaves
  // #peers immediately, and the caller decides whether to announce departure.
  #descarta(p, motivo) {
    p.ws.serializeAttachment(null)
    try { p.ws.close(1000, motivo) } catch {}
  }

  // volta=true: the person disconnected and should resume the id. Others keep
  // media alive instead of tearing down the connection, which split the room.
  #avisaSaida(id, except, volta) {
    for (const p of this.#peers(except)) this.#envia(p.ws, { t: 'peer-left', id, volta })
  }

  async #alarme(est) {
    if (!est && sfuConfigured(this.env)) est = await this.#estadoSfu()
    const times = this.#peers().map(p => p.a.exp * 1000).filter(Number.isFinite)
    for (const entry of Object.values(est?.fechamentos || {})) times.push(entry.retry)
    if (times.length) await this.ctx.storage?.setAlarm(Math.min(...times))
    else await this.ctx.storage?.deleteAlarm()
  }

  async alarm() {
    const agora = Math.floor(Date.now() / 1000)
    const expirados = []
    // Expire sockets synchronously, before any awaited SFU call.
    for (const p of this.#peers()) {
      if (p.a.exp > agora) continue
      this.#descarta(p, 'acesso expirado')
      this.#avisaSaida(p.a.id, p.ws, false)
      expirados.push(p.a)
    }
    await retryClosures(this.#contextoSfu({}, null), await this.#estadoSfu())
    for (const a of expirados) await this.#saiuDoSfu(a, 'expirou')
    await this.#alarme()
  }

  async #guestExpiry(token) {
    if (!/^[0-9a-f]{64}$/.test(token || '')) return null
    const exp = await this.ctx.storage.get(`invite:${await tokenHash(token)}`)
    if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null
    return exp
  }

  #activeMember(p) {
    if (p.a.role !== 'member' || p.a.exp <= Math.floor(Date.now() / 1000)) return false
    const last = Math.max(p.a.desde || 0, this.ctx.getWebSocketAutoResponseTimestamp(p.ws)?.getTime() || 0)
    return !p.a.bate || Date.now() - last <= GHOST_MS
  }

  #hasMember() {
    return this.#peers().some(p => this.#activeMember(p))
  }

  async #invite(req) {
    const sub = req.headers.get('x-disgalm-sub')
    if (!sub || !this.#peers().some(p => p.a.sub === sub && this.#activeMember(p)))
      return new Response('entre na sala para convidar', { status: 403 })
    const token = randomToken()
    const exp = Math.floor(Date.now() / 1000) + INVITE_SECONDS
    await this.ctx.storage.put(`invite:${await tokenHash(token)}`, exp)
    return Response.json({ token, expiresAt: exp }, { headers: noStore })
  }

  async #checkGuest(req) {
    const exp = await this.#guestExpiry(req.headers.get('x-disgalm-guest-token'))
    if (!exp || !this.#hasMember()) return new Response('convite inválido ou sala vazia', { status: 401 })
    return Response.json({ exp }, { headers: noStore })
  }

  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/invite' && req.method === 'POST') return this.#invite(req)
    if (path === '/guest/check' && req.method === 'POST') return this.#checkGuest(req)
    if (path === '/sfu' && req.method === 'POST') return this.#sfu(req)
    // Current call mode for the TURN credential label. Count only people in the
    // room: state from an ended call does not apply.
    if (path === '/modo') return Response.json({ modo: this.#peers().some(p => p.a.modo === 'sfu') ? 'sfu' : 'mesh' })
    if (path !== '/ws') return new Response('não encontrado', { status: 404 })
    const role = req.headers.get('x-disgalm-role')
    let exp = Number(req.headers.get('x-disgalm-exp'))
    if (role === 'guest') {
      const guestExp = await this.#guestExpiry(req.headers.get('x-disgalm-guest-token'))
      if (!guestExp || !this.#hasMember()) return new Response('convite inválido ou sala vazia', { status: 401 })
      exp = guestExp
    } else if (role !== 'member') return new Response('acesso negado', { status: 401 })
    if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000))
      return new Response('acesso expirado', { status: 401 })
    const q = new URL(req.url).searchParams
    const sala = (q.get('sala') || '').slice(0, 80)
    const nome = (q.get('nome') || 'anon').slice(0, 24)
    const aba = (q.get('aba') || '').slice(0, 64)
    const resume = /^[0-9a-f]{8}$/.test(q.get('id') || '') ? q.get('id') : null
    const [cliente, servidor] = Object.values(new WebSocketPair())

    // acceptWebSocket, not servidor.accept(): this enables hibernation.
    // Measured 2026-08-17: 0.02 GB-s versus 48.63 GB-s per connection minute
    // with servidor.accept().
    this.ctx.acceptWebSocket(servidor)

    // Ghosts: half-open connections still listed by the runtime. Apply only to
    // clients that ping (bate=true); older clients without heartbeat are exempt.
    const agora = Date.now()
    for (const p of this.#peers(servidor)) {
      if (p.a.exp <= Math.floor(agora / 1000)) {
        this.#descarta(p, 'acesso expirado')
        this.#avisaSaida(p.a.id, servidor, false)
        this.#saiuDoSfu(p.a, 'expirou')
        continue
      }
      const ultimo = Math.max(p.a.desde || 0, this.ctx.getWebSocketAutoResponseTimestamp(p.ws)?.getTime() || 0)
      if (p.a.bate && agora - ultimo > GHOST_MS) {
        this.#registrar('fantasma', { sala: p.a.sala, id: p.a.id, semBatimentoS: Math.round((agora - ultimo) / 1000) })
        this.#descarta(p, 'sem batimento')
        this.#avisaSaida(p.a.id, servidor, true)
        this.#saiuDoSfu(p.a, 'fantasma')
      }
    }

    // Same tab again. With the old id, this is reconnection and the old socket
    // is replaced. Without it, the page reloaded and the old person left.
    for (const p of this.#peers(servidor)) {
      if (!aba || p.a.aba !== aba) continue
      this.#descarta(p, 'substituída')
      this.#registrar('substituida', { sala: p.a.sala, id: p.a.id, retomada: p.a.id === resume })
      if (p.a.id !== resume) {
        this.#avisaSaida(p.a.id, servidor, false)
        this.#saiuDoSfu(p.a, 'substituida')
      }
    }

    // Every client requests the 'disgalm' subprotocol. Without it in the
    // response the browser rejects the upgrade, including a full-room response:
    // 'cheia' never arrives and the client reconnects forever seeing only 1006.
    const accept = () => new Response(null, { status: 101, webSocket: cliente,
      headers: { 'sec-websocket-protocol': 'disgalm' } })

    const alreadyPresent = this.#peers(servidor)
    if (alreadyPresent.length >= MAX) {
      this.#registrar('cheia', { sala, papel: role, naSala: alreadyPresent.length })
      this.#envia(servidor, { t: 'cheia' })
      servidor.close(1013, 'sala cheia')
      return accept()
    }

    // Resuming the id preserves other peers' RTCPeerConnections: media never
    // depended on WebSocket. After object restart nobody has the id, so restore
    // it there too.
    const retomada = !!resume && !alreadyPresent.some(p => p.a.id === resume)
    const id = retomada ? resume : crypto.randomUUID().slice(0, 8)

    // Call mode is chosen by whoever opens an empty room and lasts until empty.
    // SFU requires a trial-listed room and a capable client; others, including
    // old clients, use mesh. Resumption in a seemingly empty room (object
    // restarted) continues the previous call.
    const capable = (q.get('cap') || '').split(',').includes(CAPACITY)
    let sfu = await this.#estadoSfu()
    let aviso = null
    if (!alreadyPresent.length && !(retomada && sfu)) {
      const previous = sfu
      // Trial room denied by budget: the whole call uses mesh and sharing stays direct.
      let wantsSfu = rehearsalRoom(this.env, sala) && capable
      if (wantsSfu) {
        const r = await autorizarCom(this.env, { recurso: 'sfu', op: 'chamada', sala })
        if (!r.ok) { wantsSfu = false; aviso = 'sfu_cota' }
      }
      sfu = novoEstado(wantsSfu ? 'sfu' : 'mesh', crypto.randomUUID().slice(0, 8))
      // The reason applies to the whole call: later joiners are notified too.
      if (aviso) sfu.aviso = aviso
      const close = previous && endCall(previous, sfu, Date.now())
      await this.ctx.storage.put('sfu', sfu)
      if (close) {
        const tarefa = close(this.#contextoSfu({ id }, sala)).catch(e => console.log('sfu:', e.message))
        if (this.ctx.waitUntil) this.ctx.waitUntil(tarefa)
      }
    }
    const modo = sfu?.modo === 'sfu' ? 'sfu' : 'mesh'
    // A non-SFU client in an SFU call would see nobody. Without changing the
    // protocol, send a welcome containing a fictional person named with the
    // warning, then close with 'substituída', which stops retries since adff869.
    // Clients sending 'join' without 'aba' predate that and receive 'cheia',
    // which also stops the loop.
    if (modo === 'sfu' && !capable) {
      this.#registrar('sfu_recusado', { sala, op: 'entrar', motivo: 'cliente sem SFU' })
      if (q.has('aba')) {
        this.#envia(servidor, { t: 'welcome', id: crypto.randomUUID().slice(0, 8), retomada: false,
          peers: [{ id: '00000000', name: VERSION_WARNING }] })
        servidor.close(4001, 'substituída')
      } else {
        this.#envia(servidor, { t: 'cheia', motivo: 'versao' })
        servidor.close(1013, 'cliente sem SFU')
      }
      return accept()
    }
    // The key binds gateway HTTP calls to this connection; only its hash stays.
    const chave = modo === 'sfu' ? randomToken() : null
    // Only the comparison leaves here: two phones behind the same NAT require
    // hairpin or relay. The IP is hashed and never logged.
    const ipHash = await this.#ipHash(req)
    const sub = role === 'member' ? req.headers.get('x-disgalm-sub') : null
    // The tab survives F5; the id does not. Others store their chosen volume
    // for the person by this hash, which cannot impersonate the tab.
    const abaHash = aba ? (await tokenHash(`volume:${sala}:${aba}`)).slice(0, 16) : null
    servidor.serializeAttachment({ id, nome, aba, abaHash, desde: agora, bate: q.has('aba'), exp, role, sub, ipHash, sala,
      modo, ...(chave && { chaveSfu: await tokenHash(chave) }) })
    await this.#alarme()
    this.#registrar(retomada ? 'voltou' : 'entrou', { sala, id, papel: role, sub, naSala: alreadyPresent.length + 1, modo,
      pares: alreadyPresent.map(p => ({ id: p.a.id, mesmoIpPublico: !!ipHash && p.a.ipHash === ipHash })) })

    this.#envia(servidor, {
      t: 'welcome', id, retomada,
      peers: alreadyPresent.map(p => ({ id: p.a.id, name: p.a.nome, ...(p.a.abaHash && { abaHash: p.a.abaHash }) })),
      // Older clients ignore the fields below and stay in mesh.
      protocolo: 1, modo, ...(sfu?.aviso && { aviso: sfu.aviso }),
      ...(chave && { sfu: { chave, versao: sfu.versao, fontes: catalogo(sfu) } }),
    })
    for (const p of alreadyPresent)
      this.#envia(p.ws, { t: retomada ? 'peer-back' : 'peer-join', id, name: nome, ...(abaHash && { abaHash }) })

    return accept()
  }

  async webSocketMessage(ws, bruto) {
    let m
    try { m = JSON.parse(bruto) } catch { return }
    if (m?.t !== 'signal') return          // 'join' vem do cliente compartilhado; ignorar
    const eu = ws.deserializeAttachment()
    if (!eu) return
    const agora = Math.floor(Date.now() / 1000)
    if (eu.exp <= agora) {
      this.#descarta({ ws, a: eu }, 'acesso expirado')
      this.#avisaSaida(eu.id, ws, false)
      await this.#alarme()
      return
    }
    // A recipient can expire while an earlier alarm is still cleaning up the SFU.
    for (const p of this.#peers(ws))
      if (p.a.id === m.to && p.a.exp > agora)
        return this.#envia(p.ws, { t: 'signal', from: eu.id, data: m.data })
  }

  // 1000 and 1001 mean real departure: Sair, closed tab, F5. The rest (1006
  // network outage, 4000 client heartbeat, error) are disconnects.
  async webSocketClose(ws, code) { await this.#saiu(ws, code !== 1000 && code !== 1001, code) }
  async webSocketError(ws) { await this.#saiu(ws, true, 'erro') }

  async #saiu(ws, volta, motivo) {
    const a = ws.deserializeAttachment()
    if (!a) return
    ws.serializeAttachment(null)
    this.#registrar('saiu', { sala: a.sala, id: a.id, motivo: String(motivo), volta })
    this.#avisaSaida(a.id, ws, volta)
    if (!volta) await this.#saiuDoSfu(a, 'saiu')
    await this.#alarme()
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    const room = roomName(url)
    const sameOrigin = req.headers.get('Origin') === url.origin

    if (url.pathname === '/invite') {
      if (req.method !== 'POST') return new Response('método inválido', { status: 405 })
      if (!sameOrigin) return new Response('origem inválida', { status: 403 })
      const claims = await verifyAccess(bearer(req))
      if (!claims) return new Response('acesso negado', { status: 401 })
      if (!validRoom(room)) return new Response('sala inválida', { status: 400 })
      return roomObject(env, room).fetch(internal(`${url.origin}/invite`, 'POST', { 'x-disgalm-sub': claims.sub }))
    }

    if (url.pathname === '/guest/redeem' || url.pathname === '/guest/session') {
      const redeem = url.pathname === '/guest/redeem'
      if (req.method !== (redeem ? 'POST' : 'GET')) return new Response('método inválido', { status: 405 })
      if (redeem && !sameOrigin) return new Response('origem inválida', { status: 403 })
      if (!validRoom(room)) return new Response('sala inválida', { status: 400 })
      let token = guestCookie(req)
      if (redeem) {
        if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
          return new Response('conteúdo inválido', { status: 415 })
        const corpo = await readBody(req, MAX_INVITE).catch(() => '')
        if (corpo === null) return new Response('pedido grande demais', { status: 413 })
        try { token = JSON.parse(corpo)?.token } catch { token = null }
      }
      if (!/^[0-9a-f]{64}$/.test(token || '')) return new Response('convite inválido', { status: 401, headers: noStore })
      const check = await roomObject(env, room).fetch(internal(`${url.origin}/guest/check`, 'POST',
        { 'x-disgalm-guest-token': token }))
      if (!check.ok) return new Response('convite inválido ou sala vazia', { status: 401, headers: noStore })
      const { exp } = await check.json()
      const headers = new Headers(noStore)
      if (redeem) headers.set('set-cookie', `${GUEST_COOKIE}=${token}; Path=/; Max-Age=${Math.max(0, exp - Math.floor(Date.now() / 1000))}; HttpOnly; Secure; SameSite=Lax`)
      return Response.json({ room, expiresAt: exp }, { headers })
    }

    // Member by bearer; guest by cookie valid for this room.
    const quem = async () => {
      const claims = await verifyAccess(bearer(req))
      if (claims) return { papel: 'member', sub: claims.sub, exp: claims.exp }
      const token = guestCookie(req)
      if (!validRoom(room) || !token) return null
      const check = await roomObject(env, room).fetch(internal(`${url.origin}/guest/check`, 'POST',
        { 'x-disgalm-guest-token': token }))
      if (!check.ok) return null
      const { exp } = await check.json()
      return { papel: 'guest', sub: null, exp, convite: token }
    }

    if (url.pathname === '/sfu') {
      if (!validRoom(room)) return new Response('sala inválida', { status: 400 })
      return rotaSfu(req, env, { sala: room, mesmaOrigem: sameOrigin, identificar: quem,
        objeto: roomObject(env, room), origem: url.origin })
    }

    if (url.pathname === '/ice') {
      if (!await quem()) return new Response('acesso negado', { status: 401, headers: noStore })
      // Current call mode determines the credential label.
      let modo = 'mesh'
      if (validRoom(room)) try {
        modo = (await (await roomObject(env, room).fetch(internal(`${url.origin}/modo`, 'GET'))).json()).modo
      } catch {}
      const { lista, negado, validade } = await env2ice(env, { sala: validRoom(room) ? room : null, modo })
      // Validity determines when to fetch again. If denied, retry much later.
      return Response.json(lista, { headers: { ...noStore, 'x-disgalm-ice-validade': String(validade ?? 600),
        ...(negado && { 'x-disgalm-relay': `negado;${negado}` }) } })
    }

    if (url.pathname === '/telemetria') {
      if (req.method !== 'POST') return new Response('método inválido', { status: 405 })
      if (!sameOrigin) return new Response('origem inválida', { status: 403 })
      if (!validRoom(room)) return new Response('sala inválida', { status: 400 })
      const autor = await quem()
      if (!autor) return new Response('acesso negado', { status: 401, headers: noStore })
      const corpo = await readBody(req, MAX_BODY)
      if (corpo === null) return new Response('lote grande demais', { status: 413 })
      let eventos
      try { eventos = JSON.parse(corpo)?.eventos } catch {}
      if (!Array.isArray(eventos)) return new Response('lote inválido', { status: 400 })
      const linhas = eventos.slice(0, MAX_EVENTS).map(clearEvent).filter(Boolean).map(e => ({
        ...e, dt: typeof e.dt === 'string' ? e.dt : new Date().toISOString(), message: e.evento,
        origem: 'navegador', sala: room, papel: autor.papel, sub: autor.sub,
      }))
      ctx.waitUntil(sendLogs(env, linhas))
      return new Response(null, { status: 204, headers: noStore })
    }

    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket')
        return new Response('esperava um upgrade de websocket', { status: 426 })
      if (!sameOrigin)
        return new Response('origem inválida', { status: 403 })
      const claims = await verifyAccess(websocketToken(req))
      const token = claims ? null : guestCookie(req)
      if (!claims && !token) return new Response('acesso negado', { status: 401 })
      if (!claims && req.headers.get('sec-websocket-protocol')?.trim() !== 'disgalm')
        return new Response('protocolo inválido', { status: 400 })
      if (!validRoom(room)) return new Response('sala inválida', { status: 400 })
      const headers = new Headers(req.headers)
      headers.delete('x-disgalm-exp')
      headers.delete('x-disgalm-sub')
      headers.delete('x-disgalm-role')
      headers.delete('x-disgalm-guest-token')
      headers.set('x-disgalm-role', claims ? 'member' : 'guest')
      if (claims) {
        headers.set('x-disgalm-exp', String(claims.exp))
        headers.set('x-disgalm-sub', claims.sub)
      } else headers.set('x-disgalm-guest-token', token)
      return roomObject(env, room).fetch(new Request(req, { headers }))
    }

    if (sessionPaths.includes(url.pathname)) return session(req, url)

    if (url.pathname === '/auth/callback') {
      const response = await env.ASSETS.fetch(new Request(new URL('/', url), req))
      const headers = new Headers(response.headers)
      headers.set('cache-control', 'no-store')
      headers.set('referrer-policy', 'no-referrer')
      return new Response(response.body, { status: response.status, headers })
    }

    return env.ASSETS.fetch(req)
  },

  // Cron from wrangler.toml: measure TURN and SFU, send turn_uso to Better Stack
  // and store the snapshot in the account budget.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const r = await coletarUso(env, new Date(controller.scheduledTime))
      if (!r) return
      await sendLogs(env, r.linhas)
      if (r.snapshot.completo) await budgetOf(env)?.gravarSnapshot(r.snapshot)
    })())
  },
}
