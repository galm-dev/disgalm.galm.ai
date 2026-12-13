// Cloudflare Realtime SFU gateway. The browser never calls the SFU API: it
// requests an operation below, the Worker authenticates the member or guest and
// forwards it to Sala, which checks the requester, room presence, session
// ownership and published subscription target before calling the API with the
// App Secret. Clients never see another person's sessionId or trackName; they
// request "person Y's source X" and Sala resolves it in the catalog.
//
// API: https://developers.cloudflare.com/realtime/sfu/api/
// Negotiation: https://developers.cloudflare.com/realtime/sfu/concepts/negotiation/
// Recipes: https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/
// Errors: https://developers.cloudflare.com/realtime/sfu/observability/error-codes/
// Limits: https://developers.cloudflare.com/realtime/sfu/platform/limits/
//
// Phase 1 is a trial: SFU starts only in SFU_SALAS rooms with SFU_APP_ID and
// SFU_APP_SECRET configured. Publish and subscribe first check the account
// budget (orcamento.js): above 90% protected usage or without valid measurement,
// they are denied. Each subscription reserves its source-type ceiling until closed.

const API = 'https://rtc.live.cloudflare.com/v1'

export const CAPACITY = 'sfu1'
export const OPS = ['sessao', 'publicar', 'assinar', 'renegociar', 'fechar', 'encerrar']
export const MAX_PEDIDO = 128 * 1024

const LIMITS = { sessoesPorPessoa: 2, fontesPorPessoa: 8, assinaturasPorSessao: 32, lote: 16, sdp: 96 * 1024 }
// An operation in progress or an SFU offer awaiting an answer holds the session.
// Its deadline is checked on the next operation, without a timer, so a client
// that disappears cannot hold the session forever.
const DEADLINE_MS = 15_000
const CLOSE_RETRY_MS = 30_000

export const sfuRooms = env => new Set(String(env?.SFU_SALAS || '')
  .split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean))
export const sfuConfigured = env => !!(env?.SFU_APP_ID && env?.SFU_APP_SECRET)
export const rehearsalRoom = (env, sala) => sfuConfigured(env) && sfuRooms(env).has(sala)

// ---------- browser input validation ----------

const RE_SOURCE = /^(?:(mic|camera)-\d{1,6}|(tela-\d{1,6})\/(video|audio))$/
const RE_ID = /^[0-9a-f]{8}$/
const RE_MID = /^\d{1,4}$/
const RE_STREAM = /^[\w{}.-]{1,80}$/
const RE_SESSION = /^[\w-]{8,64}$/

// Type comes from the id, not the client's claim: fontes.js constructs both together.
function readSource(id) {
  const m = RE_SOURCE.exec(id || '')
  if (!m) return null
  return m[1] ? { tipo: m[1] } : { tipo: `tela-${m[3]}`, tela: m[2] }
}

const validSdp = (sdp, tipo) => sdp && typeof sdp === 'object' && sdp.type === tipo &&
  typeof sdp.sdp === 'string' && sdp.sdp.length > 0 && sdp.sdp.length <= LIMITS.sdp

import { TAXAS } from './orcamento.js'
import { readBody } from './corpo.js'

const resposta = (status, corpo) => ({ status, corpo })
const erro = (status, motivo, extra) => resposta(status, { erro: motivo, ...extra })

// ---------- room state ----------
//
// One document under one DO storage key: it survives hibernation and is read
// and written without an external call between them, so operations do not
// interleave between get and put.
//   modo     'sfu' or 'mesh', chosen by whoever opens the call.
//   chamada  opaque id for continuous room occupancy.
//   versao   increments on each catalog change; clients discard old versions.
//   sessoes  sessionId → { dono, exp, ocupada, pend, mids: { mid → { tipo, fonte, dono } } }
//   pubs     'dono/fonte' → { dono, fonte, tipo, tela, stream, geracao, sessao, trackName, mid }

export const novoEstado = (modo, chamada) => ({ modo, chamada, versao: 1, sessoes: {}, pubs: {} })

