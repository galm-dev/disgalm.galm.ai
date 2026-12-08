// The client is index.html plus its scripts, without a bundler. Tests run all
// in one context in page order, like the browser: classic scripts share global
// scope. auth.js and ruido.js are omitted; tests stub what they need from them.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const publico = nome => new URL(`../public/${nome}`, import.meta.url)
const FORA = new Set(['auth.js', 'ruido.js'])

const html = readFileSync(publico('index.html'), 'utf8')
export const externos = [...html.matchAll(/<script src="\/([\w-]+\.js)"><\/script>/g)].map(m => m[1])
export const inline = html.split('<script>')[1].split('</script>')[0]
export const scripts = [
  ...externos.filter(n => !FORA.has(n)).map(n => readFileSync(publico(n), 'utf8')),
  inline,
]

export function rodarCliente(state) {
  for (const s of scripts) runInNewContext(s, state)
  return state
}

export const lerPublico = nome => readFileSync(publico(nome), 'utf8')
