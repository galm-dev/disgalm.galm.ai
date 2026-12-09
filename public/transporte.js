// Contract between the room and media transport. The room (index.html) handles
// people, capture and WebSocket control; the transport carries sources
// (fontes.js). Mesh (transporte-mesh.js) has one RTCPeerConnection per person;
// SFU (transporte-cloudflare.js) has one connection to Cloudflare Realtime SFU.
// The welcome selects the room's transport.
//
// Transport methods:
//   entrar(presentes, { retomada })   server welcome; presentes = [{ id, nome }].
//                                     Without resumption, discard previous state.
//   pessoaEntrou(id, nome)            someone joined with a new id.
//   pessoaVoltou(id, nome) → bool     returned with the same id; true if media restarted.
//   pessoaSaiu(id, { volta }) → bool  left signaling; false if media continues (short outage).
//   limparAusentes(presentes)         discard dead media for peers absent from the server list.
//   sair()                            close everything.
//   receberSinal(de, data)            transport message received via room control.
//   atualizarCatalogo({ versao, fontes })  room source catalog (SFU only; mesh ignores it).
//   publicar(fonte)                   start sending the source to everyone.
//   substituir(fonte, track)          replace track without renegotiation; room updates registry.
//   parar(fonte)                      stop sending.
//   assinar(dono, fonteId) → bool     request reception; false if no path to the owner exists.
//   planejarEnvio(pedido) → plano     pedido = { kbpsTela, orcamentoKbps, telas };
//                                     plano = { copias, kbpsPorCopia, kbpsPorTela }.
//   aplicarEnvio(limites) → Promise   limites(fonte) → { maxBitrate, maxFramerate, degradacao } or null.
//   stats() → Promise<[{ pessoa, relatorio }]>   one RTCStatsReport per connection.
//   relatarUso()                      send relay traffic since the last report to telemetry.
//   atualizarIce(servidores) → Promise<n>  new TURN credential (the old one expires in minutes):
//                                     update configuration and restart ICE for relay connections.
//
// Hooks supplied by the room when creating the transport:
//   meuId(), nome(id), ice(), soRelay(), sinalizar(para, data), sinalizacaoAberta(),
//   fontes (the registry), log(...), telemetria(evento, campos),
//   pessoaConectando(id, nome)      media starts from scratch; previous state is invalid.
//   pessoaDesconectando(id, conexao) before closing, while samples are still available.
//   pessoaDesconectada(id)          after closing.
//   pessoaReconectada(id)           connection rebuilt at the other side's request.
//   trackRecebida(id, track, stream)
//   conexaoMudou(id)
//   amostrar(id, conexao, anteriores)   every 2 s while media is connected.
//   relayUsado(id, conexao)          connection or page closing: report relay use.
(() => {
  const METODOS = [
    'entrar', 'pessoaEntrou', 'pessoaVoltou', 'pessoaSaiu', 'limparAusentes', 'sair', 'receberSinal', 'atualizarCatalogo',
    'publicar', 'substituir', 'parar', 'assinar', 'planejarEnvio', 'aplicarEnvio', 'stats', 'relatarUso',
    'atualizarIce',
  ]
  const GANCHOS = [
    'meuId', 'nome', 'ice', 'soRelay', 'sinalizar', 'sinalizacaoAberta', 'log', 'telemetria',
    'pessoaConectando', 'pessoaDesconectando', 'pessoaDesconectada', 'pessoaReconectada',
    'trackRecebida', 'conexaoMudou', 'amostrar', 'relayUsado',
  ]

  const faltando = (obj, nomes) => nomes.filter(n => typeof obj?.[n] !== 'function')

  // An incomplete transport fails at creation, not during a call.
  function validar(t) {
    const f = faltando(t, METODOS)
    if (f.length) throw new TypeError(`transporte ${t?.nome ?? '?'} sem ${f.join(', ')}`)
    return t
  }

  function conferirGanchos(app) {
    const f = faltando(app, GANCHOS)
    if (typeof app?.fontes?.lista !== 'function') f.push('fontes')
    if (f.length) throw new TypeError(`sala sem os ganchos ${f.join(', ')}`)
    return app
  }

  // TURN credentials last a few minutes. When they expire, Cloudflare stops
  // charging and soon drops the allocation; setConfiguration applies only to
  // the next candidate gathering, so relay connections must restart ICE with
  // the new credential before then.
  // https://developers.cloudflare.com/realtime/turn/faq/
  const temTurn = servidores => (servidores || []).some(s => [s.urls].flat().some(u => /^turns?:/.test(u)))
  async function usaRelay(pc) {
    let st
    try { st = await pc.getStats() } catch { return false }
    let par
    st.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) par = st.get(r.selectedCandidatePairId) })
    if (!par) st.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) par = r })
    return st.get(par?.localCandidateId)?.candidateType === 'relay'
  }
  function trocarIce(pc, servidores) {
    pc.setConfiguration({ ...pc.getConfiguration(), iceServers: servidores })
  }

  // ---------- shared media (Opus profiles, video codecs, sender) ----------

  // Microphone is mono voice (ruido.js): reserving 128 kbps stereo without DTX
  // made BitrateAllocator hold ~158 kbps even while muted, leaving 1080p video
  // at 30 kbps during network fluctuations. usedtx=1 saves bandwidth in silence
  // while keeping comfort packets (Cloudflare SFU garbage-collects tracks with
  // no packets for 30 s). Screen audio remains stereo at 128 kbps.
  const OPUS_PERFIS = {
    voz: { stereo: '0', 'sprop-stereo': '0', maxaveragebitrate: '48000', useinbandfec: '1', usedtx: '1' },
    estereo: { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: '128000', useinbandfec: '1' },
  }

  function mesclarFmtp(existente, perfil) {
    const mapa = new Map()
    if (existente) {
      for (const parte of existente.split(';')) {
        const p = parte.trim()
        if (!p) continue
        const eq = p.indexOf('=')
        if (eq > 0) mapa.set(p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim())
        else mapa.set(p.toLowerCase(), null)
      }
    }
    if (perfil === OPUS_PERFIS.estereo) mapa.delete('usedtx')
    for (const [k, v] of Object.entries(perfil)) mapa.set(k, v)
    return [...mapa].map(([k, v]) => v === null ? k : `${k}=${v}`).join(';')
  }

  // Adjust Opus per m=audio section. perfisPorMid maps mid → 'voz' | 'estereo'.
  // In the first offer tr.mid is null before setLocalDescription; then
  // a=msid:<stream> <trackId> identifies mic or tela-audio through fontes.
  // Without a match, use 'estereo' to avoid degrading screen audio from older
  // clients or the SFU.
  function ajustarOpus(sdp, perfisPorMid = null, fontes = null) {
    if (typeof sdp !== 'string' || !sdp) return sdp
    const porTrackId = fontes?.lista ? new Map(fontes.lista().filter(f => f?.track?.id).map(f => [f.track.id, f.tipo])) : null
    const lerPerfil = (mid, linhas) => {
      if (perfisPorMid && mid !== null) {
        const p = perfisPorMid instanceof Map ? perfisPorMid.get(mid) : perfisPorMid[mid]
        if (p === 'voz' || p === 'estereo') return p
      }
      if (porTrackId?.size) {
        for (const l of linhas) {
          const m = l.match(/^a=msid:\S+\s+(\S+)/)
          if (!m) continue
          const tipo = porTrackId.get(m[1])
          if (tipo === 'mic') return 'voz'
          if (tipo === 'tela-audio') return 'estereo'
        }
      }
      return 'estereo'
    }
    const secoes = sdp.split(/\r\n|\n/).reduce((acc, l) => {
      if (l.startsWith('m=') || !acc.length) acc.push([])
      acc.at(-1).push(l)
      return acc
    }, [])
    for (const linhas of secoes) {
      const pts = linhas.flatMap(l => l.match(/^a=rtpmap:(\d+) opus\/48000\/2$/i)?.[1] ?? [])
      if (!pts.length) continue
      const mid = linhas.find(l => l.startsWith('a=mid:'))?.slice(6).trim() ?? null
      const perfil = OPUS_PERFIS[lerPerfil(mid, linhas)]
      for (const pt of pts) {
        const prefixo = `a=fmtp:${pt} `
        const i = linhas.findIndex(l => l.startsWith(prefixo))
        if (i >= 0) {
          linhas[i] = prefixo + mesclarFmtp(linhas[i].slice(prefixo.length), perfil)
        } else {
          const j = linhas.findIndex(l => l.startsWith(`a=rtpmap:${pt} `))
          linhas.splice(j + 1, 0, prefixo + mesclarFmtp('', perfil))
        }
      }
    }
    return secoes.flat().join('\r\n')
  }

  // Determine each mid's audio profile: first check whether remote SDP explicitly
  // requested stereo (sprop-stereo=1) or mono voice (sprop-stereo=0 / usedtx=1)
  // in that section. In Unified Plan a sendrecv transceiver can carry mic one
  // way and screen audio the other, and the answer must not downgrade remote
  // stereo. Then use local transceivers (fontes.js).
  function perfisOpusDoPc(pc, fontes, sdpRemoto = null) {
    const perfis = new Map()
    const remoto = new Map()
    if (typeof sdpRemoto === 'string' && sdpRemoto) {
      const secoes = sdpRemoto.split(/\r\n|\n/).reduce((acc, l) => {
        if (l.startsWith('m=') || !acc.length) acc.push([])
        acc.at(-1).push(l)
        return acc
      }, [])
      for (const linhas of secoes) {
        if (!linhas[0]?.startsWith('m=audio')) continue
        const mid = linhas.find(l => l.startsWith('a=mid:'))?.slice(6).trim()
        if (!mid) continue
        if (linhas.some(l => l.startsWith('a=fmtp:') && /sprop-stereo=1/i.test(l))) remoto.set(mid, 'estereo')
        else if (linhas.some(l => l.startsWith('a=fmtp:') && /(?:sprop-stereo=0|usedtx=1)/i.test(l))) remoto.set(mid, 'voz')
      }
    }
    for (const tr of pc?.getTransceivers?.() ?? []) {
      if (tr?.mid === null || tr?.mid === undefined) continue
      const mid = String(tr.mid)
      if (remoto.get(mid) === 'estereo') { perfis.set(mid, 'estereo'); continue }
      const f = tr.sender?.track && fontes?.porTrack?.(tr.sender.track)
      if (f?.tipo === 'mic') perfis.set(mid, 'voz')
      else if (f?.tipo === 'tela-audio') perfis.set(mid, 'estereo')
    }
    for (const [mid, p] of remoto) if (!perfis.has(mid)) perfis.set(mid, p)
    return perfis
  }

  // Screen video codec order: AV1 and VP9 deliver 3–5× as many frames at
  // 1080p60 as VP8 in Chromium/Electron, with L1T2 temporal scalability and no
  // proprietary_codecs dependency. H.264 is last for compatibility; retain
  // RTX/RED/ULPFEC to avoid breaking NACK/FEC.
  const CODECS_VIDEO_PADRAO = ['video/av1', 'video/vp9', 'video/vp8', 'video/h264']
  const AUXILIARES_VIDEO = new Set(['video/rtx', 'video/red', 'video/ulpfec', 'video/flexfec-03'])

  function ordenarCodecsVideo(codecs, ordem = CODECS_VIDEO_PADRAO) {
    if (!Array.isArray(codecs) || !codecs.length) return []
    const lista = ordem.map(c => c.toLowerCase())
    const aux = [], midia = []
    for (const c of codecs) {
      const m = (c?.mimeType || '').toLowerCase()
      if (!m) continue
      if (AUXILIARES_VIDEO.has(m)) aux.push(c)
      else midia.push(c)
    }
    const ordenados = []
    for (const alvo of lista) {
      const grupo = midia.filter(c => c.mimeType.toLowerCase() === alvo)
      // VP9 profile-id=0 (8-bit 4:2:0) has broader hardware compatibility.
      if (alvo === 'video/vp9') {
        grupo.sort((a, b) => Number(!/profile-id=0\b/.test(a.sdpFmtpLine || '')) - Number(!/profile-id=0\b/.test(b.sdpFmtpLine || '')))
      }
      ordenados.push(...grupo)
    }
    for (const c of midia) if (!ordenados.includes(c)) ordenados.push(c)
    ordenados.push(...aux)
    return ordenados
  }

  function aplicarPreferenciaCodec(pc, ordem = CODECS_VIDEO_PADRAO) {
    if (typeof pc?.getTransceivers !== 'function') return false
    const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs
    if (!caps?.length) return false
    const pref = ordenarCodecsVideo(caps, ordem)
    if (!pref.length) return false
    let ok = false
    for (const tr of pc.getTransceivers()) {
      if (tr?.stopped || typeof tr?.setCodecPreferences !== 'function') continue
      const kind = tr.sender?.track?.kind || tr.receiver?.track?.kind
      if (kind !== 'video') continue
      try { tr.setCodecPreferences(pref); ok = true } catch {}
    }
    return ok
  }

  // Apply sender limits (video and, when lim.audio=true, audio). Some browsers
  // or codecs reject optional fields such as scalabilityMode or networkPriority
  // (e.g. L1T2 on VP8): try all fields, then retry only essential parameters.
  async function aplicarParametrosSender(sender, lim, log = () => {}) {
    const kind = sender?.track?.kind
    if (!lim || (kind !== 'video' && !(kind === 'audio' && lim.audio))) return false
    const montar = comExtras => {
      const par = sender.getParameters()
      par.encodings = par.encodings?.length ? par.encodings : [{}]
      if (lim.maxBitrate !== undefined) par.encodings[0].maxBitrate = lim.maxBitrate
      if (kind === 'video') {
        if (lim.maxFramerate !== undefined) par.encodings[0].maxFramerate = lim.maxFramerate
        if (lim.degradacao) par.degradationPreference = lim.degradacao
      }
      if (comExtras) {
        if (lim.networkPriority) par.encodings[0].networkPriority = lim.networkPriority
        if (kind === 'video' && lim.scalabilityMode) par.encodings[0].scalabilityMode = lim.scalabilityMode
      }
      return par
    }
    const temExtras = !!(lim.networkPriority || (kind === 'video' && lim.scalabilityMode))
    try {
      await sender.setParameters(montar(temExtras))
    } catch (e) {
      if (temExtras) {
        await sender.setParameters(montar(false)).catch(e2 => log('setParameters:', e2.message))
      } else {
        log('setParameters:', e.message)
      }
    }
    if (kind === 'video' && lim.degradacao) {
      const aplicada = sender.getParameters().degradationPreference
      if (aplicada !== lim.degradacao)
        log(`navegador não aplicou ${lim.degradacao} na tela (ficou ${aplicada ?? 'sem valor'})`)
    }
    return true
  }

  globalThis.disgalmTransporte = {
    METODOS, GANCHOS, validar, conferirGanchos, temTurn, usaRelay, trocarIce,
    OPUS_PERFIS, CODECS_VIDEO_PADRAO, ajustarOpus, perfisOpusDoPc,
    ordenarCodecsVideo, aplicarPreferenciaCodec, aplicarParametrosSender,
  }
})()
