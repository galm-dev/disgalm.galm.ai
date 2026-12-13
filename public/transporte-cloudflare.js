// Cloudflare Realtime SFU transport (phase 1 trial). Same contract as
// transporte.js: the room does not know whether media goes direct or via SFU.
//
// One RTCPeerConnection to the SFU and one SFU session for it. Each source is
// published once, not per person; each person subscribes to the room catalog
// in a single layer. The browser does not call the SFU API: it requests the
// Worker (/sfu) via api(op, corpo), and the Worker checks everything.
//
// API rules followed here:
// - all session mutations (publish, subscribe, close, renegotiate) pass through
//   one queue and finish the SDP exchange before the next;
//   https://developers.cloudflare.com/realtime/sfu/concepts/negotiation/
// - publish: our offer with sendonly transceivers, SFU answer; subscribe: SFU
//   offers, we answer via /renegotiate; close: stop() the transceiver and offer;
//   https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/
// - mid identifies the track on our connection; the subscriber gets another mid.
//   https://developers.cloudflare.com/realtime/sfu/concepts/sessions-tracks/
//
// SFU does not preserve the publisher's MediaStream.id. The room classifies
// screen, camera and voice by announced id, so the received track reaches it
// with the owner's published stream id from the catalog.
(() => {
  const CANDIDATE_WAIT_MS = 2000
  const CONNECTION_WAIT_MS = 10_000
  // Source just published without packets yet (empty_track_error,
  // not_found_track_error), or publisher still connecting: wait 1, 2, 4, 8, 8 s.
  const SIGNATURE_ATTEMPTS = 6
  const SAMPLE_MS = 2000

  const opusEstereo = (sdp, profiles, fontes) => disgalmTransporte.ajustarOpus(sdp, profiles, fontes)
  const desc = d => ({ type: d.type, sdp: d.sdp })
  const keyOf = f => `${f.dono}/${f.fonte}`

  function criarTransporteCloudflare(app, { api } = {}) {
    disgalmTransporte.conferirGanchos(app)
    if (typeof api !== 'function') throw new TypeError('transporte sfu sem api')
    const { log, telemetria } = app

    const pessoas = new Map()      // id → nome, people in the room
    const pubs = new Map()         // fonte.id → { fonte, tr, mid }
    const subs = new Map()         // 'dono/fonte' → { dono, fonte, tipo, stream, mid }
    const falhas = new Map()       // 'dono/fonte' → { n, esperando } das assinaturas que falharam
    let bytes = new Map()        // mid → { total, relatado, direcao, fonte, tipo, dono }
    let catalogo = [], versao = 0
    let pc = null, sessao = null, sampler = null
    let diagnostico = null
    let lastLimits = null
    // Each new connection is another attempt: work queued for the previous one
    // does not run on the new one.
    let tentativa = 0
    let fila = Promise.resolve()

    function enqueue(nome, fn) {
      const myAttempt = tentativa
      fila = fila.then(() => myAttempt === tentativa ? fn() : undefined).catch(e => {
        // Budget denied: the room warns once; the source is not sent.
        if (e.status === 503) app.aviso?.('sfu_cota_fonte')
        log(`sfu ${nome}: ${e.message}`)
        telemetria('sfu_erro', { op: nome, erro: String(e.message).slice(0, 200), status: e.status ?? null })
      })
      return fila
    }

    // ---------- connection ----------

    function ensurePc() {
      if (pc) return pc
      const ownPc = pc = new RTCPeerConnection({
        iceServers: app.ice(),
        iceTransportPolicy: app.soRelay() ? 'relay' : 'all',
        bundlePolicy: 'max-bundle',
      })
      diagnostico = { pc, amostras: [], anteriores: new Map(), transicoes: new Map() }
      ownPc.ontrack = e => { if (pc === ownPc) trackArrived(e) }
      ownPc.onconnectionstatechange = () => {
        if (ownPc !== pc) return
        log(`SFU: conexão ${ownPc.connectionState}`)
        telemetria('sfu_conexao', { estado: ownPc.connectionState })
        if (ownPc.connectionState === 'failed') rebuild('falhou')
      }
      let busy = false
      sampler = setInterval(async () => {
        if (busy || ownPc !== pc) return
        busy = true
        try {
          const snapshot = await coletar()
          if (snapshot && ownPc === pc) await app.amostrar('sfu', pc, diagnostico.anteriores, snapshot)
        } catch (e) { log(`SFU stats: ${e.message}`) }
        finally { busy = false }
      }, SAMPLE_MS)
      return ownPc
    }

    // The API requires local description after gathering candidates. Use a
    // deadline: a network that never finishes gathering would stall the queue.
    function mergeCandidates(p) {
      if (p.iceGatheringState === 'complete') return
      return new Promise(fim => {
        const deadline = setTimeout(pronto, CANDIDATE_WAIT_MS)
        function pronto() {
          clearTimeout(deadline)
          p.removeEventListener?.('icegatheringstatechange', mudou)
          fim()
        }
        function mudou() { if (p.iceGatheringState === 'complete') pronto() }
        p.addEventListener?.('icegatheringstatechange', mudou)
      })
    }

    // After the first exchange, the next mutation waits for connection: the API
    // allows only 5 s for transport-dependent operations, and an SFU offer
    // applied during ICE left the connection stuck in 'connecting'.
    // https://developers.cloudflare.com/realtime/sfu/platform/limits/
    function awaitConnection(p) {
      if (p.connectionState === 'connected') return
      return new Promise((fim, falha) => {
        // If connection misses the deadline, rebuild immediately without
        // waiting another 15 s for the browser's 'failed'.
        const deadline = setTimeout(() => {
          pronto()
          falha(new Error(`SFU: conexão ${p.connectionState} após ${CONNECTION_WAIT_MS / 1000} s`))
          if (p === pc) rebuild('sem_conexao')
        }, CONNECTION_WAIT_MS)
        function pronto() { clearTimeout(deadline); p.removeEventListener?.('connectionstatechange', mudou) }
        function mudou() {
          if (p.connectionState === 'connected') { pronto(); fim() }
          else if (p.connectionState === 'failed' || p.connectionState === 'closed') { pronto(); falha(new Error(`SFU: conexão ${p.connectionState}`)) }
        }
        p.addEventListener?.('connectionstatechange', mudou)
      })
    }

    // Create the session as the first SDP exchange begins: a session created
    // but never connected expires.
    async function ensureSession() {
      if (sessao) return sessao
      const p = pc
      const r = await api('sessao', {})
      if (p !== pc) {
        await api('encerrar', { sessao: r.sessao })
        throw new Error('sessão substituída')
      }
      sessao = r.sessao
      telemetria('sfu_sessao', { criada: true })
      return sessao
    }

    function closeConnection() {
      tentativa++
      clearInterval(sampler)
      sampler = null
      const final = fecharUso()
      if (diagnostico) app.conexaoEncerrada?.('sfu', diagnostico)
      diagnostico = null
      try { pc?.close() } catch {}
      pc = null
      sessao = null
      for (const s of subs.values()) endReceived(s)
      pubs.clear()
      subs.clear()
      falhas.clear()
      bytes = new Map()
      return final
    }

    // SFU connection died: close what can be closed, open a new session and
    // republish/resubscribe. Long reconnection belongs to phase 3. Limit cycles
    // to three attempts in two minutes, then wait for the room (join, new catalog).
    const redone = []
    function rebuild(motivo, retry = true) {
      const agora = Date.now()
      while (redone.length && agora - redone[0] > 120_000) redone.shift()
      const desistiu = !retry || redone.length >= 3
      const velha = sessao
      telemetria('sfu_reconstruir', { motivo, desistiu })
      closeConnection()
      if (velha) enqueue('encerrar', async () => {
        try { await api('encerrar', { sessao: velha }) }
        catch (e) { if (e.status !== 403) throw e } // Worker may have already discarded it.
      })
      if (desistiu) return
      redone.push(agora)
      enqueue('publicar', () => publishNow(app.fontes.lista()))
      enqueue('assinar', reconcile)
    }

    // ---------- publish ----------

    async function publishNow(lista) {
      lista = lista.filter(f => !pubs.has(f.id) && app.fontes.porId(f.id) === f)
      if (!lista.length) return
      const p = ensurePc()
      const novos = lista.map(fonte => ({ fonte, tr: p.addTransceiver(fonte.track,
        { direction: 'sendonly', streams: fonte.stream ? [fonte.stream] : [] }) }))
      disgalmTransporte.aplicarPreferenciaCodec(p, app.ordemCodecs?.())
      const oferta = await p.createOffer()
      const offerProfiles = disgalmTransporte.perfisOpusDoPc(p, app.fontes)
      oferta.sdp = opusEstereo(oferta.sdp, offerProfiles, app.fontes)
      await p.setLocalDescription(oferta)
      await mergeCandidates(p)
      let r
      try {
        if (pc !== p) return
        await ensureSession()
        if (pc !== p) return
        r = await api('publicar', { sessao, sdp: desc(p.localDescription), fontes: novos.map(({ fonte, tr }) => ({
          fonte: fonte.id, mid: tr.mid, stream: fonte.stream?.id || 'sem-stream', geracao: fonte.geracao })) })
        if (r?.sdp?.type !== 'answer') throw new Error('SFU sem resposta')
      } catch (e) {
        // Unanswered offer: return to stable and release transceivers.
        await p.setLocalDescription({ type: 'rollback' }).catch(() => {})
        for (const { tr } of novos) try { tr.stop() } catch {}
        throw e
      }
      // SFU's answer does not always contain stereo=1; Chrome encodes mono without it.
      // For mic keep 'voz' (48 kbps mono + DTX) instead of reserving 128 kbps.
      const answerProfiles = disgalmTransporte.perfisOpusDoPc(p, app.fontes)
      await p.setRemoteDescription({ type: 'answer', sdp: opusEstereo(r.sdp.sdp, answerProfiles, app.fontes) })
      await awaitConnection(p)
      for (const { fonte, tr } of novos) {
        if (pc !== p) return
        const res = r.fontes?.find(x => x.fonte === fonte.id)
        const ok = !!res && !res.erro
        if (ok) {
          pubs.set(fonte.id, { fonte, tr, mid: tr.mid })
          bytes.set(tr.mid, { total: 0, relatado: 0, direcao: 'envio', fonte: fonte.id, tipo: fonte.tipo })
          if (lastLimits) {
            const lim = lastLimits(fonte)
            if (lim) await disgalmTransporte.aplicarParametrosSender(tr.sender, lim, log)
          }
        } else tr.sender.replaceTrack(null).catch(() => {})
        telemetria('sfu_publicou', { fonte: fonte.id, tipo: fonte.tipo, ok, erro: res?.erro ?? (res ? null : 'sem resultado') })
      }
    }

    async function stopNow(id) {
      const p = pubs.get(id)
      if (!p || !pc) return
      await coletar()
      if (pubs.get(id) !== p) return
      pubs.delete(id)
      report(p.mid)
      bytes.delete(p.mid)
      try { p.tr.stop() } catch {}
      await closeMids([p.mid])
    }

    // Negotiated close: the transceiver has already stopped; the new offer carries it.
    async function closeMids(mids) {
      const p = pc
      try {
        await negociarFechamento(p, mids)
      } catch (e) {
        if (pc === p) rebuild('fechar')
        throw e
      }
    }

    async function negociarFechamento(pc, mids) {
      const oferta = await pc.createOffer()
      await pc.setLocalDescription(oferta)
      await mergeCandidates(pc)
      const r = await api('fechar', { sessao, mids, sdp: desc(pc.localDescription) })
      if (r?.sdp?.type === 'answer') await pc.setRemoteDescription(r.sdp)
      else throw new Error('SFU sem resposta ao fechar')
      if (mids.some(mid => !r.mids?.some(m => m.mid === mid && !m.erro)))
        throw new Error('fechamento SFU incompleto')
    }

    // ---------- subscribe ----------

    // The catalog says what exists; turn it into subscriptions here. Subscribe
    // to new sources, close missing ones, and ignore people outside the room.
    async function reconcile() {
      const tentativaAtual = tentativa
      const eu = app.meuId()
      const wanted = new Map(catalogo.filter(f => f.dono !== eu && pessoas.has(f.dono)).map(f => [keyOf(f), f]))
      const sobrando = [...subs.values()].filter(s => !wanted.has(keyOf(s)))
      if (sobrando.length && pc) {
        await coletar()
        if (tentativaAtual !== tentativa) return
        for (const s of sobrando) {
          subs.delete(keyOf(s))
          report(s.mid)
          bytes.delete(s.mid)
          const tr = pc.getTransceivers().find(t => t.mid === s.mid)
          try { tr?.stop() } catch {}
          endReceived(s, tr)
        }
        await closeMids(sobrando.map(s => s.mid))
      }
      if (tentativaAtual !== tentativa) return
      for (const k of falhas.keys()) if (!wanted.has(k)) falhas.delete(k)

      // A failed source waits its turn; another reconciliation does not hurry it.
      const missing = [...wanted.values()].filter(f => {
        const falha = falhas.get(keyOf(f))
        return !subs.has(keyOf(f)) && !falha?.esperando && (falha?.n ?? 0) < SIGNATURE_ATTEMPTS
      })
      if (!missing.length) return
      const p = ensurePc()
      await ensureSession()
      if (pc !== p) return
      const r = await api('assinar', { sessao, alvos: missing.map(f => ({ dono: f.dono, fonte: f.fonte })) })
      if (pc !== p) return
      // Each subscription's mid before applying the offer: ontrack fires during it.
      let redo = 0
      for (const f of missing) {
        const res = r?.alvos?.find(a => a.dono === f.dono && a.fonte === f.fonte)
        if (res?.mid && !res.erro) {
          subs.set(keyOf(f), { dono: f.dono, fonte: f.fonte, tipo: f.tipo, stream: f.stream, geracao: f.geracao, mid: res.mid })
          bytes.set(res.mid, { total: 0, relatado: 0, direcao: 'recebe', fonte: f.fonte, tipo: f.tipo, dono: f.dono })
          falhas.delete(keyOf(f))
        } else {
          // Publication without packets yet (empty_track_error) or unreachable:
          // retry a few times with increasing delay.
          const n = (falhas.get(keyOf(f))?.n ?? 0) + 1
          falhas.set(keyOf(f), { n, esperando: n < SIGNATURE_ATTEMPTS })
          if (n < SIGNATURE_ATTEMPTS) redo = Math.max(redo, Math.min(8000, 1000 * 2 ** (n - 1)))
        }
        telemetria('sfu_assinou', { dono: f.dono, fonte: f.fonte, tipo: f.tipo, ok: !!res?.mid && !res.erro, erro: res?.erro ?? null })
      }
      if (r?.renegociar) {
        try {
          if (r.sdp?.type !== 'offer') throw new Error('SFU sem oferta')
          await p.setRemoteDescription(r.sdp)
          const resposta = await p.createAnswer()
          const subProfiles = disgalmTransporte.perfisOpusDoPc(p, app.fontes)
          for (const s of subs.values())
            if (s.mid) subProfiles.set(String(s.mid), s.tipo === 'mic' ? 'voz' : 'estereo')
          resposta.sdp = opusEstereo(resposta.sdp, subProfiles, app.fontes)
          await p.setLocalDescription(resposta)
          await mergeCandidates(p)
          if (pc !== p) return
          await api('renegociar', { sessao, sdp: desc(p.localDescription) })
          await awaitConnection(p)
        } catch (e) {
          // ontrack may already have fired. Discard the whole uncertain SDP state.
          if (pc === p) rebuild('renegociar', e.status !== 503)
          throw e
        }
      }
      if (pc !== p) return
      if (redo) {
        const myAttempt = tentativa
        setTimeout(() => {
          if (myAttempt !== tentativa) return
          for (const falha of falhas.values()) falha.esperando = false
          enqueue('assinar', reconcile)
        }, redo)
      }
    }

    function trackArrived(e) {
      const s = [...subs.values()].find(x => x.mid === e.transceiver?.mid)
      if (!s) return log(`SFU: track no mid ${e.transceiver?.mid} sem assinatura`)
      s.track = e.track
      app.trackRecebida(s.dono, e.track, { id: s.stream })
    }

    // stop() on the transceiver ends the received track without firing 'ended';
    // the room uses 'ended' to remove that source's <audio> and video.
    function endReceived(s, tr) {
      const t = s.track ?? tr?.receiver?.track
      if (t && typeof Event === 'function') try { t.dispatchEvent(new Event('ended')) } catch {}
    }

    // ---------- usage ----------
    // Bytes per source on both sides. Sample locally without calling the Worker;
    // report with telemetry (on exit, source end or subscription end).

    function contabilizar(st, counters) {
      st.forEach(r => {
        const b = counters.get(String(r.mid))
        if (!b) return
        if (r.type === 'outbound-rtp' && b.direcao === 'envio') b.total = Math.max(b.total, r.bytesSent ?? 0)
        if (r.type === 'inbound-rtp' && b.direcao === 'recebe') b.total = Math.max(b.total, r.bytesReceived ?? 0)
      })
    }

    async function coletar() {
      const p = pc
      if (!p) return
      const midias = new Map()
      for (const { fonte: f, tr, mid } of pubs.values())
        midias.set(mid, { mid, direcao: 'envio', dono: app.meuId(), fonte: f.id, tipo: f.tipo,
          geracao: f.geracao, stream: f.stream?.id, track: tr.sender.track?.id })
      for (const { mid, dono, fonte, tipo, geracao, stream, track } of subs.values())
        midias.set(mid, { mid, direcao: 'recebe', dono, fonte, tipo, geracao, stream, track: track?.id })
      let relatorio
      try { relatorio = await p.getStats() } catch { return }
      if (p !== pc) return
      contabilizar(relatorio, bytes)
      return { pessoa: 'sfu', conexao: tentativa, midias, relatorio }
    }

    async function fecharUso() {
      if (!pc || !bytes.size) return
      // Start getStats before synchronous close. Its result belongs to this
      // connection and room even if the next join has already started.
      const counters = bytes
      const emit = app.telemetriaFinal?.() ?? telemetria
      try { contabilizar(await pc.getStats(), counters) } catch {}
      for (const mid of counters.keys()) report(mid, counters, emit)
    }

    function report(mid, counters = bytes, emit = telemetria) {
      const b = counters.get(mid)
      if (!b || b.total <= b.relatado) return
      emit('sfu_bytes', { fonte: b.fonte, tipo: b.tipo, direcao: b.direcao, dono: b.dono ?? null,
        bytes: b.total - b.relatado })
      b.relatado = b.total
    }

    // ---------- people ----------

    const connectionOf = () => ({ pc: pc ?? { connectionState: 'closed', iceConnectionState: 'closed', signalingState: 'closed' },
      amostras: [], relay: null })

    function chegou(id, nome) {
      if (pessoas.has(id)) return false
      pessoas.set(id, nome)
      app.pessoaConectando(id, nome)
      return true
    }

    function tirar(id) {
      if (!pessoas.has(id)) return
      app.pessoaDesconectando(id, connectionOf())
      pessoas.delete(id)
      app.pessoaDesconectada(id)
      enqueue('assinar', reconcile)
    }

    const transporte = {
      nome: 'sfu',
      // No per-person connection: per-peer diagnostics stay empty.
      pares: new Map(),

      entrar(presentes, { retomada } = {}) {
        if (!retomada) {
          for (const id of [...pessoas.keys()]) tirar(id)
          closeConnection()
        }
        for (const { id, nome } of presentes) chegou(id, nome)
        enqueue('publicar', () => publishNow(app.fontes.lista()))
        enqueue('assinar', reconcile)
      },

      pessoaEntrou(id, nome) {
        if (!chegou(id, nome)) return
        enqueue('assinar', reconcile)
      },

      // Returning peers' media never depended on WebSocket.
      pessoaVoltou(id, nome) {
        const nova = chegou(id, nome)
        enqueue('assinar', reconcile)
        return nova
      },

      // Outage with resumption: their sources remain in SFU and the catalog.
      pessoaSaiu(id, { volta } = {}) {
        if (volta) return false
        tirar(id)
        return true
      },

      limparAusentes(presentes) {
        for (const id of [...pessoas.keys()])
          if (!presentes.has(id) && !catalogo.some(f => f.dono === id)) tirar(id)
      },

      sair() {
        for (const id of [...pessoas.keys()]) tirar(id)
        const final = closeConnection()
        catalogo = []
        versao = 0
        return final
      },

      // In an SFU room peers do not negotiate with each other; only announced
      // state goes over WebSocket, and the room handles that.
      receberSinal(de) { log(`SFU: sinal de transporte de ${app.nome(de) ?? de} ignorado`) },

      atualizarCatalogo({ versao: v, fontes } = {}) {
        if (!Number.isInteger(v) || v < versao || !Array.isArray(fontes)) return
        versao = v
        catalogo = fontes
        enqueue('assinar', reconcile)
      },

      publicar(fonte) { enqueue('publicar', () => publishNow([fonte])) },

      // replaceTrack does not renegotiate: the SFU publication stays the same.
      async substituir(fonte, track) {
        const p = pubs.get(fonte.id)
        if (p) await p.tr.sender.replaceTrack(track)
      },

      parar(fonte) { enqueue('parar', () => stopNow(fonte.id)) },

      assinar: dono => pessoas.has(dono),

      // One copy to the SFU, regardless of viewer count.
      planejarEnvio({ kbpsTela, orcamentoKbps = 0, telas = 0 }) {
        const kbpsPorCopia = orcamentoKbps ? Math.min(kbpsTela, orcamentoKbps) : kbpsTela
        return { copias: 1, kbpsPorCopia, kbpsPorTela: Math.floor(kbpsPorCopia / Math.max(1, telas)) }
      },

      async aplicarEnvio(limits) {
        lastLimits = limits
        for (const { fonte, tr } of pubs.values()) {
          if (!tr.sender?.track) continue
          const lim = limits(fonte)
          if (lim) await disgalmTransporte.aplicarParametrosSender(tr.sender, lim, log)
        }
      },

      get diagnostico() { return diagnostico },
      async stats() {
        const snapshot = await coletar()
        return snapshot ? [snapshot] : []
      },

      relatarUso() { for (const mid of bytes.keys()) report(mid) },

      // The SFU API does not document ICE restart. Relay connections rebuild the
      // session with the new credential; direct connections only replace the list.
      async atualizarIce(servers) {
        if (!pc) return 0
        try { disgalmTransporte.trocarIce(pc, servers) } catch (e) { log(`setConfiguration: ${e.message}`); return 0 }
        if (!disgalmTransporte.temTurn(servers) || !await disgalmTransporte.usaRelay(pc)) return 0
        rebuild('credencial')
        return 1
      },

      // For tests and diagnostics: what is published and subscribed.
      estado: () => ({ sessao, versao, publicadas: [...pubs.keys()],
        assinadas: [...subs.values()].map(s => ({ dono: s.dono, fonte: s.fonte, mid: s.mid })),
        conexao: pc?.connectionState ?? null,
        transceivers: pc ? pc.getTransceivers().filter(t => !t.stopped && t.currentDirection !== 'stopped').length : 0,
        detalhe: () => pc?.getTransceivers().map(t => [t.mid, t.direction, t.currentDirection ?? null, t.receiver?.track?.kind ?? null]) ?? [] }),
      ocioso: () => fila,
    }
    return disgalmTransporte.validar(transporte)
  }

  globalThis.criarTransporteCloudflare = criarTransporteCloudflare
})()
