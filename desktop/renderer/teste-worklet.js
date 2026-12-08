// Copy each input block to the page (test only).
registerProcessor('disgalm-gravador', class extends AudioWorkletProcessor {
  process([entrada]) {
    if (entrada.length) this.port.postMessage(entrada.map(c => c.slice()))
    return true
  }
})
