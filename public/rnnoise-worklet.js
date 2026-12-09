// Microphone noise suppression on the audio thread. RNNoise processes frames
// of 480 samples (10 ms at 48 kHz), but the worklet receives 128-sample blocks.
// The output queue starts with 480 zeros: this fixed 10 ms delay guarantees a
// ready block because 480·⌊128n/480⌋ + 480 ≥ 128n.
const QUADRO = 480
const ESCALA = 32768   // o RNNoise espera amostras na escala de int16

class RnnoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    let memoria
    const { exports: e } = new WebAssembly.Instance(new WebAssembly.Module(options.processorOptions.wasm), {
      a: {
        a: tamanho => {
          try { memoria.grow((tamanho - memoria.buffer.byteLength + 65535) >>> 16); return 1 } catch { return 0 }
        },
        b: (destino, origem, n) => new Uint8Array(memoria.buffer).copyWithin(destino, origem, origem + n),
      },
    })
    memoria = e.c
    e.d()
    this.wasm = e
    this.estado = e.f(0)          // 0 = modelo embutido
    this.ptr = e.g(QUADRO * 4)
    this.entrada = new Float32Array(QUADRO)
    this.preenchido = 0
    this.fila = new Float32Array(QUADRO * 4)
    this.ler = 0
    this.escrever = QUADRO
    this.port.onmessage = ev => { if (ev.data === 'fechar') this.fechar() }
  }

  fechar() {
    if (!this.wasm) return
    this.wasm.h(this.estado)
    this.wasm.i(this.ptr)
    this.wasm = null
  }

  process(inputs, outputs) {
    if (!this.wasm) return false
    const entrada = inputs[0][0]
    const saida = outputs[0][0]
    const n = saida.length
    const tam = this.fila.length
    // No input (track stopped or still connecting) counts as silence so the
    // queue does not run dry.
    for (let i = 0; i < n; i++) {
      this.entrada[this.preenchido++] = entrada ? entrada[i] * ESCALA : 0
      if (this.preenchido < QUADRO) continue
      this.preenchido = 0
      // Memory may have grown since the last frame; recreate the view.
      const heap = new Float32Array(this.wasm.c.buffer, this.ptr, QUADRO)
      heap.set(this.entrada)
      this.wasm.j(this.estado, this.ptr, this.ptr)
      for (let k = 0; k < QUADRO; k++) this.fila[(this.escrever + k) % tam] = heap[k] / ESCALA
      this.escrever = (this.escrever + QUADRO) % tam
    }
    for (let i = 0; i < n; i++) saida[i] = this.fila[(this.ler + i) % tam]
    this.ler = (this.ler + n) % tam
    return true
  }
}

registerProcessor('rnnoise', RnnoiseProcessor)
