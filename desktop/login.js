// Return from login in the system browser (RFC 8252, loopback redirect). The
// app listens on a free port at 127.0.0.1; the web /auth/callback page forwards
// the auth query here when state is "desktop.<port>.…". The code works only
// with the PKCE verifier retained by the app.
const http = require('node:http')

const PAGE = `<!doctype html><meta charset="utf-8"><title>Disgalm</title>
<style>body{font:16px system-ui;display:grid;place-items:center;height:90vh;margin:0}</style>
<p>Login feito. Pode fechar esta aba e voltar ao Disgalm.</p>`

// aoVoltar(query) receives the full query (code, state, iss or error) when
// state matches. One login may be pending at a time; the server stays up for
// the app's lifetime and responds only to /callback.
function criarRetorno(onReturn) {
  let esperado = null
  let porta = null
  const servidor = http.createServer((req, res) => {
    // Any page or local process can reach the port; a path like "//" does not parse.
    const url = URL.parse(req.url, 'http://127.0.0.1')
    if (req.method !== 'GET' || url?.pathname !== '/callback') return res.writeHead(404).end()
    const state = url.searchParams.get('state')
    if (!esperado || state !== esperado) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('Este login não foi pedido por este app. Tente entrar de novo pelo Disgalm.')
    }
    esperado = null
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(PAGE)
    onReturn(url.searchParams)
  })

  return {
    // Start the server once and return its port.
    async preparar() {
      if (porta) return porta
      await new Promise((ok, erro) => {
        servidor.once('error', erro)
        servidor.listen(0, '127.0.0.1', ok)
      })
      porta = servidor.address().port
      return porta
    },
    esperar(state) { esperado = state },
    fechar() { servidor.close() },
  }
}

// The app only opens auth's /authorize in the browser, with a redirect to
// the app origin and the state it just registered.
function urlDeLoginValida(href, state, origem, issuer = 'https://auth.galm.ai') {
  let u
  try { u = new URL(href) } catch { return false }
  return u.origin === issuer && u.pathname === '/authorize' &&
    u.searchParams.get('state') === state && /^desktop\.\d{4,5}\.[A-Za-z0-9_-]{16,}$/.test(state) &&
    u.searchParams.get('redirect_uri') === `${origem}/auth/callback`
}

module.exports = { criarRetorno, urlDeLoginValida }
