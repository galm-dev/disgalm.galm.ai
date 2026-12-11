// Load the Worker outside its runtime: replace 'cloudflare:workers' with a
// minimal base and copy worker/src modules as .mjs with adjusted imports.
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function loadWorker() {
  const pasta = mkdtempSync(join(tmpdir(), 'disgalm-worker-'))
  const src = new URL('../worker/src/', import.meta.url)
  for (const nome of readdirSync(src).filter(n => n.endsWith('.js'))) {
    const fonte = readFileSync(new URL(nome, src), 'utf8')
      .replace("import { DurableObject } from 'cloudflare:workers'",
        'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }')
      .replace(/from '\.\/([\w-]+)\.js'/g, "from './$1.mjs'")
    writeFileSync(join(pasta, nome.replace(/\.js$/, '.mjs')), fonte)
  }
  return { pasta, ...await import(join(pasta, 'index.mjs')) }
}

// Storage that clones on write and read, like the runtime.
export function createStorage() {
  const saved = new Map()
  return { saved, alarmAt: null,
    async get(k) { return structuredClone(saved.get(k)) }, async put(k, v) { saved.set(k, structuredClone(v)) },
    async delete(k) { return saved.delete(k) },
    async setAlarm(v) { this.alarmAt = v }, async deleteAlarm() { this.alarmAt = null } }
}

// Freshly collected current-month usage snapshot.
export const makeSnapshot = (fields = {}) => {
  const agora = Date.now()
  const hora = new Date(agora); hora.setUTCMinutes(0, 0, 0)
  return { mes: new Date(agora).toISOString().slice(0, 7), coletado_em: agora, medido_ate: +hora - 3600_000,
    completo: true, turn_bytes: 0, turn_bytes_sfu: 0, sfu_bytes: 0, sfu_fonte: 'graphql', ...fields }
}

// ORCAMENTO binding with the real object and in-memory storage. RPC becomes a
// direct method call. Default to measured mode (with analytics secrets) without
// on-demand collection, which would use the network; semMedicao: true removes
// secrets, coletar: true permits collection (with test-mocked fetch).
export function createBudget(Orcamento, { snapshot = makeSnapshot(), env, semMedicao = false, coletar = false } = {}) {
  env ??= semMedicao ? {} : { CF_ACCOUNT_ID: 'conta-teste', CF_ANALYTICS_TOKEN: 'token-teste' }
  const storage = createStorage()
  if (snapshot) storage.saved.set('snapshot', structuredClone(snapshot))
  if (!coletar) storage.saved.set('coleta_tentativa', Date.now())
  const tarefas = []
  const objeto = new Orcamento({ storage, waitUntil: p => tarefas.push(p) }, env)
  return { objeto, storage, tarefas, binding: { idFromName: n => n, get: () => objeto } }
}
