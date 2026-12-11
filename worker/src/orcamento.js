// Cloudflare Realtime free-tier budget: 1,000 GB monthly egress shared by SFU
// and TURN, with no Cloudflare spending cap. The decision is to pay nothing,
// so our own guard stops new SFU publications and subscriptions at 90% of
// protected usage, and /ice stops issuing Cloudflare TURN credentials at 98%.
// https://developers.cloudflare.com/realtime/sfu/platform/pricing/
//
// One object per account (idFromName('conta')), not per room: the allowance
// covers the whole account. It stores the latest usage snapshot and reservations
// authorized but not yet measured. No timer: collection runs from the hourly
// cron and, if the snapshot expires, on a request at most once per 5 min.
//
// Protected usage = measured TURN + TURN reservations since measurement
//                 + SFU (greater of measured usage and subscription ceilings)
//                 + future SFU reservations + margin.
// A missing, incomplete, previous-month or over-75-minute-old snapshot denies
// all billable use. An error does not count as zero usage.
//
// Unmeasured mode (without CF_ACCOUNT_ID/CF_ANALYTICS_TOKEN):
// Cloudflare TURN is not blocked, as before the budget, and SFU counts only
// what the gateway authorized (subscription ceilings × time), with the same
// 90% limit. This total lives in storage reservations and resets each UTC month.
// Adding the secrets restores measured mode without code changes.
import { DurableObject } from 'cloudflare:workers'
import { sendLogs, workerLine } from './logs.js'

export const QUOTA_BYTES = 1000e9
export const THRESHOLDS = { sfu: 0.90, turn: 0.98 }
export const VALIDADE_MS = 75 * 60_000
export const MARGIN_BYTES = 10e9
// Short-lived TURN credential: on expiry Cloudflare stops charging immediately
// and soon drops the allocation (TURN FAQ). The client renews beforehand.
// https://developers.cloudflare.com/realtime/turn/faq/
export const TTL_TURN_S = 300
// Per-second byte ceilings used for reservations, not averages: SFU forwards
// what the publisher sends, and the largest screen preset is 25 Mbps.
export const TAXAS = { mic: 0.5e6 / 8, 'tela-audio': 0.5e6 / 8, camera: 2.5e6 / 8, 'tela-video': 30e6 / 8 }
// What a mesh client can download by relay in a four-person room (three screens
// on the Equilíbrio preset with headroom). Calibrate with relay_bytes.
export const TAXA_TURN = 50e6 / 8
// TURN-to-SFU traffic is not charged twice: credentials for SFU calls carry
// this label and are excluded from the TURN total.
// https://developers.cloudflare.com/realtime/turn/faq/
export const TAG_SFU = 'disgalm-sfu'
export const TAG_MESH = 'disgalm'

const MIN_COLLECT_MS = 5 * 60_000
const COALESCE_MS = 10 * 60_000
const HOUR = 3600_000

export const withMeasurement = env => !!(env?.CF_ACCOUNT_ID && env?.CF_ANALYTICS_TOKEN)

// Snapshot for unmeasured mode: nothing measured, always valid, with the
// entire month covered only by reservations.
const snapshotWithoutMeasurement = agora => ({ mes: monthOf(agora), coletado_em: agora, medido_ate: startOfMonth(agora),
  completo: true, turn_bytes: 0, turn_bytes_sfu: 0, sfu_bytes: null, sfu_fonte: 'estimativa' })

const monthOf = t => new Date(t).toISOString().slice(0, 7)
const startOfMonth = t => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) }
const gb = b => Math.round(b / 1e9 * 1000) / 1000
const pct = b => Math.round(b / QUOTA_BYTES * 10000) / 100

// ---------- collection ----------
//
// TURN: callsTurnUsageAdaptiveGroups dataset, documented at
// https://developers.cloudflare.com/realtime/turn/analytics/ (also grouped by
// customIdentifier to separate SFU credentials).
// SFU: callsUsageAdaptiveGroups exists in the GraphQL Analytics schema
// (appId, datetimeHour dimensions; egressBytes sum), but not Cloudflare's
// documentation. SFU usage therefore never falls below the ceiling of monthly
// gateway-authorized subscriptions; if the query fails, use that ceiling alone.

const GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql'
const TURN_USAGE = `query ($conta: string!, $de: Date!, $ate: Date!) {
  viewer { accounts(filter: { accountTag: $conta }) {
    callsTurnUsageAdaptiveGroups(limit: 10000, filter: { date_geq: $de, date_leq: $ate }) {
      dimensions { datetimeHour customIdentifier }
      sum { egressBytes ingressBytes }
    }
  } }
}`
const SFU_USAGE = `query ($conta: string!, $de: Date!, $ate: Date!) {
  viewer { accounts(filter: { accountTag: $conta }) {
    callsUsageAdaptiveGroups(limit: 10000, filter: { date_geq: $de, date_leq: $ate }) {
      dimensions { datetimeHour }
      sum { egressBytes }
    }
  } }
}`

async function consultar(env, query, variables, dataset) {
  let r
  try {
    r = await fetch(GRAPHQL, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  } catch (e) { return { erro: String(e.message).slice(0, 500) } }
  if (!r.ok) return { status: r.status }
  const corpo = await r.json().catch(() => null)
  if (corpo?.errors?.length) return { erro: corpo.errors.map(e => e.message).join('; ').slice(0, 500) }
  const grupos = corpo?.data?.viewer?.accounts?.[0]?.[dataset]
  return Array.isArray(grupos) ? { grupos } : { erro: `resposta sem ${dataset}` }
}

// Return log lines (turn_uso as before, and failures) and the budget snapshot.
// Return null without analytics secrets.
export async function coletarUso(env, agora = new Date()) {
  if (!env?.CF_ACCOUNT_ID || !env?.CF_ANALYTICS_TOKEN) return null
  const dia = d => d.toISOString().slice(0, 10)
  const monthStart = new Date(startOfMonth(agora))
  const currentHour = new Date(agora); currentHour.setUTCMinutes(0, 0, 0)
  const previousHour = new Date(currentHour - HOUR)
  const conta = env.CF_ACCOUNT_ID
  // One query returns the month (UTC) in hourly slices: their sum is cumulative
  // and the previous full hour is the period. At month rollover the previous
  // hour belongs to the prior month, so the query starts there.
  const turn = await consultar(env, TURN_USAGE,
    { conta, de: dia(new Date(Math.min(monthStart, previousHour))), ate: dia(agora) }, 'callsTurnUsageAdaptiveGroups')
  const sfu = await consultar(env, SFU_USAGE, { conta, de: dia(monthStart), ate: dia(agora) }, 'callsUsageAdaptiveGroups')

  const hora = g => Date.parse(g.dimensions?.datetimeHour)
  const ofMonth = g => hora(g) >= +monthStart
  const sum = (lista, field) => lista.reduce((t, g) => t + (g.sum?.[field] || 0), 0)
  const linhas = []
  if (!turn.grupos) linhas.push(workerLine('turn_uso_falhou', turn))
  else {
    const mes = turn.grupos.filter(ofMonth), period = turn.grupos.filter(g => hora(g) === +previousHour)
    const egress = sum(mes, 'egressBytes')
    linhas.push(workerLine('turn_uso', {
      periodo_inicio: previousHour.toISOString(), periodo_fim: currentHour.toISOString(),
      egress_bytes_periodo: sum(period, 'egressBytes'), ingress_bytes_periodo: sum(period, 'ingressBytes'),
      mes: monthOf(agora), egress_bytes_mes: egress, ingress_bytes_mes: sum(mes, 'ingressBytes'),
      egress_gb_mes: gb(egress), cota_gb: QUOTA_BYTES / 1e9, cota_pct: pct(egress),
    }))
  }
  if (!sfu.grupos) linhas.push(workerLine('sfu_uso_falhou', sfu))

  const turnMonth = turn.grupos?.filter(ofMonth) ?? []
  const fromSfu = g => g.dimensions?.customIdentifier === TAG_SFU
  return {
    linhas,
    snapshot: {
      mes: monthOf(agora),
      coletado_em: +agora,
      // The hour that just closed may not be complete in analytics: measurement
      // is valid only up to its start. Later usage remains covered by reservations.
      medido_ate: +previousHour,
      completo: !!turn.grupos,
      turn_bytes: sum(turnMonth.filter(g => !fromSfu(g)), 'egressBytes'),
      turn_bytes_sfu: sum(turnMonth.filter(fromSfu), 'egressBytes'),
      sfu_bytes: sfu.grupos ? sum(sfu.grupos.filter(ofMonth), 'egressBytes') : null,
      sfu_fonte: sfu.grupos ? 'graphql' : 'estimativa',
    },
  }
}

// ---------- account ----------

function validade(snapshot, agora) {
  if (!snapshot) return 'snapshot_ausente'
  if (!snapshot.completo) return 'snapshot_incompleto'
  // Month rollover: last month's snapshot says nothing about this month.
  if (snapshot.mes !== monthOf(agora)) return 'snapshot_vencido'
  if (agora - snapshot.coletado_em > VALIDADE_MS) return 'snapshot_vencido'
  return null
}

// Bytes of a reservation inside [de, ate). An open reservation (fim null) is
// an active subscription: count it to the next valid measurement horizon.
const trecho = (r, de, ate) => Math.max(0, Math.min(r.fim ?? Infinity, ate) - Math.max(r.inicio, de)) / 1000 * r.bps

export function avaliar({ snapshot, reservas = [], agora, recurso, novas = [] }) {
  const snapshotReason = validade(snapshot, agora)
  const monthStart = startOfMonth(agora)
  const horizon = agora + VALIDADE_MS
  const lista = [...reservas, ...novas]
  const turn = lista.filter(r => r.tipo === 'turn'), sfu = lista.filter(r => r.tipo === 'sfu')
  const measuredUntil = snapshotReason ? monthStart : Math.max(snapshot.medido_ate, monthStart)
  const sum = (rs, de, ate) => rs.reduce((t, r) => t + trecho(r, de, ate), 0)

  const turnBytes = (snapshotReason ? 0 : snapshot.turn_bytes) + sum(turn, measuredUntil, Infinity)
  // SFU: past usage is the greater of measurement and authorized ceiling; future uses reservations.
  const sfuPrevious = Math.max(snapshotReason ? 0 : snapshot.sfu_bytes ?? 0, sum(sfu, monthStart, agora))
  const sfuBytes = sfuPrevious + sum(sfu, agora, horizon)
  const reserveBytes = sum(novas, monthStart, horizon)
  const uso = turnBytes + sfuBytes + MARGIN_BYTES
  const threshold = THRESHOLDS[recurso] ?? 0
  return {
    ok: !snapshotReason && uso / QUOTA_BYTES < threshold,
    motivo: snapshotReason ?? (uso / QUOTA_BYTES < threshold ? null : 'limite'),
    uso_protegido_pct: pct(uso),
    cota_pct: snapshotReason ? null : pct(snapshot.turn_bytes + (snapshot.sfu_bytes ?? 0)),
    limiar_pct: threshold * 100,
    medicao_idade_s: snapshot ? Math.round((agora - snapshot.coletado_em) / 1000) : null,
    medicao_completa: !!snapshot?.completo,
    sfu_fonte: snapshot?.sfu_fonte ?? null,
    reserva_bytes: Math.round(reserveBytes),
  }
}

// Remove TURN covered by measurement; retain SFU until month end because it
// supports the estimate while the SFU dataset remains undocumented.
function prune(reservas, snapshot, agora) {
  const monthStart = startOfMonth(agora)
  const measuredUntil = validade(snapshot, agora) ? -Infinity : snapshot.medido_ate
  for (const [ref, r] of Object.entries(reservas)) {
    if (r.fim !== null && r.fim < monthStart) delete reservas[ref]
    else if (r.tipo === 'turn' && r.fim <= measuredUntil) delete reservas[ref]
  }
  return reservas
}

export class Orcamento extends DurableObject {
  #registrar(evento, fields) {
    const envio = sendLogs(this.env, [workerLine(evento, fields)])
    if (this.ctx.waitUntil) this.ctx.waitUntil(envio)
  }

  async #ler() {
    const [snapshot, reservas] = await Promise.all([this.ctx.storage.get('snapshot'), this.ctx.storage.get('reservas')])
    return { snapshot: snapshot ?? null, reservas: reservas ?? {} }
  }

  // Request = { recurso: 'sfu'|'turn', op, sala, reservas: [{ ref?, tipo, bps, duracao_ms? }] }.
  // A reservation without duration remains open until liberar().
  async autorizar(pedido = {}) {
    const agora = Date.now()
    const novas = (pedido.reservas ?? []).map((r, i) => ({
      // The requester's ref becomes a prefix: resubscribing to the same source
      // does not erase the previous reservation, which still counts this month.
      ref: `${String(r.ref ?? pedido.recurso).slice(0, 100)}#${agora.toString(36)}.${i}.${Math.random().toString(36).slice(2, 8)}`,
      tipo: r.tipo === 'turn' ? 'turn' : 'sfu', bps: Math.max(0, Number(r.bps) || 0), inicio: agora,
      fim: Number.isFinite(r.duracao_ms) ? agora + r.duracao_ms : null, sala: pedido.sala ?? null,
    }))
    if (!withMeasurement(this.env)) return this.#autorizarSemMedicao(pedido, novas, agora)
    await this.#registrarModo('medido', agora)
    let est = await this.#ler()
    let r = avaliar({ ...est, reservas: Object.values(est.reservas), agora, recurso: pedido.recurso, novas })
    if (!r.ok && r.motivo !== 'limite' && await this.#coletarSobDemanda(agora, r)) {
      est = await this.#ler()
      r = avaliar({ ...est, reservas: Object.values(est.reservas), agora, recurso: pedido.recurso, novas })
    }
    if (!r.ok) {
      await this.#bloqueio(pedido, r, agora)
      return r
    }
    // No external call between the read above and this write: two authorizations
    // cannot reserve against the same remaining capacity.
    est = await this.#ler()
    for (const n of novas) est.reservas[n.ref] = n
    await this.ctx.storage.put('reservas', prune(est.reservas, est.snapshot, agora))
    return { ...r, refs: novas.map(n => n.ref) }
  }

  async #autorizarSemMedicao(pedido, novas, agora) {
    const est = await this.#ler()
    const reservas = prune(est.reservas, null, agora)
    const snapshot = snapshotWithoutMeasurement(agora)
    const sfu = novas.filter(n => n.tipo === 'sfu')
    await this.#registrarModo('sem_medicao', agora, reservas)
    // TURN without blocking or reservations: without measurement there is no baseline.
    if (pedido.recurso === 'turn') return { ok: true, motivo: null, modo: 'sem_medicao', refs: [] }
    const r = { ...avaliar({ snapshot, reservas: Object.values(reservas), agora, recurso: pedido.recurso, novas: sfu }),
      cota_pct: null, medicao_idade_s: null, medicao_completa: false, modo: 'sem_medicao' }
    if (!r.ok) {
      await this.#bloqueio(pedido, r, agora)
      return r
    }
    for (const n of sfu) reservas[n.ref] = n
    await this.ctx.storage.put('reservas', reservas)
    return { ...r, refs: sfu.map(n => n.ref) }
  }

  // One event per UTC day in unmeasured mode, and one on mode changes.
  async #registrarModo(modo, agora, reservas) {
    const dia = new Date(agora).toISOString().slice(0, 10)
    const previous = await this.ctx.storage.get('modo')
    if (previous?.modo === modo && (modo === 'medido' || previous.dia === dia)) return
    await this.ctx.storage.put('modo', { modo, dia })
    const fields = { modo, modo_anterior: previous?.modo ?? null }
    if (modo === 'sem_medicao') {
      const r = avaliar({ snapshot: snapshotWithoutMeasurement(agora), reservas: Object.values(reservas ?? {}), agora, recurso: 'sfu' })
      const monthStart = startOfMonth(agora)
      const sfuMonth = Object.values(reservas ?? {}).filter(x => x.tipo === 'sfu')
        .reduce((t, x) => t + trecho(x, monthStart, agora), 0)
      Object.assign(fields, { mes: monthOf(agora), sfu_estimado_gb_mes: gb(sfuMonth), uso_protegido_pct: r.uso_protegido_pct,
        assinaturas_abertas: sfuMonth ? Object.values(reservas).filter(x => x.tipo === 'sfu' && x.fim === null).length : 0 })
    }
    this.#registrar('orcamento_modo', fields)
  }

  // Close open reservations (subscription ended): by the ref given to
  // autorizar, the returned ref, or by prefix.
  async liberar({ refs = [], prefixo = null } = {}) {
    const agora = Date.now()
    const est = await this.#ler()
    let n = 0
    for (const [ref, r] of Object.entries(est.reservas))
      if (r.fim === null && (refs.some(x => ref === x || ref.startsWith(`${x}#`)) || (prefixo && ref.startsWith(prefixo)))) {
        r.fim = agora
        n++
      }
    if (n) await this.ctx.storage.put('reservas', prune(est.reservas, est.snapshot, agora))
    return n
  }

  async gravarSnapshot(s) {
    const fields = ['coletado_em', 'medido_ate', 'turn_bytes']
    if (!s || typeof s.mes !== 'string' || fields.some(c => !Number.isFinite(s[c]))) return false
    const est = await this.#ler()
    if (est.snapshot && est.snapshot.coletado_em > s.coletado_em) return false
    const snapshot = { mes: s.mes, coletado_em: s.coletado_em, medido_ate: s.medido_ate, completo: !!s.completo,
      turn_bytes: s.turn_bytes, turn_bytes_sfu: Number(s.turn_bytes_sfu) || 0,
      sfu_bytes: Number.isFinite(s.sfu_bytes) ? s.sfu_bytes : null, sfu_fonte: s.sfu_fonte === 'graphql' ? 'graphql' : 'estimativa' }
    await this.ctx.storage.put('snapshot', snapshot)
    await this.ctx.storage.put('reservas', prune(est.reservas, snapshot, Date.now()))
    const r = avaliar({ snapshot, reservas: Object.values(est.reservas), agora: Date.now(), recurso: 'sfu' })
    this.#registrar('orcamento_snapshot', { mes: snapshot.mes, completo: snapshot.completo, sfu_fonte: snapshot.sfu_fonte,
      turn_gb: gb(snapshot.turn_bytes), turn_sfu_gb: gb(snapshot.turn_bytes_sfu),
      sfu_gb: snapshot.sfu_bytes === null ? null : gb(snapshot.sfu_bytes),
      uso_protegido_pct: r.uso_protegido_pct, reservas: Object.keys(est.reservas).length })
    return true
  }

  async estado() {
    const est = await this.#ler(), agora = Date.now()
    const medido = withMeasurement(this.env)
    const snapshot = medido ? est.snapshot : snapshotWithoutMeasurement(agora)
    return { ...avaliar({ snapshot, reservas: Object.values(est.reservas), agora, recurso: 'sfu' }),
      modo: medido ? 'medido' : 'sem_medicao', snapshot: est.snapshot, reservas: Object.keys(est.reservas).length }
  }

  // Collect outside cron: first deployment, failed cron, month rollover.
  async #coletarSobDemanda(agora, r) {
    const ultima = await this.ctx.storage.get('coleta_tentativa')
    if (ultima && agora - ultima < MIN_COLLECT_MS) return false
    await this.ctx.storage.put('coleta_tentativa', agora)
    this.#registrar('orcamento_snapshot_vencido', { motivo: r.motivo, medicao_idade_s: r.medicao_idade_s })
    const res = await coletarUso(this.env, new Date(agora))
    if (!res) return false
    const envio = sendLogs(this.env, res.linhas)
    if (this.ctx.waitUntil) this.ctx.waitUntil(envio)
    return res.snapshot.completo && await this.gravarSnapshot(res.snapshot)
  }

  // Consecutive identical denials become one line with a repetition count.
  async #bloqueio(pedido, r, agora) {
    const chave = `${pedido.recurso}|${pedido.op ?? ''}|${r.motivo}`
    const previous = await this.ctx.storage.get('bloqueio')
    if (previous?.chave === chave && agora - previous.desde < COALESCE_MS) {
      await this.ctx.storage.put('bloqueio', { ...previous, repeticoes: previous.repeticoes + 1 })
      return
    }
    await this.ctx.storage.put('bloqueio', { chave, desde: agora, repeticoes: 0 })
    this.#registrar('rota_cota_bloqueio', { operacao: pedido.op ?? pedido.recurso, recurso: pedido.recurso,
      sala: pedido.sala ?? null, motivo: r.motivo, cota_pct: r.cota_pct, uso_protegido_pct: r.uso_protegido_pct,
      limiar_pct: r.limiar_pct, medicao_idade_s: r.medicao_idade_s, medicao_completa: r.medicao_completa,
      sfu_fonte: r.sfu_fonte, reserva_bytes: r.reserva_bytes, acao: 'negado',
      repeticoes_anteriores: previous?.chave === chave ? previous.repeticoes : 0 })
  }
}

// Account object, or null without the binding (then all billable use is denied).
export const budgetOf = env => env?.ORCAMENTO ? env.ORCAMENTO.get(env.ORCAMENTO.idFromName('conta')) : null

// Safe query: a missing binding or call error denies, never grants.
export async function autorizarCom(env, pedido) {
  const o = budgetOf(env)
  if (!o) return { ok: false, motivo: 'sem_orcamento' }
  try { return await o.autorizar(pedido) } catch (e) { return { ok: false, motivo: 'erro', erro: String(e.message).slice(0, 200) } }
}
export async function releaseWith(env, pedido) {
  try { return await budgetOf(env)?.liberar(pedido) } catch { return 0 }
}
