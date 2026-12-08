import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const codigo = readFileSync(new URL('../desktop/renderer/pcm-worklet.js', import.meta.url), 'utf8')
const TAXA = 48000

// Construct the processor with its PCM port connected to `empurrar(pcm)`.
function processador() {
  let Classe
  const avisos = []
  runInNewContext(codigo, {
    Float32Array, Math, currentTime: 0,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: m => avisos.push(m) } } },
    registerProcessor: (_, c) => { Classe = c },
  })
  const p = new Classe({ processorOptions: { taxa: TAXA, canais: 2 } })
  const porta = {}
  p.port.onmessage({ data: { porta } })
  return { p, avisos, empurrar: quadros => porta.onmessage({ data: pacote(quadros) }) }
}

// Interleaved stereo packet with a constant value per channel.
const pacote = quadros => Float32Array.from({ length: quadros * 2 }, (_, i) => (i % 2 ? -0.5 : 0.5))

function bloco(p) {
  const out = [new Float32Array(128), new Float32Array(128)]
  assert.equal(p.process([], [out]), true)
  return out
}

const silencioso = out => out[0].every(v => v === 0)

test('starts playback only with 80 ms queued and plays both channels', () => {
  const { p, empurrar } = processador()
  empurrar(480 * 7)                              // 70 ms
  assert.ok(silencioso(bloco(p)))
  empurrar(480)                                  // 80 ms
  const out = bloco(p)
  assert.ok(out[0].every(v => v === 0.5) && out[1].every(v => v === -0.5))
})

test('an empty queue produces silence and a warning, raising target by 20 ms up to 160', () => {
  const { p, avisos, empurrar } = processador()
  const engasgos = () => avisos.filter(a => a.engasgo !== undefined)
  // Deliver 10 ms and play four blocks (~10.7 ms): the queue periodically runs dry.
  while (engasgos().length < 5) {
    empurrar(480)
    for (let i = 0; i < 4; i++) bloco(p)
  }
  assert.deepEqual(engasgos().map(a => a.alvoMs), [100, 120, 140, 160, 160])
})

test('a burst above target + 160 ms discards excess and returns to target', () => {
  const { p, empurrar } = processador()
  empurrar(TAXA / 2)                             // 500 ms de uma vez
  assert.equal(p.n, Math.round(TAXA * 0.08))
})

test('a healthy queue does not underrun', () => {
  const { p, avisos, empurrar } = processador()
  empurrar(480 * 8)
  // 10 ms arrives every 3.75 blocks of 128: deliver 480 every 375 frames played.
  let tocado = 0, entregue = 480 * 8
  for (let i = 0; i < 2000; i++) {
    bloco(p)
    tocado += 128
    while (entregue - tocado < 480 * 2) { empurrar(480); entregue += 480 }
  }
  assert.equal(avisos.filter(a => a.engasgo !== undefined).length, 0)
})

// WASAPI clock 0.1% slower than AudioContext (measured in the VM: 1:1 reading
// emptied the queue roughly once per minute). The adjustable step holds it.
test('0.1% clock drift does not empty the queue in 2 minutes', () => {
  const { p, avisos, empurrar } = processador()
  const producao = 0.999
  let tocado = 0, entregue = 0
  empurrar(480 * 8); entregue = 480 * 8
  for (let i = 0; i < TAXA * 120 / 128; i++) {
    bloco(p)
    tocado += 128
    while (entregue < (tocado + 480 * 8) * producao) { empurrar(480); entregue += 480 }
  }
  assert.equal(avisos.filter(a => a.engasgo !== undefined).length, 0)
  const filaMs = p.n * 1000 / TAXA
  assert.ok(filaMs > 65 && filaMs < 100, `fila em ${filaMs} ms`)
})
