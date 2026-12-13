// Turn native loopback PCM into a regular audio MediaStreamTrack that can be
// added to an RTCPeerConnection like any other track.
//
// Path: WASAPI thread → main process → MessagePort → AudioWorklet
// (~40 ms queue) → MediaStreamAudioDestinationNode. The port goes directly
// to the worklet, so a stalled page thread does not interrupt audio.
// Chosen over MediaStreamTrackGenerator because AudioWorklet is available in
// every Chromium and the output clock belongs to AudioContext, not to us.

function waitForPort() {
  return new Promise(resolve => {
    const f = e => {
      if (e.source !== window || e.origin !== location.origin || !e.data?.disgalmAudioPorta) return
      removeEventListener('message', f)
      resolve({ info: e.data.disgalmAudioPorta, porta: e.ports[0] })
    }
    addEventListener('message', f)
  })
}

// Linux: the app creates a PipeWire virtual output with all audio except
// Disgalm and Discord, and exposes its monitor as an audio input. The track
// comes from that input through getUserMedia, without voice processing.
async function openLinux(d, log) {
  const release = d.aoEventoAudio(ev => { if (ev.tipo === 'aviso') log(`áudio sem o Discord: ${ev.valor}`) })
  let id = null
  try {
    const r = await d.abrirAudioLinux()
    id = r.id
    let dev = null
    // The input appears in Chromium shortly after it is created.
    for (let i = 0; i < 20 && !dev; i++) {
      dev = (await navigator.mediaDevices.enumerateDevices())
        .find(x => x.kind === 'audioinput' && x.label.includes(r.rotulo))
      if (!dev) await new Promise(ok => setTimeout(ok, 250))
    }
    if (!dev) throw new Error(`entrada ${r.rotulo} não apareceu`)
    const s = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: dev.deviceId },
      echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 } })
    const track = s.getAudioTracks()[0]
    const stopTrack = track.stop.bind(track)
    let fechada = false
    track.stop = () => {
      stopTrack()
      if (fechada) return
      fechada = true
      release()
      d.fecharAudio(id)
    }
    track.disgalmNativo = true
    log('áudio do sistema sem o Disgalm e sem o Discord (PipeWire)')
    return track
  } catch (e) {
    release()
    if (id !== null) d.fecharAudio(id)
    throw e
  }
}

// Open capture and return the track. track.stop() also closes capture.
export async function abrirAudioSemDiscord(log = () => {}) {
  const d = window.disgalmDesktop
  if (!d?.audioSemDiscord?.disponivel) throw new Error(d?.audioSemDiscord?.motivo || 'fora do app desktop')
  if (d.audioSemDiscord.modo === 'pipewire') return openLinux(d, log)

  // Initial events (which process was excluded) can arrive before the id;
  // retain them until they can be matched to this capture.
  let id = null
  const antes = []
  const handle = ev => {
    if (id === null) return antes.push(ev)
    if (ev.id !== id) return
    if (ev.tipo === 'alvo') log(ev.valor.incluidos !== undefined
      ? `áudio do sistema sem ${ev.valor.nome}; entram: ${ev.valor.incluidos}`
      : `áudio do sistema sem ${ev.valor.nome} (PID ${ev.valor.pid})`)
    else if (ev.tipo === 'inicio') log(`loopback nativo ligado (${ev.valor})`)
    else if (ev.tipo === 'erro' || ev.tipo === 'aviso') log(`loopback nativo: ${ev.valor}`)
  }
  const release = d.aoEventoAudio(handle)
  let ctx = null
  try {
    return await montar()
  } catch (e) {
    release()
    if (id !== null) d.fecharAudio(id)
    ctx?.close()
    throw e
  }

  async function montar() {
    const chegou = waitForPort()
    id = await d.abrirAudio()
    antes.splice(0).forEach(handle)
    const { info, porta } = await chegou
    if (info.id !== id) throw new Error('porta de áudio trocada')

    ctx = new AudioContext({ sampleRate: info.taxa, latencyHint: 'interactive' })
    await ctx.audioWorklet.addModule('/_desktop/pcm-worklet.js')
    const no = new AudioWorkletNode(ctx, 'disgalm-pcm', {
      numberOfInputs: 0,
      outputChannelCount: [info.canais],
      processorOptions: { taxa: info.taxa, canais: info.canais },
    })
    no.port.onmessage = e => { if (e.data.engasgo !== undefined) log(`loopback nativo: fila vazia em t=${e.data.engasgo.toFixed(2)} s (alvo ${e.data.alvoMs} ms)`); if (e.data.engasgos) log(`loopback nativo: ${e.data.engasgos} engasgos, fila ${e.data.filaMs} ms`) }
    no.port.postMessage({ porta }, [porta])
    const destino = ctx.createMediaStreamDestination()
    destino.channelCount = info.canais
    no.connect(destino)
    if (ctx.state !== 'running') await ctx.resume()

    const track = destino.stream.getAudioTracks()[0]
    const stopTrack = track.stop.bind(track)
    let fechada = false
    track.stop = () => {
      stopTrack()
      if (fechada) return
      fechada = true
      release()
      d.fecharAudio(id)
      ctx.close()
    }
    track.disgalmNativo = true
    return track
  }
}
