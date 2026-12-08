// Local SFU trial entry point (tests/e2e/sfu.mjs). Real Sala and Orcamento
// (worker/src), real SFU app (SFU_APP_ID and SFU_APP_SECRET in .dev.vars, never
// committed), and login replaced by a fixed member. Without analytics secrets
// budget is unmeasured; with them /_e2e/orcamento stores a snapshot (turn_gb=N
// simulates usage). Never publish: it has no auth.
import { Sala, Orcamento } from '../../../worker/src/index.js'

export { Sala, Orcamento }

const AUTH = `(() => {
  const nome = new URL(location.href).searchParams.get('nome') || 'E2E'
  const sempre = async () => 'e2e'
  window.disgalmAuth = {
    ready: Promise.resolve(), login() {}, logout: async () => {}, accessToken: sempre,
    currentToken: () => 'e2e', isGuest: () => false, member: () => true, guestInvite: () => null,
    account: async () => ({ name: nome, email: nome.toLowerCase() + '@e2e', picture: null }),
  }
})()`

const membro = headers => {
  headers.set('x-disgalm-role', 'member')
  headers.set('x-disgalm-exp', String(Math.floor(Date.now() / 1000) + 3600))
  headers.set('x-disgalm-sub', 'e2e')
  return headers
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const sala = (url.searchParams.get('sala') || '').trim().toLowerCase()
    if (url.pathname === '/auth.js')
      return new Response(AUTH, { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' } })
    if (url.pathname === '/ice')
      return Response.json([{ urls: 'stun:stun.cloudflare.com:3478' }], { headers: { 'x-disgalm-ice-validade': '300' } })
    if (url.pathname === '/_e2e/orcamento') {
      const agora = Date.now(), hora = new Date(agora); hora.setUTCMinutes(0, 0, 0)
      const o = env.ORCAMENTO.get(env.ORCAMENTO.idFromName('conta'))
      // ?ler=1 only reads; without analytics secrets the snapshot is not used.
      if (url.searchParams.has('ler')) return Response.json(await o.estado())
      await o.gravarSnapshot({ mes: new Date(agora).toISOString().slice(0, 7), coletado_em: agora,
        medido_ate: +hora - 3600_000, completo: true, turn_bytes: Number(url.searchParams.get('turn_gb') || 0) * 1e9, turn_bytes_sfu: 0, sfu_bytes: 0, sfu_fonte: 'graphql' })
      return Response.json(await o.estado())
    }
    if (url.pathname === '/ws')
      return env.SALA.get(env.SALA.idFromName(sala)).fetch(new Request(req, { headers: membro(new Headers(req.headers)) }))
    if (url.pathname === '/sfu') {
      const headers = membro(new Headers({ 'content-type': 'application/json',
        'x-disgalm-sfu': req.headers.get('x-disgalm-sfu') || '' }))
      return env.SALA.get(env.SALA.idFromName(sala)).fetch(new Request(`${url.origin}/sfu?sala=${sala}`,
        { method: 'POST', headers, body: await req.text() }))
    }
    return env.ASSETS.fetch(req)
  },
}
