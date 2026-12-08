// Linear resampling of interleaved stereo PCM to the pipeline rate (48 kHz).
// The Mac tap uses the audio output rate, usually 44.1 or 48 kHz. Preserve
// phase and the last sample between packets to avoid clicks at boundaries.
// Linear interpolation is sufficient for screen audio: Opus cuts above 20 kHz.
class Reamostrador {
  constructor(destino = 48000) {
    this.destino = destino
    this.fase = 0          // position of the next output frame in input frames
    this.ultimo = [0, 0]   // last frame of the previous packet (index -1)
  }

  processar(pcm, origem) {
    if (origem === this.destino) return pcm
    const passo = origem / this.destino
    const quadros = pcm.length / 2
    const saida = []
    const amostra = (i, c) => (i < 0 ? this.ultimo[c] : pcm[i * 2 + c])
    let t = this.fase
    while (t < quadros - 1) {
      const i = Math.floor(t), f = t - i
      saida.push(amostra(i, 0) + (amostra(i + 1, 0) - amostra(i, 0)) * f)
      saida.push(amostra(i, 1) + (amostra(i + 1, 1) - amostra(i, 1)) * f)
      t += passo
    }
    // The next packet continues here; the last frame becomes index -1.
    this.fase = t - quadros
    if (quadros) this.ultimo = [pcm[(quadros - 1) * 2], pcm[(quadros - 1) * 2 + 1]]
    return Float32Array.from(saida)
  }
}

module.exports = { Reamostrador }
