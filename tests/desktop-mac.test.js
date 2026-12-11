import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { objetosParaExcluir } = require('../desktop/alvo.js')
const { Reamostrador } = require('../desktop/reamostrar.js')

const p = (pid, ppid, nome) => ({ pid, ppid, nome })
const procs = [
  p(1, 0, 'launchd'),
  p(500, 1, 'Disgalm'), p(501, 500, 'Disgalm Helper'),            // app and its audio service
  p(600, 1, 'Discord'), p(601, 600, 'Discord Helper (Renderer)'),  // Discord and children
  p(700, 1, 'Spotify'), p(800, 1, 'Google Chrome Helper'),
]
const audio = [
  { pid: 501, objeto: 41 }, { pid: 601, objeto: 42 }, { pid: 700, objeto: 43 }, { pid: 800, objeto: 44 }, { pid: 600, objeto: 45 },
]

test('Mac excludes the app and descendants and every Discord tree', () => {
  assert.deepEqual(objetosParaExcluir(procs, audio, { pidApp: 500 }), [41, 42, 45])
})

test('an audio process absent from the process list is not excluded', () => {
  assert.deepEqual(objetosParaExcluir(procs, [{ pid: 999, objeto: 50 }], { pidApp: 500 }), [])
})

// 1 kHz sine at 44.1 kHz in 512-frame packets → 48 kHz.
function sine(hz, taxa, n, desde = 0) {
  const a = new Float32Array(n * 2)
  for (let i = 0; i < n; i++) a[i * 2] = a[i * 2 + 1] = Math.sin(2 * Math.PI * hz * (desde + i) / taxa)
  return a
}

test('44.1 kHz becomes 48 kHz with the correct number of frames', () => {
  const r = new Reamostrador(48000)
  let saida = 0
  for (let k = 0; k < 100; k++) saida += r.processar(sine(1000, 44100, 512, k * 512), 44100).length / 2
  const esperado = 100 * 512 * 48000 / 44100
  assert.ok(Math.abs(saida - esperado) < 3, `${saida} vs ${esperado}`)
})

test('packet boundaries do not click: output follows the sine wave', () => {
  const r = new Reamostrador(48000)
  const allSamples = []
  for (let k = 0; k < 20; k++) allSamples.push(...r.processar(sine(1000, 44100, 441, k * 441), 44100))
  // Largest step between consecutive samples of a 1 kHz sine at 48 kHz ≈ 2π·1000/48000 ≈ 0.13.
  let worst = 0
  for (let i = 2; i < allSamples.length; i += 2) worst = Math.max(worst, Math.abs(allSamples[i] - allSamples[i - 2]))
  assert.ok(worst < 0.14, `step of ${worst}`)
})

test('the same rate passes through unchanged', () => {
  const a = sine(440, 48000, 480)
  assert.equal(new Reamostrador(48000).processar(a, 48000), a)
})
