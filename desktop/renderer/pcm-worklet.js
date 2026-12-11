// Queue between native loopback (~10 ms packets, WASAPI clock) and the
// AudioContext (128-frame blocks, its own clock).
//
// The clocks drift slightly: with 1:1 reading, the queue ran dry roughly once
// per minute in the soak test, even though packets were never over 64 ms late.
// Reading therefore uses an adjustable step (up to ±0.3%, linearly interpolated)
// to pull the average queue back to ALVO. Delays beyond the slack still empty
// the queue; each underrun raises the target by PASSO, up to TETO. A burst
// beyond ALVO + FOLGA is discarded at once. In the VM, starting at 40 ms, the
// queue ran dry three times in the first 5 min and settled at 100 ms, so start
// at 80 ms.
const TARGET_MS = 80
const STEP_MS = 20
const CEILING_MS = 160
const SLACK_MS = 160
const MAX_ADJUSTMENT = 0.003
// Adjust for relative queue error: with 0.1% drift the queue settles 10%
// below target (with gain 0.003 it settled 33% below).
const GAIN = 0.01
// Queue moving average per 128-frame block (~0.7 s time constant).
const SMOOTH = 0.004

class Pcm extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    const { taxa, canais } = processorOptions
    this.canais = canais
    this.taxa = taxa
    this.ms = n => Math.round(taxa * n / 1000)
    this.alvo = this.ms(TARGET_MS)
    this.cap = taxa // 1 s
    this.buf = Array.from({ length: canais }, () => new Float32Array(this.cap))
    this.ler = 0
    this.frac = 0
    this.passo = 1
    this.n = 0
    this.media = this.alvo
    this.tocando = false
    this.engasgos = 0
    this.blocos = 0
    this.port.onmessage = e => {
      e.data.porta.onmessage = ev => this.empurrar(ev.data)
    }
  }

  empurrar(pcm) {
    const c = this.canais
    const quadros = pcm.length / c
    for (let i = 0; i < quadros; i++) {
      if (this.n === this.cap) { this.ler = (this.ler + 1) % this.cap; this.n-- }
      const j = (this.ler + this.n) % this.cap
      for (let k = 0; k < c; k++) this.buf[k][j] = pcm[i * c + k]
      this.n++
    }
    if (this.n > this.alvo + this.ms(SLACK_MS)) {
      const leftover = this.n - this.alvo
      this.ler = (this.ler + leftover) % this.cap
      this.n -= leftover
      this.media = this.alvo
    }
  }

  process(_inputs, saidas) {
    const saida = saidas[0]
    const quadros = saida[0].length
    if (!this.tocando && this.n >= this.alvo) this.tocando = true
    if (this.tocando) {
      this.media += (this.n - this.media) * SMOOTH
      const erro = (this.media - this.alvo) / this.alvo
      this.passo = 1 + Math.max(-MAX_ADJUSTMENT, Math.min(MAX_ADJUSTMENT, erro * GAIN))
      for (let i = 0; i < quadros; i++) {
        // Interpolation reads the current sample and the next one.
        if (this.n < 2) {
          this.tocando = false
          this.engasgos++
          this.alvo = Math.min(this.alvo + this.ms(STEP_MS), this.ms(CEILING_MS))
          this.media = this.alvo
          this.port.postMessage({ engasgo: currentTime, alvoMs: Math.round(this.alvo * 1000 / this.taxa) })
          break
        }
        const j = (this.ler + 1) % this.cap
        for (let k = 0; k < saida.length; k++) {
          const b = this.buf[Math.min(k, this.canais - 1)]
          saida[k][i] = b[this.ler] + (b[j] - b[this.ler]) * this.frac
        }
        this.frac += this.passo
        while (this.frac >= 1) {
          this.frac -= 1
          this.ler = (this.ler + 1) % this.cap
          this.n--
        }
      }
    }
    // Summarize roughly every 10 s, only if an underrun occurred.
    if (++this.blocos % Math.round(this.taxa * 10 / quadros) === 0 && this.engasgos) {
      this.port.postMessage({ engasgos: this.engasgos, filaMs: Math.round(this.n * 1000 / this.taxa) })
      this.engasgos = 0
    }
    return true
  }
}

registerProcessor('disgalm-pcm', Pcm)
