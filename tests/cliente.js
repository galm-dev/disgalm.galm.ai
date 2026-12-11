// The client is index.html plus its scripts, without a bundler. Tests run all
// in one context in page order, like the browser: classic scripts share global
// scope. auth.js and ruido.js are omitted; tests stub what they need from them.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const publicUrl = nome => new URL(`../public/${nome}`, import.meta.url)
const OUTSIDE = new Set(['auth.js', 'ruido.js'])

const html = readFileSync(publicUrl('index.html'), 'utf8')
export const externalScripts = [...html.matchAll(/<script src="\/([\w-]+\.js)"><\/script>/g)].map(m => m[1])
export const inline = html.split('<script>')[1].split('</script>')[0]
export const scripts = [
  ...externalScripts.filter(n => !OUTSIDE.has(n)).map(n => readFileSync(publicUrl(n), 'utf8')),
  inline,
]

export function runClient(state) {
  for (const s of scripts) runInNewContext(s, state)
  return state
}

export const readPublic = nome => readFileSync(publicUrl(nome), 'utf8')
