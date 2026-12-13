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
//                                      SFU adds conexao (attempt) and midias (local mid → source).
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
//   amostrar(id, pc, anteriores, snapshot?) every 2 s. SFU shares its stats() snapshot.
//   conexaoEncerrada(id, diagnostico)   archive the single SFU connection on close.
//   telemetriaFinal()                   capture the current room for pending byte reports.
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

  const missing = (obj, nomes) => nomes.filter(n => typeof obj?.[n] !== 'function')

  // An incomplete transport fails at creation, not during a call.
  function validar(t) {
    const f = missing(t, METODOS)
    if (f.length) throw new TypeError(`transporte ${t?.nome ?? '?'} sem ${f.join(', ')}`)
    return t
  }

  function conferirGanchos(app) {
    const f = missing(app, GANCHOS)
    if (typeof app?.fontes?.lista !== 'function') f.push('fontes')
    if (f.length) throw new TypeError(`sala sem os ganchos ${f.join(', ')}`)
    return app
  }

  // TURN credentials last a few minutes. When they expire, Cloudflare stops
  // charging and soon drops the allocation; setConfiguration applies only to
  // the next candidate gathering, so relay connections must restart ICE with
  // the new credential before then.
  // https://developers.cloudflare.com/realtime/turn/faq/
  const temTurn = servers => (servers || []).some(s => [s.urls].flat().some(u => /^turns?:/.test(u)))
  async function usaRelay(pc) {
    let st
    try { st = await pc.getStats() } catch { return false }
    let par
    st.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) par = st.get(r.selectedCandidatePairId) })
    if (!par) st.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) par = r })
    return st.get(par?.localCandidateId)?.candidateType === 'relay'
  }
  function trocarIce(pc, servers) {
    pc.setConfiguration({ ...pc.getConfiguration(), iceServers: servers })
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

  function mergeFmtp(existing, perfil) {
    const map = new Map()
    if (existing) {
      for (const param of existing.split(';')) {
        const p = param.trim()
        if (!p) continue
        const eq = p.indexOf('=')
        if (eq > 0) map.set(p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim())
        else map.set(p.toLowerCase(), null)
      }
    }
    if (perfil === OPUS_PERFIS.estereo) map.delete('usedtx')
    for (const [k, v] of Object.entries(perfil)) map.set(k, v)
    return [...map].map(([k, v]) => v === null ? k : `${k}=${v}`).join(';')
  }

  // Adjust Opus per m=audio section. perfisPorMid maps mid → 'voz' | 'estereo'.
  // In the first offer tr.mid is null before setLocalDescription; then
  // a=msid:<stream> <trackId> identifies mic or tela-audio through fontes.
  // Without a match, use 'estereo' to avoid degrading screen audio from older
  // clients or the SFU.
  function ajustarOpus(sdp, profilesByMid = null, fontes = null) {
    if (typeof sdp !== 'string' || !sdp) return sdp
    const byTrackId = fontes?.lista ? new Map(fontes.lista().filter(f => f?.track?.id).map(f => [f.track.id, f.tipo])) : null
    const readProfile = (mid, linhas) => {
      if (profilesByMid && mid !== null) {
        const p = profilesByMid instanceof Map ? profilesByMid.get(mid) : profilesByMid[mid]
        if (p === 'voz' || p === 'estereo') return p
      }
      if (byTrackId?.size) {
        for (const l of linhas) {
          const m = l.match(/^a=msid:\S+\s+(\S+)/)
          if (!m) continue
          const tipo = byTrackId.get(m[1])
          if (tipo === 'mic') return 'voz'
          if (tipo === 'tela-audio') return 'estereo'
        }
      }
      return 'estereo'
    }
    const sections = sdp.split(/\r\n|\n/).reduce((acc, l) => {
      if (l.startsWith('m=') || !acc.length) acc.push([])
      acc.at(-1).push(l)
      return acc
    }, [])
    for (const linhas of sections) {
      const pts = linhas.flatMap(l => l.match(/^a=rtpmap:(\d+) opus\/48000\/2$/i)?.[1] ?? [])
      if (!pts.length) continue
      const mid = linhas.find(l => l.startsWith('a=mid:'))?.slice(6).trim() ?? null
      const perfil = OPUS_PERFIS[readProfile(mid, linhas)]
      for (const pt of pts) {
        const prefixo = `a=fmtp:${pt} `
        const i = linhas.findIndex(l => l.startsWith(prefixo))
        if (i >= 0) {
          linhas[i] = prefixo + mergeFmtp(linhas[i].slice(prefixo.length), perfil)
        } else {
          const j = linhas.findIndex(l => l.startsWith(`a=rtpmap:${pt} `))
          linhas.splice(j + 1, 0, prefixo + mergeFmtp('', perfil))
        }
      }
    }
    return sections.flat().join('\r\n')
  }

  // Determine each mid's audio profile: first check whether remote SDP explicitly
  // requested stereo (sprop-stereo=1) or mono voice (sprop-stereo=0 / usedtx=1)
  // in that section. In Unified Plan a sendrecv transceiver can carry mic one
  // way and screen audio the other, and the answer must not downgrade remote
  // stereo. Then use local transceivers (fontes.js).
  function perfisOpusDoPc(pc, fontes, remoteSdp = null) {
    const profiles = new Map()
    const remoto = new Map()
    if (typeof remoteSdp === 'string' && remoteSdp) {
      const sections = remoteSdp.split(/\r\n|\n/).reduce((acc, l) => {
        if (l.startsWith('m=') || !acc.length) acc.push([])
        acc.at(-1).push(l)
        return acc
      }, [])
      for (const linhas of sections) {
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
      if (remoto.get(mid) === 'estereo') { profiles.set(mid, 'estereo'); continue }
      const f = tr.sender?.track && fontes?.porTrack?.(tr.sender.track)
      if (f?.tipo === 'mic') profiles.set(mid, 'voz')
      else if (f?.tipo === 'tela-audio') profiles.set(mid, 'estereo')
    }
    for (const [mid, p] of remoto) if (!profiles.has(mid)) profiles.set(mid, p)
    return profiles
  }

  // Prefer efficient encoders. In software, VP9 and H.264 sustain more
  // frames than AV1 under motion with multiple screen subscribers.
  const CODECS_VIDEO_PADRAO = ['video/vp9', 'video/h264', 'video/av1', 'video/vp8']
  const ORDEM_HW = ['video/av1', 'video/vp9', 'video/h264', 'video/vp8']
  const VIDEO_HELPERS = new Set(['video/rtx', 'video/red', 'video/ulpfec', 'video/flexfec-03'])
  const codecContentType = c => {
    const mime = (c?.mimeType || '').toLowerCase()
    return c?.sdpFmtpLine ? `${mime}; ${c.sdpFmtpLine}` : mime
  }
  const codecKey = c => codecContentType(c).toLowerCase()
  let consultaCodecs, perfisHW = new Set()
  function resolverOrdemCodecsVideo() {
    return consultaCodecs ??= (async () => {
      const mc = globalThis.navigator?.mediaCapabilities
      const codecs = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs ?? []
      const eficientes = new Set()
      const perfisEficientes = new Set()
      if (mc?.encodingInfo) {
        // Probe actual sender capabilities including sdpFmtpLine: on macOS
        // VideoToolbox (and Windows), bare "video/h264" reports powerEfficient=false
        // while specific packetization-mode=1 profiles report powerEfficient=true.
        const probes = []
        const seen = new Set()
        for (const alvo of ORDEM_HW) {
          for (const c of codecs) {
            if ((c?.mimeType || '').toLowerCase() !== alvo) continue
            const contentType = codecContentType(c)
            const key = contentType.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            probes.push({ mime: alvo, contentType, key })
          }
        }
        await Promise.all(probes.map(async ({ mime, contentType, key }) => {
          try {
            const info = await mc.encodingInfo({ type: 'webrtc', video: {
              contentType, width: 1920, height: 1080, bitrate: 4_000_000, framerate: 30,
            } })
            if (info.supported && info.powerEfficient) {
              eficientes.add(mime)
              perfisEficientes.add(key)
            }
          } catch {} // Some browsers reject WebRTC or individual codec queries.
        }))
      }
      perfisHW = perfisEficientes
      const hardware = ORDEM_HW.filter(c => eficientes.has(c))
      return { hardware, ordem: [...hardware, ...CODECS_VIDEO_PADRAO.filter(c => !eficientes.has(c))] }
    })()
  }

  function h264Rank(c, perfis) {
    const fmtp = (c?.sdpFmtpLine || '').toLowerCase()
    const hw = perfis?.size ? Number(!perfis.has(codecKey(c))) : 0
    const pm = Number(!/packetization-mode=1\b/.test(fmtp))
    // Prefer Main (4d00) and Baseline (4200) over Constrained Baseline (42e0)
    // and High level 5.2 (640034), which stalls on mismatched peers on macOS.
    const prof = /profile-level-id=4d00/.test(fmtp) ? 0
      : /profile-level-id=4200/.test(fmtp) ? 1
      : /profile-level-id=42e0/.test(fmtp) ? 2 : 3
    return hw * 16 + pm * 4 + prof
  }

  function ordenarCodecsVideo(codecs, ordem = CODECS_VIDEO_PADRAO, perfis = perfisHW) {
    if (!Array.isArray(codecs) || !codecs.length) return []
    const lista = ordem.map(c => c.toLowerCase())
    const aux = [], midia = []
    for (const c of codecs) {
      const m = (c?.mimeType || '').toLowerCase()
      if (!m) continue
      if (VIDEO_HELPERS.has(m)) aux.push(c)
      else midia.push(c)
    }
    const sorted = []
    for (const alvo of lista) {
      const group = midia.filter(c => c.mimeType.toLowerCase() === alvo)
      if (alvo === 'video/h264') {
        group.sort((a, b) => h264Rank(a, perfis) - h264Rank(b, perfis))
      } else if (alvo === 'video/vp9') {
        // Prefer HW-efficient profiles, then profile-id=0 (8-bit 4:2:0).
        group.sort((a, b) => {
          const hw = perfis?.size ? Number(!perfis.has(codecKey(a))) - Number(!perfis.has(codecKey(b))) : 0
          return hw || Number(!/profile-id=0\b/.test(a.sdpFmtpLine || '')) - Number(!/profile-id=0\b/.test(b.sdpFmtpLine || ''))
        })
      } else if (perfis?.size) {
        group.sort((a, b) => Number(!perfis.has(codecKey(a))) - Number(!perfis.has(codecKey(b))))
      }
      sorted.push(...group)
    }
    for (const c of midia) if (!sorted.includes(c)) sorted.push(c)
    sorted.push(...aux)
    return sorted
  }

  // Apply local encoder preferences ONLY to transceivers sending local video:
  // setting preferences on receive-only transceivers rewrites the SDP answer
  // and forces the remote sender off its own hardware encoder.
  function aplicarPreferenciaCodec(pc, ordem = CODECS_VIDEO_PADRAO, perfis = perfisHW) {
    if (typeof pc?.getTransceivers !== 'function') return false
    const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs
    if (!caps?.length) return false
    const pref = ordenarCodecsVideo(caps, ordem, perfis)
    if (!pref.length) return false
    let ok = false
    for (const tr of pc.getTransceivers()) {
      if (tr?.stopped || typeof tr?.setCodecPreferences !== 'function') continue
      if (tr.sender?.track?.kind !== 'video') continue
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
    const montar = withExtras => {
      const par = sender.getParameters()
      par.encodings = par.encodings?.length ? par.encodings : [{}]
      if (lim.maxBitrate !== undefined) par.encodings[0].maxBitrate = lim.maxBitrate
      if (kind === 'video') {
        if (lim.maxFramerate !== undefined) par.encodings[0].maxFramerate = lim.maxFramerate
        if (lim.degradacao) par.degradationPreference = lim.degradacao
      }
      if (withExtras) {
        if (lim.networkPriority) par.encodings[0].networkPriority = lim.networkPriority
        if (kind === 'video' && lim.scalabilityMode) par.encodings[0].scalabilityMode = lim.scalabilityMode
      }
      return par
    }
    const hasExtras = !!(lim.networkPriority || (kind === 'video' && lim.scalabilityMode))
    try {
      await sender.setParameters(montar(hasExtras))
    } catch (e) {
      if (hasExtras) {
        await sender.setParameters(montar(false)).catch(e2 => log('setParameters:', e2.message))
      } else {
        log('setParameters:', e.message)
      }
    }
    if (kind === 'video' && lim.degradacao) {
      const applied = sender.getParameters().degradationPreference
      if (applied !== lim.degradacao)
        log(`navegador não aplicou ${lim.degradacao} na tela (ficou ${applied ?? 'sem valor'})`)
    }
    return true
  }

  globalThis.disgalmTransporte = {
    METODOS, GANCHOS, validar, conferirGanchos, temTurn, usaRelay, trocarIce,
    OPUS_PERFIS, CODECS_VIDEO_PADRAO, ajustarOpus, perfisOpusDoPc,
    resolverOrdemCodecsVideo, ordenarCodecsVideo, aplicarPreferenciaCodec, aplicarParametrosSender,
  }
})()
