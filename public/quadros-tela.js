// Compare the image BEFORE the encoder. The first frame is the reference. Only
// counts leave this function. Reduced resolution makes the comparison approximate.
// intervaloMinMs limits GPU→CPU readbacks (e.g. 100 ms ≈ 10 Hz in production)
// without blocking the reader: skipped frames are closed immediately.
let telaCanvas, telaCtx
function pixelsChanged(a, b) {
  if (a.length !== b.length) return true
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && a.BYTES_PER_ELEMENT === 1 && b.BYTES_PER_ELEMENT === 1 &&
      (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const len32 = a.byteLength >>> 2
    const a32 = new Uint32Array(a.buffer, a.byteOffset, len32)
    const b32 = new Uint32Array(b.buffer, b.byteOffset, len32)
    for (let i = 0; i < len32; i++) if (a32[i] !== b32[i]) return true
    for (let i = len32 << 2; i < a.length; i++) if (a[i] !== b[i]) return true
    return false
  }
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true
  return false
}

async function observarQuadrosTela(track, windowMs, intervaloMinMs = 0) {
  if (!globalThis.MediaStreamTrackProcessor) return { observacao: 'indisponivel' }
  let reader, timer
  try {
    if (!telaCtx || telaCtx.isContextLost?.()) {
      const c = new OffscreenCanvas(96, 54)
      const g = c.getContext('2d', { willReadFrequently: true })
      if (!g) throw new Error('sem contexto 2d')
      telaCanvas = c
      telaCtx = g
    }
    const canvas = telaCanvas, ctx = telaCtx
    const processor = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 })
    reader = processor.readable.getReader()
    timer = setTimeout(() => reader.cancel().catch(() => {}), windowMs)
    const inicio = performance.now()
    let previous, observed = 0, mudancas = 0, lastSample = -Infinity
    for (;;) {
      const { value: quadro, done } = await reader.read()
      if (done) break
      const agora = performance.now()
      const ler = agora - inicio < windowMs && (!intervaloMinMs || agora - lastSample >= intervaloMinMs)
      try {
        if (agora - inicio >= windowMs) break
        if (!ler) continue
        ctx.drawImage(quadro, 0, 0, canvas.width, canvas.height)
      } finally { quadro.close() }
      lastSample = agora
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      if (previous && pixelsChanged(pixels, previous)) mudancas++
      previous = pixels
      observed++
    }
    return { observacao: 'amostrada', duracaoMs: Math.round(performance.now() - inicio),
      quadrosObservados: observed, comparacoes: Math.max(0, observed - 1), mudancas,
      descartadosNaObservacao: processor.discardedFrames }
  } catch (e) {
    return { observacao: 'falhou', erro: e.name }
  } finally {
    clearTimeout(timer)
    if (reader) {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}

function receivedScreens(pessoas) {
  const tracks = new Map()
  for (const [dono, p] of pessoas) {
    for (const [stream, tela] of p.telas) {
      const track = tela.getVideoTracks()[0]
      const catalogo = p.estado?.fontes
      const f = Array.isArray(catalogo) && catalogo.find(f => f?.tipo === 'tela-video' && f.stream === stream)
      if (track) tracks.set(track.id, { dono, stream, fonte: f?.id, geracao: f?.geracao })
    }
  }
  return tracks
}

// RTP payload rates on the same transport. A source added or removed within
// the window prevents calculating the sum from the two snapshots.
function cargaConcorrente(antes, depois, tela) {
  if (!tela.transportId) return undefined
  const concurrent = r => r.type === 'outbound-rtp' && r.transportId === tela.transportId && r.id !== tela.id
  let audio = 0, video = 0
  for (const r of antes.values()) {
    if (concurrent(r) && !concurrent(depois.get(r.id) ?? {})) return undefined
  }
  for (const r of depois.values()) {
    if (!concurrent(r)) continue
    const prev = antes.get(r.id)
    if (!prev || !concurrent(prev) || r.ssrc !== prev.ssrc || r.kind !== prev.kind) return undefined
    const ms = r.timestamp - prev.timestamp, bytes = r.bytesSent - prev.bytesSent
    if (!(ms > 0) || !Number.isFinite(bytes) || bytes < 0) return undefined
    if (r.kind === 'audio') audio += bytes * 8 / ms
    if (r.kind === 'video') video += bytes * 8 / ms
  }
  return { audioKbps: Math.round(audio), outroVideoKbps: Math.round(video) }
}

// A browser may expose only one of the two identifiers. If both are
// present they must describe the same local track on this connection.
function midiaRtp(snapshot, r) {
  if (!snapshot.midias) return
  const envio = r.type === 'outbound-rtp'
  const direcao = envio ? 'envio' : 'recebe'
  const track = envio ? snapshot.relatorio.get(r.mediaSourceId)?.trackIdentifier : r.trackIdentifier
  const m = r.mid != null ? snapshot.midias.get(String(r.mid))
    : track && [...snapshot.midias.values()].find(m => m.direcao === direcao && m.track === track)
  if (m?.direcao === direcao && (!track || m.track === track)) return m
}

async function medirQuadrosTela(fontes, pessoas, transporte, ativa, emit) {
  const telas = fontes.lista().filter(f => f.tipo === 'tela-video').map(f => ({ ...f }))
  const recebidas = receivedScreens(pessoas)
  if (!telas.length && !recebidas.size) return
  const antes = await transporte.stats()
  const windowMs = 1500
  const janela = Date.now()
  const [observations] = await Promise.all([
    Promise.all(telas.map(t => observarQuadrosTela(t.track, windowMs, 100))),
    new Promise(resolve => setTimeout(resolve, windowMs)),
  ])
  if (!ativa()) return
  const depois = await transporte.stats()
  if (!ativa()) return
  const local = new Map()
  const comum = { janela, modo: transporte.nome, visibilidade: document.visibilityState }
  for (const [i, f] of telas.entries()) {
    if (fontes.porId(f.id)?.track !== f.track) continue
    const fields = { ...comum, fonte: f.id, geracao: f.geracao, stream: f.stream.id, idadeMs: janela - f.inicioCaptura }
    local.set(f.track.id, fields)
    const s = f.track.getSettings()
    emit('captura_tela', { ...fields, ...observations[i], largura: s.width, altura: s.height,
      fpsConfigurado: s.frameRate, superficie: s.displaySurface, dica: f.track.contentHint,
      trackMuda: f.track.muted, trackHabilitada: f.track.enabled })
  }

  const atuais = receivedScreens(pessoas)
  for (const snapshot of depois) {
    const { pessoa, relatorio, conexao, midias } = snapshot
    const inicio = antes.find(p => p.pessoa === pessoa && p.conexao === conexao)
    const previous = inicio?.relatorio
    if (!previous) continue
    for (const r of relatorio.values()) {
      const first = previous.get(r.id)
      if (r.kind !== 'video' || !first || !(r.timestamp > first.timestamp)) continue
      if (first.type !== r.type || first.ssrc !== r.ssrc || first.mid !== r.mid) continue
      const m = midiaRtp(snapshot, r), original = midiaRtp(inicio, first)
      if (midias && (!m || !original || m.tipo !== 'tela-video' ||
          ['mid', 'track', 'dono', 'fonte', 'geracao', 'stream', 'tipo'].some(k => m[k] !== original[k]))) continue
      const ms = r.timestamp - first.timestamp
      const delta = (fim, inicio) => Number.isFinite(fim) && Number.isFinite(inicio) && fim >= inicio ? fim - inicio : undefined
      const taxa = (r, field) => {
        const n = delta(r[field], first[field])
        return n === undefined ? undefined : n * 1000 / ms
      }
      const icePair = relatorio.get(relatorio.get(r.transportId)?.selectedCandidatePairId)
      const tr = resumoTransporte(relatorio, icePair)
      const caminho = { caminho: tr?.caminho, rttTransporteMs: tr?.rttMs, bweKbps: tr?.bweKbps }
      if (r.type === 'inbound-rtp') {
        const track = r.trackIdentifier ?? m?.track
        if ((first.trackIdentifier ?? original?.track) !== track) continue
        const f = recebidas.get(track), fim = atuais.get(track)
        if (!f || !fim || fim.stream !== f.stream || fim.dono !== f.dono || fim.geracao !== f.geracao) continue
        if (m && (m.dono !== f.dono || m.stream !== f.stream || (f.fonte && f.fonte !== m.fonte))) continue
        emit('recepcao_tela', { ...comum, ...f, fonte: f.fonte ?? m?.fonte, geracao: f.geracao ?? m?.geracao,
          par: pessoa, intervaloStatsMs: Math.round(ms),
          ...caminho, recebe: receiveSummary(relatorio, r, taxa, first), ssrc: r.ssrc,
          quadrosDecodificadosTotal: r.framesDecoded, quadrosDescartadosTotal: r.framesDropped,
          pacotesRecebidosTotal: r.packetsReceived, pacotesPerdidosTotal: r.packetsLost,
          segundosDecodificandoTotal: r.totalDecodeTime })
      } else if (r.type === 'outbound-rtp') {
        const origem = relatorio.get(r.mediaSourceId), originBefore = previous.get(first.mediaSourceId)
        const track = origem?.trackIdentifier ?? m?.track
        const f = local.get(track)
        if (!f || (originBefore?.trackIdentifier ?? original?.track) !== track) continue
        if (m && (m.track !== track || m.fonte !== f.fonte || m.geracao !== f.geracao)) continue
        const remoteInbound = relatorio.get(r.remoteId)
        const pacotes = delta(r.packetsSent, first.packetsSent)
        const sendDelay = delta(r.totalPacketSendDelay, first.totalPacketSendDelay)
        emit('envio_tela', { ...f, dono: m?.dono, par: pessoa, intervaloStatsMs: Math.round(ms), ...caminho,
          cargaConcorrente: cargaConcorrente(previous, relatorio, r),
          filaEnvioMsPorPacote: pacotes > 0 && sendDelay !== undefined ? Math.round(sendDelay * 1000 / pacotes) : undefined,
          quadrosCapturados: delta(origem?.frames, originBefore?.frames),
          quadrosCodificados: delta(r.framesEncoded, first.framesEncoded),
          ssrc: r.ssrc, quadrosCapturadosTotal: origem?.frames, quadrosCodificadosTotal: r.framesEncoded,
          bytesEnviadosTotal: r.bytesSent, bytesRetransmitidosTotal: r.retransmittedBytesSent,
          segundosCodificando: delta(r.totalEncodeTime, first.totalEncodeTime),
          envio: resumoEnvio(relatorio, r, remoteInbound, taxa, first) })
      }
    }
  }
}
