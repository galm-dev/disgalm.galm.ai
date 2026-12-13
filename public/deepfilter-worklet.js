// DeepFilterNet3 noise suppression on the audio thread. As in rnnoise-worklet.js:
// 480-sample frames (10 ms at 48 kHz), 128-sample blocks and an output queue
// initialized with 480 zeros. The model adds 30 ms of its own delay (STFT window
// and lookahead), so voice comes out 40 ms later. Samples stay in [-1, 1];
// unlike RNNoise there is no int16 scaling.
const FRAME = 480
const MAX_ATTENUATION_DB = 100

class DeepFilterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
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
        // Discard the model's 30 ms lookahead while feeding fresh speech.
        this.descartar = 3
      }
    }
    try {
      this.iniciar(options.processorOptions.modulo)
      this.port.postMessage({ pronto: true })
    } catch (e) {
      this.wasm = null
      this.port.postMessage({ erro: String(e?.message || e) })
    }
  }

  // Equivalent to the four imports in the wasm-bindgen glue. Names include the
  // hash of the vendored build in vendor/deepfilternet.
  iniciar(modulo) {
    let e
    const bytes = (p, n) => new Uint8Array(e.memory.buffer, p >>> 0, n)
    const texto = (p, n) => typeof TextDecoder === 'function'
      ? new TextDecoder().decode(bytes(p, n).slice())
      : String.fromCharCode(...bytes(p, n))
    const storeError = erro => {
      const i = e.__externref_table_alloc_command_export()
      e.__wbindgen_externrefs.set(i, erro)
      e.__wbindgen_exn_store_command_export(i)
    }
    e = new WebAssembly.Instance(modulo, {
      './df_bg.js': {
        __wbg_new_from_slice_b6858b485924da4e: (p, n) => new Float32Array(e.memory.buffer, p >>> 0, n).slice(),
        // The default model draws no randomness; if it does, return the error
        // to Rust instead of falling back to a weak generator.
        __wbg_getRandomValues_cc7f052a444bb2ce: (p, n) => {
          try { globalThis.crypto.getRandomValues(bytes(p, n)) } catch (erro) { storeError(erro) }
        },
        __wbg___wbindgen_throw_6b64449b9b9ed33c: (p, n) => { throw new Error(texto(p, n)) },
        __wbindgen_init_externref_table: () => {
          const t = e.__wbindgen_externrefs
          const o = t.grow(4)
          t.set(0, undefined)
          t.set(o, undefined)
          t.set(o + 1, null)
          t.set(o + 2, true)
          t.set(o + 3, false)
        },
      },
    }).exports
    e.__wbindgen_start()
    this.wasm = e
    this.estado = e.df_create_default(MAX_ATTENUATION_DB) >>> 0
    if (e.df_get_frame_length(this.estado) !== FRAME) throw new Error('quadro do modelo diferente de 480')
    this.descartar = 0
    this.entrada = new Float32Array(FRAME)
    this.preenchido = 0
    this.fila = new Float32Array(FRAME * 4)
    this.ler = 0
    this.escrever = FRAME
  }

  fechar() {
    if (!this.wasm) return
    this.wasm.df_free(this.estado)
    this.wasm = null
  }

  process(inputs, outputs) {
    if (!this.wasm) return false
    const entrada = inputs[0][0]
    const saida = outputs[0][0]
    if (this.pausado) { saida.fill(0); return true }
    const n = saida.length
    const tam = this.fila.length
    const e = this.wasm
    for (let i = 0; i < n; i++) {
      this.entrada[this.preenchido++] = entrada ? entrada[i] : 0
      if (this.preenchido < FRAME) continue
      this.preenchido = 0
      // df_process_frame takes ownership of the buffer allocated here and returns a copy.
      const ptr = e.__wbindgen_malloc_command_export(FRAME * 4, 4) >>> 0
      new Float32Array(e.memory.buffer, ptr, FRAME).set(this.entrada)
      const clean = e.df_process_frame(this.estado, ptr, FRAME)
      if (this.descartar) { clean.fill(0); this.descartar-- }
      for (let k = 0; k < FRAME; k++) this.fila[(this.escrever + k) % tam] = clean[k]
      this.escrever = (this.escrever + FRAME) % tam
    }
    for (let i = 0; i < n; i++) saida[i] = this.fila[(this.ler + i) % tam]
    this.ler = (this.ler + n) % tam
    return true
  }
}

registerProcessor('deepfilter', DeepFilterProcessor)
