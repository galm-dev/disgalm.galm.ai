// Microphone capture with the selected noise suppression. In RNNoise and
// DeepFilterNet modes the browser handles only echo and gain, and audio passes
// through a neural network in an AudioWorklet before reaching peers. Other
// modes use the getUserMedia track directly, as before.
(() => {
  const CHAVE = 'disgalm.ruido'
  const CHAVE_MIC = 'disgalm.microfone'
  const MODOS = ['rnnoise', 'deepfilter', 'navegador', 'desligado']
  const ERROS_DE_CAPTURA = ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'SecurityError', 'AbortError']
  const ROTULOS = { rnnoise: 'Com RNNoise', deepfilter: 'Com DeepFilterNet', navegador: 'Com o filtro do navegador', desligado: 'Sem filtro de ruído' }

  const modo = () => {
    const salvo = localStorage.getItem(CHAVE)
    return MODOS.includes(salvo) ? salvo : 'rnnoise'
  }
  const definirModo = m => { if (MODOS.includes(m)) localStorage.setItem(CHAVE, m) }

  // Empty means system default. Chromium ignores ideal deviceId, so use exact;
  // if the device disappeared (headset disconnected), fall back to default
  // rather than leaving the person without voice.
  const microfone = () => localStorage.getItem(CHAVE_MIC) || ''
  const definirMicrofone = id => { id ? localStorage.setItem(CHAVE_MIC, id) : localStorage.removeItem(CHAVE_MIC) }

  async function capturar(filtroDoNavegador) {
    const audio = { echoCancellation: true, noiseSuppression: filtroDoNavegador, autoGainControl: true }
    const id = microfone()
    if (id) {
      try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: id } } }) }
      catch (e) { if (!['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e }
    }
    return navigator.mediaDevices.getUserMedia({ audio })
  }

  // Device actually opened by the browser, for the picker and log.
  function dispositivo(stream) {
    const t = stream.getAudioTracks()[0]
    return { id: t?.getSettings().deviceId || '', rotulo: t?.label || '' }
  }

  // Without a user gesture (automatic entry after login), the context starts
  // suspended and the destination outputs silence; the first click or key resumes it.
  function destravar(ctx) {
    if (ctx.state === 'running') return
    const retomar = () => ctx.resume()
    for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, retomar, { once: true, capture: true })
  }

  const carregar = (url, ler) => fetch(url).then(r => {
    if (!r.ok) throw new Error(`${url} ${r.status}`)
    return ler(r)
  })

  // DeepFilterNet WASM is 32 MiB and Workers accepts 25 MiB per asset, so use
  // gzip. If a server sends Content-Encoding: gzip, fetch already returns WASM;
  // the first bytes distinguish the two cases.
  async function descompactar(r) {
    const bytes = new Uint8Array(await r.arrayBuffer())
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  }

  // Each filter: worklet, processor and its input. The module comes prepared
  // from the main thread because the worklet has no fetch.
  const FILTROS = {
    rnnoise: {
      worklet: '/rnnoise-worklet.js',
      processador: 'rnnoise',
      opcoes: () => carregar('/vendor/rnnoise/rnnoise.wasm', r => r.arrayBuffer()).then(wasm => ({ wasm })),
    },
    deepfilter: {
      worklet: '/deepfilter-worklet.js',
      processador: 'deepfilter',
      // The worklet responds only after instantiating the model; otherwise a
      // failure would send silent audio to peers.
      esperarPronto: true,
      opcoes: () => carregar('/vendor/deepfilternet/df_bg.wasm.gz', descompactar)
        .then(b => WebAssembly.compile(b)).then(modulo => ({ modulo })),
    },
  }
  const opcoesCache = {}

  function pronto(filtro) {
    return new Promise((ok, falha) => {
      const limite = setTimeout(() => falha(new Error('o filtro não respondeu em 15 s')), 15000)
      filtro.port.onmessage = ev => {
        clearTimeout(limite)
        if (ev.data?.pronto) ok()
        else falha(new Error(ev.data?.erro || 'falha ao iniciar o filtro'))
      }
    })
  }

  async function comWorklet(m) {
    const cfg = FILTROS[m]
    opcoesCache[m] ??= cfg.opcoes()
    opcoesCache[m].catch(() => { delete opcoesCache[m] })
    const processorOptions = await opcoesCache[m]
    const ctx = new AudioContext({ sampleRate: 48000 })
    let bruto
    try {
      await ctx.audioWorklet.addModule(cfg.worklet)
      const filtro = new AudioWorkletNode(ctx, cfg.processador, {
        processorOptions,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      })
      // A suspended context cannot run the processor constructor; resume before waiting.
      ctx.resume().catch(() => {})
      if (cfg.esperarPronto) await pronto(filtro)
      bruto = await capturar(false)
      const fonte = ctx.createMediaStreamSource(bruto)
      const destino = ctx.createMediaStreamDestination()
      destino.channelCount = 1     // voz mono; sem isso o destino duplica em estéreo
      fonte.connect(filtro).connect(destino)
      destravar(ctx)
      return {
        modo: m,
        rotulo: ROTULOS[m],
        stream: destino.stream,
        dispositivo: dispositivo(bruto),
        // Recording uses separate destinations: the peer track may be muted,
        // and comparison needs the same speech before and after filtering.
        tapar() {
          const dBruto = ctx.createMediaStreamDestination()
          const dFiltrado = ctx.createMediaStreamDestination()
          fonte.connect(dBruto)
          filtro.connect(dFiltrado)
          return {
            bruto: dBruto.stream,
            filtrado: dFiltrado.stream,
            soltar() {
              try { fonte.disconnect(dBruto) } catch {}
              try { filtro.disconnect(dFiltrado) } catch {}
            },
          }
        },
        parar() {
          for (const t of [...destino.stream.getTracks(), ...bruto.getTracks()]) t.stop()
          filtro.port.postMessage('fechar')
          ctx.close().catch(() => {})
        },
      }
    } catch (e) {
      for (const t of bruto?.getTracks() || []) t.stop()
      ctx.close().catch(() => {})
      throw e
    }
  }

  function direto(stream, m) {
    return {
      modo: m,
      rotulo: ROTULOS[m],
      stream,
      dispositivo: dispositivo(stream),
      tapar() {
        const copia = stream.getAudioTracks()[0].clone()
        copia.enabled = true
        return { bruto: null, filtrado: new MediaStream([copia]), soltar() { copia.stop() } }
      },
      parar() { for (const t of stream.getTracks()) t.stop() },
    }
  }

  // If the neural filter fails (no AudioWorklet, unavailable WASM), continue
  // the call with the browser filter and let the caller record the reason.
  async function abrir(m = modo(), aoFalhar = () => {}) {
    if (FILTROS[m]) {
      try { return await comWorklet(m) } catch (e) {
        // Switching filters cannot fix denied permission or a missing microphone.
        if (ERROS_DE_CAPTURA.includes(e.name)) throw e
        aoFalhar(e)
        m = 'navegador'
      }
    }
    return direto(await capturar(m === 'navegador'), m)
  }

  window.disgalmRuido = { MODOS, modo, definirModo, microfone, definirMicrofone, abrir }
})()
