// Compare the image BEFORE the encoder. The first frame is the reference. Only
// counts leave this function. Reduced resolution makes the comparison approximate.
// intervaloMinMs limits GPU→CPU readbacks (e.g. 100 ms ≈ 10 Hz in production)
// without blocking the reader: skipped frames are closed immediately.
async function observarQuadrosTela(track, janelaMs, intervaloMinMs = 0) {
  if (!globalThis.MediaStreamTrackProcessor) return { observacao: 'indisponivel' }
  let leitor, timer
  try {
    const canvas = new OffscreenCanvas(96, 54)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const processor = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 })
    leitor = processor.readable.getReader()
    timer = setTimeout(() => leitor.cancel().catch(() => {}), janelaMs)
    const inicio = performance.now()
    let anterior, observados = 0, mudancas = 0, ultimaAmostra = -Infinity
    for (;;) {
      const { value: quadro, done } = await leitor.read()
      if (done) break
      const agora = performance.now()
      const ler = agora - inicio < janelaMs && (!intervaloMinMs || agora - ultimaAmostra >= intervaloMinMs)
      try {
        if (agora - inicio >= janelaMs) break
        if (!ler) continue
        ctx.drawImage(quadro, 0, 0, canvas.width, canvas.height)
      } finally { quadro.close() }
      ultimaAmostra = agora
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      if (anterior && pixels.some((valor, i) => valor !== anterior[i])) mudancas++
      anterior = pixels
      observados++
    }
    return { observacao: 'amostrada', duracaoMs: Math.round(performance.now() - inicio),
      quadrosObservados: observados, comparacoes: Math.max(0, observados - 1), mudancas,
      descartadosNaObservacao: processor.discardedFrames }
  } catch (e) {
    return { observacao: 'falhou', erro: e.name }
  } finally {
    clearTimeout(timer)
    if (leitor) {
      await leitor.cancel().catch(() => {})
      leitor.releaseLock()
    }
  }
}

function telasRecebidas(pessoas) {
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
  const concorrente = r => r.type === 'outbound-rtp' && r.transportId === tela.transportId && r.id !== tela.id
  let audio = 0, video = 0
  for (const r of antes.values()) {
    if (concorrente(r) && !concorrente(depois.get(r.id) ?? {})) return undefined
  }
  for (const r of depois.values()) {
    if (!concorrente(r)) continue
    const prev = antes.get(r.id)
    if (!prev || !concorrente(prev) || r.ssrc !== prev.ssrc || r.kind !== prev.kind) return undefined
    const ms = r.timestamp - prev.timestamp, bytes = r.bytesSent - prev.bytesSent
    if (!(ms > 0) || !Number.isFinite(bytes) || bytes < 0) return undefined
    if (r.kind === 'audio') audio += bytes * 8 / ms
    if (r.kind === 'video') video += bytes * 8 / ms
  }
  return { audioKbps: Math.round(audio), outroVideoKbps: Math.round(video) }
}

