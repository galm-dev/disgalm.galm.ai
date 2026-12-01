// Contrato entre a sala e o transporte de mídia. A sala (index.html) cuida das
// pessoas, da captura e do controle pelo WebSocket; o transporte só leva as
// fontes (fontes.js) de um lado ao outro. A malha (transporte-mesh.js) tem uma
// RTCPeerConnection por pessoa; o SFU (transporte-cloudflare.js) tem uma
// conexão só, com o Cloudflare Realtime SFU. O welcome diz qual vale na sala.
//
// Métodos do transporte:
//   entrar(presentes, { retomada })   welcome do servidor; presentes = [{ id, nome }].
//                                     Sem retomada, o que havia é descartado.
//   pessoaEntrou(id, nome)            alguém entrou com id novo.
//   pessoaVoltou(id, nome) → bool     voltou com o mesmo id; true se a mídia recomeçou do zero.
//   pessoaSaiu(id, { volta }) → bool  saiu da sinalização; false se a mídia segue (queda curta).
//   limparAusentes(presentes)         descarta mídia morta de quem o servidor não lista.
//   sair()                            encerra tudo.
//   receberSinal(de, data)            mensagem do transporte que veio pelo controle da sala.
//   atualizarCatalogo({ versao, fontes })  catálogo de fontes da sala (só SFU; a malha ignora).
//   publicar(fonte)                   passa a enviar a fonte a todos.
//   substituir(fonte, track)          troca a track sem renegociar; a sala atualiza o registro depois.
//   parar(fonte)                      deixa de enviar.
//   assinar(dono, fonteId) → bool     pede para receber; false se não há caminho até o dono.
//   planejarEnvio(pedido) → plano     pedido = { kbpsTela, orcamentoKbps, telas };
//                                     plano = { copias, kbpsPorCopia, kbpsPorTela }.
//   aplicarEnvio(limites) → Promise   limites(fonte) → { maxBitrate, maxFramerate, degradacao } ou null.
//   stats() → Promise<[{ pessoa, relatorio }]>   um RTCStatsReport por conexão.
//   relatarUso()                      manda à telemetria o tráfego por relay desde o último relato.
//   atualizarIce(servidores) → Promise<n>  credencial TURN nova (a anterior vence em minutos):
//                                     troca a configuração e refaz o ICE de quem está no relay.
//
// Ganchos que a sala passa ao criar o transporte:
//   meuId(), nome(id), ice(), soRelay(), sinalizar(para, data), sinalizacaoAberta(),
//   fontes (o registro), log(...), telemetria(evento, campos),
//   pessoaConectando(id, nome)      a mídia com a pessoa começa do zero: o que veio antes não vale.
//   pessoaDesconectando(id, conexao) antes de fechar, com as amostras ainda lá.
//   pessoaDesconectada(id)          depois de fechar.
//   pessoaReconectada(id)           a conexão foi refeita a pedido do outro lado.
//   trackRecebida(id, track, stream)
//   conexaoMudou(id)
//   amostrar(id, conexao, anteriores)   a cada 2 s com a mídia conectada.
//   relayUsado(id, conexao)          a conexão vai sair ou a página fechar: hora de relatar o relay.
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

  // Um transporte incompleto falha na criação, não no meio da chamada.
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

  // A credencial TURN vale poucos minutos. Quando ela vence, a Cloudflare para
  // de cobrar e derruba a alocação logo depois; setConfiguration só vale para
  // a próxima coleta de candidatos, então quem está no relay precisa refazer o
  // ICE com a credencial nova antes disso.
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

  // ---------- mídia compartilhada (Opus por perfil, codecs de vídeo, sender) ----------

  // Microfone é voz mono (ruido.js): reservar 128 kbps estéreo sem DTX fazia o
  // BitrateAllocator segurar ~158 kbps estáticos mesmo com o mic mudo, deixando
  // o vídeo 1080p preso em 30 kbps em qualquer oscilação de rede. usedtx=1
  // economiza banda no silêncio mas mantém pacotes de conforto (o Cloudflare
  // SFU coleta tracks sem pacotes por 30 s). Som da tela segue estéreo 128 kbps.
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

  // Ajusta Opus por seção m=audio. perfisPorMid mapeia mid → 'voz' | 'estereo'.
  // Na primeira oferta, tr.mid ainda é null antes de setLocalDescription: nesse
  // caso, a=msid:<stream> <trackId> identifica exatamente se a seção é mic ou
  // tela-audio via fontes. Sem correspondência, cai em 'estereo' para nunca
  // degradar som da tela vindo de clientes antigos ou do SFU.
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

  // Descobre o perfil de áudio de cada mid: primeiro confere se o SDP remoto
  // pediu explicitamente estéreo (sprop-stereo=1) ou voz mono (sprop-stereo=0 /
  // usedtx=1) naquela seção — em Unified Plan um transceiver sendrecv pode levar
  // mic num sentido e som da tela no outro, e a resposta não deve rebaixar som
  // estéreo remoto. Depois usa os transceivers locais (fontes.js).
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

  // Ordem de codecs de vídeo para tela: AV1 e VP9 entregam 3–5× mais quadros a
  // 1080p60 que VP8 no Chromium/Electron, com escalabilidade temporal L1T2 e
  // sem depender de proprietary_codecs. H.264 fica no fim como compatibilidade;
  // RTX/RED/ULPFEC sempre ficam na lista para não quebrar NACK/FEC.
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
      // Em VP9, profile-id=0 (8-bit 4:2:0) tem maior compatibilidade de HW.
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

  // Aplica limites de envio no sender (vídeo e, quando lim.audio=true, áudio).
  // Campos opcionais como scalabilityMode ou networkPriority podem ser rejeitados
  // por alguns navegadores/codecs (ex.: L1T2 em VP8): tenta completo e, se
  // falhar, reaplica só os parâmetros essenciais.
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