// What clients see: no sessionId, trackName or mid.
export const catalogo = est => Object.values(est?.pubs || {}).map(p => ({
  dono: p.dono, fonte: p.fonte, tipo: p.tipo, stream: p.stream, geracao: p.geracao, ...(p.tela && { tela: p.tela }),
}))

// ---------- API call ----------

export async function callApi(env, metodo, caminho, corpo) {
  try {
    const r = await fetch(`${API}/apps/${encodeURIComponent(env.SFU_APP_ID)}${caminho}`, {
      method: metodo,
      headers: { authorization: `Bearer ${env.SFU_APP_SECRET}`, 'content-type': 'application/json' },
      ...(corpo !== undefined && { body: JSON.stringify(corpo) }),
    })
    let json = {}
    try { json = (await r.json()) || {} } catch {}
    return { status: r.status, ok: r.ok && !json.errorCode, json }
  } catch (e) {
    return { status: 0, ok: false, json: { errorCode: 'rede', errorDescription: String(e?.message || e).slice(0, 200) } }
  }
}

// Persist the MIDs outside the live catalog before contacting the SFU.
// A room can hibernate or start a new call while the old tracks still send.
function queueClose(est, sid, motivo, now) {
  const { dono, mids } = est.sessoes[sid]
  for (const [key, p] of Object.entries(est.pubs)) if (p.sessao === sid) delete est.pubs[key]
  delete est.sessoes[sid]
  est.fechamentos ??= {}
  est.fechamentos[sid] = { dono, motivo, mids: Object.keys(mids), retry: now + CLOSE_RETRY_MS }
}

const closed = item => item && (!item.errorCode || item.errorCode === 'close_track_error')

async function forceClose(c, sid, { dono, motivo, mids }) {
  let pending = []
  if (mids.length) {
    const r = await c.api('PUT', `/sessions/${sid}/tracks/close`, { tracks: mids.map(mid => ({ mid })), force: true })
    // Only the SFU can confirm session expiry. A room token expiring does not stop media.
    if (!(r.status === 410 && r.json.errorCode === 'session_error')) {
      const items = r.ok && Array.isArray(r.json.tracks) ? r.json.tracks : []
      pending = mids.filter(mid => !closed(items.find(t => t.mid === mid)))
      if (pending.length) c.registrar('sfu_api_erro', { op: 'fechar_forcado', motivo, status: r.status, codigo: r.json.errorCode ?? null })
    }
  }
  if (!pending.length) await c.orcamento.liberar({ prefixo: `sfu:${sid}:` })
  const est = await c.carregar()
  const entry = est?.fechamentos?.[sid]
  if (!entry) return
  if (pending.length) {
    entry.mids = pending
    entry.retry = c.agora() + CLOSE_RETRY_MS
  } else {
    delete est.fechamentos[sid]
    if (!Object.keys(est.fechamentos).length) delete est.fechamentos
    c.registrar('sfu_sessao_fechada', { id: dono, sessao: sid.slice(0, 8), motivo, mids: mids.length })
  }
  await c.salvar(est)
}

export async function retryClosures(c, est) {
  for (const [sid, entry] of Object.entries(est?.fechamentos || {}))
    if (entry.retry <= c.agora()) await forceClose(c, sid, entry)
}

// ---------- operations ----------
//
// c = { autor: { id, exp }, presentes: Set of room ids in SFU mode,
//       carregar(), salvar(est), api(metodo, caminho, corpo), registrar(evento, campos),
//       difundir(est), agora(), orcamento: { autorizar(pedido), liberar(pedido) } }