async function medirQuadrosTela(fontes, pessoas, transporte, ativa, emitir) {
  const telas = fontes.lista().filter(f => f.tipo === 'tela-video').map(f => ({ ...f }))
  const recebidas = telasRecebidas(pessoas)
  if (!telas.length && !recebidas.size) return
  const antes = await transporte.stats()
  const janelaMs = 1500
  const janela = Date.now()
  const [observacoes] = await Promise.all([
    Promise.all(telas.map(t => observarQuadrosTela(t.track, janelaMs, 100))),
    new Promise(resolve => setTimeout(resolve, janelaMs)),
  ])
  if (!ativa()) return
  const depois = await transporte.stats()
  if (!ativa()) return
  const local = new Map()
  const comum = { janela, modo: transporte.nome, visibilidade: document.visibilityState }
  for (const [i, f] of telas.entries()) {
    if (fontes.porId(f.id)?.track !== f.track) continue
    const campos = { ...comum, fonte: f.id, geracao: f.geracao, stream: f.stream.id, idadeMs: janela - f.inicioCaptura }
    local.set(f.track.id, campos)
    const s = f.track.getSettings()
    emitir('captura_tela', { ...campos, ...observacoes[i], largura: s.width, altura: s.height,
      fpsConfigurado: s.frameRate, superficie: s.displaySurface, dica: f.track.contentHint,
      trackMuda: f.track.muted, trackHabilitada: f.track.enabled })
  }

  const atuais = telasRecebidas(pessoas)
  for (const { pessoa, relatorio } of depois) {
    const anterior = antes.find(p => p.pessoa === pessoa)?.relatorio
    if (!anterior) continue
    for (const r of relatorio.values()) {
      const primeiro = anterior.get(r.id)
      if (r.kind !== 'video' || !primeiro || !(r.timestamp > primeiro.timestamp)) continue
      const ms = r.timestamp - primeiro.timestamp
      const delta = (fim, inicio) => Number.isFinite(fim) && Number.isFinite(inicio) && fim >= inicio ? fim - inicio : undefined
      const taxa = (r, campo) => {
        const n = delta(r[campo], primeiro[campo])
        return n === undefined ? undefined : n * 1000 / ms
      }
      const parIce = relatorio.get(relatorio.get(r.transportId)?.selectedCandidatePairId)
      const tr = resumoTransporte(relatorio, parIce)
      const caminho = { caminho: tr?.caminho, rttTransporteMs: tr?.rttMs, bweKbps: tr?.bweKbps }
      if (r.type === 'inbound-rtp') {
        const f = recebidas.get(r.trackIdentifier), fim = atuais.get(r.trackIdentifier)
        if (!f || !fim || fim.stream !== f.stream || fim.dono !== f.dono || fim.geracao !== f.geracao) continue
        emitir('recepcao_tela', { ...comum, ...f, par: pessoa, intervaloStatsMs: Math.round(ms),
          ...caminho, recebe: resumoRecebe(relatorio, r, taxa), ssrc: r.ssrc,
          quadrosDecodificadosTotal: r.framesDecoded, quadrosDescartadosTotal: r.framesDropped,
          pacotesRecebidosTotal: r.packetsReceived, pacotesPerdidosTotal: r.packetsLost,
          segundosDecodificandoTotal: r.totalDecodeTime })
      } else if (r.type === 'outbound-rtp') {
        const origem = relatorio.get(r.mediaSourceId), origemAntes = anterior.get(primeiro.mediaSourceId)
        const f = local.get(origem?.trackIdentifier)
        if (!f || origemAntes?.trackIdentifier !== origem.trackIdentifier) continue
        const retorno = relatorio.get(r.remoteId)
        const pacotes = delta(r.packetsSent, primeiro.packetsSent)
        const atraso = delta(r.totalPacketSendDelay, primeiro.totalPacketSendDelay)
        emitir('envio_tela', { ...f, par: pessoa, intervaloStatsMs: Math.round(ms), ...caminho,
          cargaConcorrente: cargaConcorrente(anterior, relatorio, r),
          filaEnvioMsPorPacote: pacotes > 0 && atraso !== undefined ? Math.round(atraso * 1000 / pacotes) : undefined,
          quadrosCapturados: delta(origem.frames, origemAntes.frames),
          quadrosCodificados: delta(r.framesEncoded, primeiro.framesEncoded),
          ssrc: r.ssrc, quadrosCapturadosTotal: origem.frames, quadrosCodificadosTotal: r.framesEncoded,
          bytesEnviadosTotal: r.bytesSent, bytesRetransmitidosTotal: r.retransmittedBytesSent,
          segundosCodificando: delta(r.totalEncodeTime, primeiro.totalEncodeTime),
          envio: resumoEnvio(relatorio, r, retorno, taxa) })
      }
    }
  }
}
