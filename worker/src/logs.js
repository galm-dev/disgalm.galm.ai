// Structured logs. Always write to the Worker console; with BETTERSTACK_TOKEN
// and BETTERSTACK_HOST (secrets), also send one POST per batch to Better Stack.
// The Workers free plan lacks Logpush, so this module sends the logs itself.
// Galm rule: never include names, emails, tokens, TURN credentials or raw IPs;
// connection id and sub (UUID) are allowed.
export async function enviarLogs(env, linhas) {
  if (!linhas.length) return
  for (const l of linhas) console.log(JSON.stringify(l))
  if (!env?.BETTERSTACK_TOKEN || !env?.BETTERSTACK_HOST) return
  try {
    const r = await fetch(`https://${env.BETTERSTACK_HOST.replace(/^https?:\/\//, '')}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.BETTERSTACK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(linhas),
    })
    if (!r.ok) console.log('Better Stack: HTTP', r.status)
  } catch (e) { console.log('Better Stack failed:', e.message) }
}

export const linhaWorker = (evento, campos) =>
  ({ dt: new Date().toISOString(), message: evento, origem: 'worker', evento, ...campos })