export async function operar(c, op, corpo) {
  if (!OPS.includes(op)) return erro(400, 'operação desconhecida')
  const est = await c.carregar()
  if (est?.modo !== 'sfu') return erro(409, 'sala sem SFU')
  if (op === 'sessao') return createSession(c, est)

  const sid = corpo?.sessao
  if (typeof sid !== 'string' || !RE_SESSION.test(sid)) return erro(400, 'sessão inválida')
  // Missing sessions and other people's sessions return the same response, so
  // the requester cannot discover others' ids.
  const s = est.sessoes[sid]
  if (!s || s.dono !== c.autor.id) return erro(403, 'sessão alheia')
  if (op === 'encerrar') return encerrar(c, est, sid)

  const agora = c.agora()
  const pendente = s.pend && s.pend.ate > agora
  if (s.ocupada?.ate > agora) return erro(409, 'sessão ocupada')
  if (op === 'renegociar') {
    if (!pendente) return erro(409, 'nada a renegociar')
  } else if (pendente) return erro(409, 'sessão ocupada')

  const fn = { publicar, assinar, renegociar, fechar }[op]
  return fn(c, est, sid, corpo)
}

// Mark the session busy before the external call and return reloaded state
// afterward. null means the session disappeared in the meantime (person left).
async function hold(c, est, sid, op, id) {
  est.sessoes[sid].ocupada = { op, id, ate: c.agora() + DEADLINE_MS }
  await c.salvar(est)
}
async function soltar(c, sid) {
  const est = await c.carregar()
  const s = est?.sessoes?.[sid]
  if (s) s.ocupada = null
  return { est, s }
}

async function giveUp(c, sid, r) {
  const { est, s } = await soltar(c, sid)
  if (s) await c.salvar(est)
  return r
}

function apiError(c, op, r) {
  c.registrar('sfu_api_erro', { id: c.autor.id, op, status: r.status, codigo: r.json.errorCode ?? null })
  return erro(502, 'SFU recusou', { codigo: r.json.errorCode ?? null })
}

async function createSession(c, est) {
  const mine = Object.values(est.sessoes).filter(s => s.dono === c.autor.id).length
  if (mine >= LIMITS.sessoesPorPessoa) return erro(429, 'sessões demais')
  const r = await c.api('POST', '/sessions/new')
  const sid = r.json.sessionId
  if (!r.ok || typeof sid !== 'string' || !RE_SESSION.test(sid)) return apiError(c, 'sessao', r)
  const depois = await c.carregar()
  // The call ended or the person left while the API responded: the session is
  // orphaned with no tracks and the SFU discards it automatically.
  if (depois?.modo !== 'sfu' || depois.chamada !== est.chamada || !c.presentes.has(c.autor.id))
    return erro(410, 'saiu da sala')
  depois.sessoes[sid] = { dono: c.autor.id, exp: c.autor.exp, criada: c.agora(), ocupada: null, pend: null, mids: {} }
  await c.salvar(depois)
  c.registrar('sfu_sessao_criada', { id: c.autor.id, sessao: sid.slice(0, 8) })
  return resposta(200, { sessao: sid })
}

// Budget denial: 503 with the reason, so the client can notify without retrying.
const deniedByQuota = r => erro(503, 'cota', { motivo: r.motivo, uso_protegido_pct: r.uso_protegido_pct ?? null })
const signatureRef = (sid, dono, fonte) => `sfu:${sid}:${dono}/${fonte}`

