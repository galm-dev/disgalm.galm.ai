import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'

const asset = path => readFileSync(new URL('../public/' + path, import.meta.url))
const voice = i => 0.2 * (Math.sin(i / 50) + Math.sin(i / 25) / 2 + Math.sin(i / 16.67) / 3) * Math.sin(i / 4000)

for (const model of ['rnnoise', 'deepfilter']) {
  test(model + ' skips inference while muted and resumes without buffered speech', () => {
    let Processor
    runInNewContext(asset(model + '-worklet.js').toString(), {
      AudioWorkletProcessor: class { port = { postMessage() {} } },
      registerProcessor: (_, c) => { Processor = c },
    })
    const processorOptions = model === 'rnnoise'
      ? { wasm: asset('vendor/rnnoise/rnnoise.wasm') }
      : { modulo: new WebAssembly.Module(gunzipSync(asset('vendor/deepfilternet/df_bg.wasm.gz'))) }
    const p = new Processor({ processorOptions })
    const fn = model === 'rnnoise' ? 'j' : 'df_process_frame'
    const wasm = p.wasm
    let calls = 0
    p.wasm = { ...wasm, [fn](...args) { calls++; return wasm[fn](...args) } }
    const pause = pausado => p.port.onmessage({ data: { pausado } })
    function run(blocks, signal) {
      const samples = new Float32Array(blocks * 128).fill(NaN)
      for (let b = 0; b < blocks; b++) {
        const input = Float32Array.from({ length: 128 }, (_, i) => signal(b * 128 + i))
        assert.equal(p.process([[input]], [[samples.subarray(b * 128, b * 128 + 128)]]), true)
      }
      return samples
    }
    assert.ok(run(376, voice).some(x => Math.abs(x) > 0.01))
    assert.equal(calls, 100)
    pause(true)
    assert.ok(run(375, voice).every(x => x === 0))
    assert.equal(calls, 100)
    pause(false)
    assert.equal(p.preenchido, 0)
    assert.equal(p.escrever, 480)
    assert.ok(run(375, () => 0).every(x => x === 0))
    assert.equal(calls, 200)
    pause(true)
    pause(false)
    const speech = run(375, voice)
    assert.ok(speech.slice(0, 480).every(x => x === 0))
    assert.ok(speech.some(x => Math.abs(x) > 0.01))
    assert.equal(calls, 300)
    p.fechar()
  })
}
