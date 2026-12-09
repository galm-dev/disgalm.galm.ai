// Decide what desktop-release.yml publishes (following t3code, see
// desktop/docs/estudo-t3code-distribuicao.md §2):
//   nightly  — scheduled hourly, but publishes only if there is a new commit
//              since the last nightly and 6 h have passed; manual dispatch
//              skips the 6 h. Version <base>-nightly.<YYYYMMDD>.<run>, prerelease.
//   stable   — manual dispatch rebuilds the last nightly commit using the
//              desktop/package.json version. A pushed v<version> tag uses
//              its commit and must match package.json.
// Writes publicar, canal, versao and sha to $GITHUB_OUTPUT.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const env = process.env
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
const repo = env.GITHUB_REPOSITORY
const HORAS = 6

async function releases() {
  const r = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=50`, {
    headers: { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
  })
  if (!r.ok) throw new Error(`releases: HTTP ${r.status}`)
  return r.json()
}
const shaDaTag = tag => { try { return git('rev-list', '-n', '1', tag) } catch { return null } }

function saida(o) {
  for (const [k, v] of Object.entries(o)) {
    console.log(`${k}=${v}`)
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`)
  }
}

const base = JSON.parse(readFileSync('desktop/package.json', 'utf8')).version
const evento = env.GITHUB_EVENT_NAME
const canal = evento === 'push' ? 'stable' : evento === 'schedule' ? 'nightly' : env.CANAL || 'nightly'
const head = git('rev-parse', 'HEAD')
const todas = await releases()
const nightlies = todas.filter(r => r.prerelease && /-nightly\./.test(r.tag_name))
const ultimoNightly = nightlies.sort((a, b) => new Date(b.published_at) - new Date(a.published_at))[0]

if (canal === 'nightly') {
  if (evento === 'schedule' && ultimoNightly) {
    const shaUltimo = shaDaTag(ultimoNightly.tag_name)
    const horas = (Date.now() - new Date(ultimoNightly.published_at)) / 36e5
    if (shaUltimo === head) { console.log('nothing new since', ultimoNightly.tag_name); saida({ publicar: false }); process.exit(0) }
    if (horas < HORAS) { console.log(`last nightly was ${horas.toFixed(1)} h ago`); saida({ publicar: false }); process.exit(0) }
  }
  const data = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  saida({ publicar: true, canal, versao: `${base}-nightly.${data}.${env.GITHUB_RUN_NUMBER}`, sha: head })
} else {
  if (todas.some(r => r.tag_name === `v${base}`)) throw new Error(`release v${base} already exists: increase the version in desktop/package.json`)
  let sha = head
  if (evento === 'push') {
    const tag = env.GITHUB_REF_NAME
    if (tag !== `v${base}`) throw new Error(`tag ${tag} does not match desktop/package.json (${base})`)
  } else if (ultimoNightly) {
    // Promote the commit that ran as nightly, not the current HEAD.
    sha = shaDaTag(ultimoNightly.tag_name) || head
    console.log('promoting', ultimoNightly.tag_name)
  }
  saida({ publicar: true, canal, versao: base, sha })
}