async function publicar(c, est, sid, corpo) {
  if (!validSdp(corpo.sdp, 'offer')) return erro(400, 'oferta inválida')
  const requested = corpo.fontes
  if (!Array.isArray(requested) || !requested.length || requested.length > LIMITS.lote) return erro(400, 'fontes inválidas')
  const s = est.sessoes[sid]
  const mine = Object.values(est.pubs).filter(p => p.dono === c.autor.id).length
  if (mine + requested.length > LIMITS.fontesPorPessoa) return erro(429, 'fontes demais')
  const novas = [], mids = new Set()
  for (const f of requested) {
    const lida = readSource(f?.fonte)
    if (!lida || !RE_MID.test(f.mid || '') || !RE_STREAM.test(f.stream || '') ||
        !Number.isInteger(f.geracao) || f.geracao < 1 || f.geracao > 1e6) return erro(400, 'fonte inválida')
    if (mids.has(f.mid) || s.mids[f.mid]) return erro(409, 'mid em uso')
    if (est.pubs[`${c.autor.id}/${f.fonte}`] || novas.some(n => n.fonte === f.fonte)) return erro(409, 'fonte já publicada')
    mids.add(f.mid)
    // trackName is ours, not the client's: owner and source, no personal data.
    novas.push({ dono: c.autor.id, fonte: f.fonte, ...lida, stream: f.stream, geracao: f.geracao,
      sessao: sid, mid: f.mid, trackName: `${c.autor.id}_${f.fonte.replace('/', '_')}` })
  }

  // Publishing creates no Cloudflare egress (ingress is free), but enables
  // subscriptions: above the limit, allow no new source. Lock the session
  // before checking, because the check is an external call.
  await hold(c, est, sid, 'publicar')
  const cota = await c.orcamento.autorizar({ recurso: 'sfu', op: 'publicar' })
  if (!cota.ok) return giveUp(c, sid, deniedByQuota(cota))
  const r = await c.api('POST', `/sessions/${sid}/tracks/new`, {
    sessionDescription: corpo.sdp,
    tracks: novas.map(n => ({ location: 'local', mid: n.mid, trackName: n.trackName })),
  })
  const { est: depois, s: s2 } = await soltar(c, sid)
  if (!s2) return erro(410, 'sessão encerrada')
  const items = Array.isArray(r.json.tracks) ? r.json.tracks : []
  const resultado = []
  let mudou = false
  for (const n of novas) {
    const item = items.find(t => t.trackName === n.trackName)
    const falha = !item ? (r.json.errorCode || 'sem resultado') : item.errorCode
    if (!falha && c.presentes.has(c.autor.id)) {
      s2.mids[n.mid] = { tipo: 'pub', fonte: n.fonte }
      depois.pubs[`${n.dono}/${n.fonte}`] = n
      mudou = true
    }
    resultado.push({ fonte: n.fonte, mid: n.mid, ...(falha && { erro: String(falha) }) })
    c.registrar('sfu_publicou', { id: c.autor.id, fonte: n.fonte, tipo: n.tipo, ok: !falha, codigo: falha || null })
  }
  if (mudou) depois.versao++
  await c.salvar(depois)
  if (mudou) c.difundir(depois)
  if (!r.ok && !items.length) return apiError(c, 'publicar', r)
  return resposta(200, { sdp: r.json.sessionDescription ?? null, fontes: resultado })
}

