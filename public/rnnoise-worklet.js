// Microphone noise suppression on the audio thread. RNNoise processes frames
// of 480 samples (10 ms at 48 kHz), but the worklet receives 128-sample blocks.
// The output queue starts with 480 zeros: this fixed 10 ms delay guarantees a
// ready block because 480·⌊128n/480⌋ + 480 ≥ 128n.
const FRAME = 480
const SCALE = 32768   // o RNNoise espera amostras na escala de int16

class RnnoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    let memory
    const { exports: e } = new WebAssembly.Instance(new WebAssembly.Module(options.processorOptions.wasm), {
      a: {
        a: tamanho => {
          try { memory.grow((tamanho - memory.buffer.byteLength + 65535) >>> 16); return 1 } catch { return 0 }
        },
        b: (destino, origem, n) => new Uint8Array(memory.buffer).copyWithin(destino, origem, origem + n),
      },
    })
    memory = e.c
    e.d()
    this.wasm = e
    this.estado = e.f(0)          // 0 = modelo embutido
    this.ptr = e.g(FRAME * 4)
    this.entrada = new Float32Array(FRAME)
    this.preenchido = 0
    this.fila = new Float32Array(FRAME * 4)
    this.ler = 0
    this.escrever = FRAME
    this.pausado = !!options.processorOptions.pausado
    this.port.onmessage = ({ data }) => {
      if (data === 'fechar') return this.fechar()
      if (!this.wasm || typeof data?.pausado !== 'boolean' || data.pausado === this.pausado) return
      this.pausado = data.pausado
      if (this.pausado) {
        this.preenchido = 0
        this.entrada.fill(0)
        this.fila.fill(0)
        this.ler = 0
        this.escrever = FRAME
      } else {
        // RNNoise retains the previous window and high-pass filter history.
        this.wasm.h(this.estado)
        this.estado = this.wasm.f(0)
      }
    }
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
    if (this.pausado) { saida.fill(0); return true }
    const n = saida.length
    const tam = this.fila.length
    // No input (track stopped or still connecting) counts as silence so the
    // queue does not run dry.
    for (let i = 0; i < n; i++) {
      this.entrada[this.preenchido++] = entrada ? entrada[i] * SCALE : 0
      if (this.preenchido < FRAME) continue
      this.preenchido = 0
      // Memory may have grown since the last frame; recreate the view.
      const heap = new Float32Array(this.wasm.c.buffer, this.ptr, FRAME)
      heap.set(this.entrada)
      this.wasm.j(this.estado, this.ptr, this.ptr)
      for (let k = 0; k < FRAME; k++) this.fila[(this.escrever + k) % tam] = heap[k] / SCALE
      this.escrever = (this.escrever + FRAME) % tam
    }
    for (let i = 0; i < n; i++) saida[i] = this.fila[(this.ler + i) % tam]
    this.ler = (this.ler + n) % tam
    return true
  }
}

registerProcessor('rnnoise', RnnoiseProcessor)