async function assinar(c, est, sid, corpo) {
  const alvos = corpo.alvos
  if (!Array.isArray(alvos) || !alvos.length || alvos.length > LIMITS.lote) return erro(400, 'alvos inválidos')
  const s = est.sessoes[sid]
  const assinadas = Object.values(s.mids).filter(m => m.tipo === 'sub')
  if (assinadas.length + alvos.length > LIMITS.assinaturasPorSessao) return erro(429, 'assinaturas demais')
  const pedidos = []
  for (const a of alvos) {
    if (!RE_ID.test(a?.dono || '') || !readSource(a.fonte)) return erro(400, 'alvo inválido')
    if (a.dono === c.autor.id) return erro(400, 'alvo é a própria pessoa')
    const pub = est.pubs[`${a.dono}/${a.fonte}`]
    // Only catalog entries from people currently in the room. A missing source
    // and a departed person's source both return the same 404.
    if (!pub || !c.presentes.has(a.dono)) return erro(404, 'fonte não publicada')
    if (assinadas.some(m => m.dono === a.dono && m.fonte === a.fonte) ||
        pedidos.some(p => p.pub === pub)) return erro(409, 'fonte já assinada')
    pedidos.push({ pub })
  }

  await hold(c, est, sid, 'assinar')
  // Each subscription reserves its type's ceiling until closed.
  const cota = await c.orcamento.autorizar({ recurso: 'sfu', op: 'assinar', reservas: pedidos.map(({ pub }) =>
    ({ ref: signatureRef(sid, pub.dono, pub.fonte), tipo: 'sfu', bps: TAXAS[pub.tipo] ?? TAXAS['tela-video'] })) })
  if (!cota.ok) return giveUp(c, sid, deniedByQuota(cota))
  const r = await c.api('POST', `/sessions/${sid}/tracks/new`, {
    tracks: pedidos.map(({ pub }) => ({ location: 'remote', sessionId: pub.sessao, trackName: pub.trackName })),
  })
  const { est: depois, s: s2 } = await soltar(c, sid)
  if (!s2) { await c.orcamento.liberar({ refs: cota.refs ?? [] }); return erro(410, 'sessão encerrada') }
  const items = Array.isArray(r.json.tracks) ? r.json.tracks : []
  const resultado = [], falhas = []
  for (const { pub } of pedidos) {
    const item = items.find(t => t.sessionId === pub.sessao && t.trackName === pub.trackName)
    const falha = !item ? (r.json.errorCode || 'sem resultado') : item.errorCode || (!RE_MID.test(item.mid || '') && 'sem mid')
    if (!falha) s2.mids[item.mid] = { tipo: 'sub', fonte: pub.fonte, dono: pub.dono }
    else falhas.push(signatureRef(sid, pub.dono, pub.fonte))
    resultado.push({ dono: pub.dono, fonte: pub.fonte, ...(falha ? { erro: String(falha) } : { mid: item.mid }) })
    c.registrar('sfu_assinou', { id: c.autor.id, dono: pub.dono, fonte: pub.fonte, ok: !falha, codigo: falha || null })
  }
  const renegociar = !!r.json.requiresImmediateRenegotiation && validSdp(r.json.sessionDescription, 'offer')
  if (renegociar) s2.pend = { ate: c.agora() + DEADLINE_MS }
  await c.salvar(depois)
  if (falhas.length) await c.orcamento.liberar({ refs: falhas })
  if (!r.ok && !items.length) return apiError(c, 'assinar', r)
  return resposta(200, { sdp: renegociar ? r.json.sessionDescription : null, renegociar, alvos: resultado })
}

async function renegociar(c, est, sid, corpo) {
  if (!validSdp(corpo.sdp, 'answer')) return erro(400, 'resposta inválida')
  const id = crypto.randomUUID()
  await hold(c, est, sid, 'renegociar', id)
  const r = await c.api('PUT', `/sessions/${sid}/renegotiate`, { sessionDescription: corpo.sdp })
  const depois = await c.carregar()
  const s2 = depois?.sessoes?.[sid]
  if (!s2) return erro(410, 'sessão encerrada')
  if (s2.ocupada?.id !== id || s2.ocupada.ate <= c.agora()) return erro(409, 'operação expirada')
  s2.ocupada = null
  if (!r.ok) {
    await encerrar(c, depois, sid)
    return apiError(c, 'renegociar', r)
  }
  s2.pend = null
  await c.salvar(depois)
  return resposta(200, {})
}

async function fechar(c, est, sid, corpo) {
  const mids = corpo.mids
  if (!Array.isArray(mids) || !mids.length || mids.length > LIMITS.assinaturasPorSessao) return erro(400, 'mids inválidos')
  const s = est.sessoes[sid]
  if (mids.some(m => typeof m !== 'string' || !s.mids[m]) || new Set(mids).size !== mids.length)
    return erro(403, 'mid alheio')
  if (corpo.sdp !== undefined && !validSdp(corpo.sdp, 'offer')) return erro(400, 'oferta inválida')

  // Remove from the catalog before closing so subscribers stop requesting the
  // source even if closing fails.
  let mudou = false
  for (const m of mids) {
    const ref = s.mids[m]
    if (ref.tipo === 'pub' && est.pubs[`${s.dono}/${ref.fonte}`]?.mid === m) {
      delete est.pubs[`${s.dono}/${ref.fonte}`]
      mudou = true
    }
  }
  if (mudou) est.versao++
  await hold(c, est, sid, 'fechar')
  if (mudou) c.difundir(est)

  const r = await c.api('PUT', `/sessions/${sid}/tracks/close`, {
    tracks: mids.map(mid => ({ mid })), force: !corpo.sdp, ...(corpo.sdp && { sessionDescription: corpo.sdp }),
  })
  const { est: depois, s: s2 } = await soltar(c, sid)
  if (!s2) return erro(410, 'sessão encerrada')
  const items = Array.isArray(r.json.tracks) ? r.json.tracks : []
  const released = []
  const resultado = mids.map(mid => {
    const item = items.find(t => t.mid === mid)
    // close_track_error: it no longer exists. This suffices for cleanup.
    const fechado = closed(item)
    if (fechado && s2.mids[mid]?.tipo === 'sub') released.push(signatureRef(sid, s2.mids[mid].dono, s2.mids[mid].fonte))
    if (fechado) delete s2.mids[mid]
    return { mid, ...(!fechado && { erro: String(item?.errorCode || r.json.errorCode || 'sem resultado') }) }
  })
  await c.salvar(depois)
  if (released.length) await c.orcamento.liberar({ refs: released })
  if (!r.ok && !items.length) return apiError(c, 'fechar', r)
  return resposta(200, { sdp: r.json.sessionDescription ?? null, mids: resultado })
}

async function encerrar(c, est, sid) {
  // Closing a subscriber alone must not trigger another catalog-based retry.
  const mudou = Object.values(est.pubs).some(p => p.sessao === sid)
  queueClose(est, sid, 'encerrar', c.agora())
  if (mudou) est.versao++
  await c.salvar(est)
  if (mudou) c.difundir(est)
  await forceClose(c, sid, est.fechamentos[sid])
  return resposta(200, {})
}

// A resumable outage does not come through here.
export async function clearPerson(c, id, motivo) {
  const est = await c.carregar()
  if (est?.modo !== 'sfu') return
  const ids = Object.keys(est.sessoes).filter(sid => est.sessoes[sid].dono === id)
  if (!ids.length) return
  for (const sid of ids) queueClose(est, sid, motivo, c.agora())
  est.versao++
  await c.salvar(est)
  c.difundir(est)
  for (const sid of ids) await forceClose(c, sid, est.fechamentos[sid])
}

export function endCall(previous, next, now) {
  const ids = Object.keys(previous.sessoes)
  for (const sid of ids) queueClose(previous, sid, 'chamada_nova', now)
  if (previous.fechamentos) next.fechamentos = previous.fechamentos
  return async c => {
    for (const sid of ids) await forceClose(c, sid, next.fechamentos[sid])
  }
}

// ---------- Worker route ----------
//
// The Worker only authenticates and forwards; Sala decides because it knows who
// is present. identificar() returns { papel, sub, exp, convite } or null.
export async function rotaSfu(req, env, { sala, mesmaOrigem, identificar, objeto, origem }) {
  if (req.method !== 'POST') return new Response('método inválido', { status: 405 })
  if (!mesmaOrigem) return new Response('origem inválida', { status: 403 })
  if (!rehearsalRoom(env, sala)) return new Response('sala sem SFU', { status: 404 })
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return new Response('conteúdo inválido', { status: 415 })
  const chave = req.headers.get('x-disgalm-sfu') || ''
  if (!/^[0-9a-f]{64}$/.test(chave)) return new Response('acesso negado', { status: 401 })
  const corpo = await readBody(req, MAX_PEDIDO)
  if (corpo === null) return new Response('pedido grande demais', { status: 413 })
  const autor = await identificar()
  if (!autor) return new Response('acesso negado', { status: 401 })
  const headers = new Headers({ 'content-type': 'application/json', 'x-disgalm-sfu': chave,
    'x-disgalm-role': autor.papel, 'x-disgalm-exp': String(autor.exp) })
  if (autor.papel === 'member') headers.set('x-disgalm-sub', autor.sub)
  else headers.set('x-disgalm-guest-token', autor.convite)
  return objeto.fetch(new Request(`${origem}/sfu?sala=${encodeURIComponent(sala)}`, { method: 'POST', headers, body: corpo }))
}
