// Mesh transport: one RTCPeerConnection per person, perfect negotiation
// between peers and signaling over the room WebSocket. Implements the contract
// in transporte.js; the room does not touch connections outside this module,
// except diagnostics, which reads each connection's statistics.
(() => {
  // ---------- Opus profiles and codec preference ----------

  const opusEstereo = (sdp, profiles, fontes) => disgalmTransporte.ajustarOpus(sdp, profiles, fontes)

  async function setLocal(pc, fontes, ordemCodecs) {
    disgalmTransporte.aplicarPreferenciaCodec(pc, ordemCodecs)
    const sd = pc.signalingState === 'have-remote-offer' ? await pc.createAnswer() : await pc.createOffer()
    const profiles = disgalmTransporte.perfisOpusDoPc(pc, fontes, pc.remoteDescription?.sdp)
    sd.sdp = opusEstereo(sd.sdp, profiles, fontes)
    await pc.setLocalDescription(sd)
  }

  const dead = pc => pc.connectionState === 'failed' || pc.connectionState === 'closed'

  function criarTransporteMesh(app) {
    disgalmTransporte.conferirGanchos(app)
    const { log, telemetria } = app
    const pares = new Map()
    let lastLimits = null

    async function applyToPeer(pc, limits) {
      if (!limits) return
      for (const s of pc.getSenders()) {
        if (!s.track) continue
        const fonte = app.fontes.porTrack(s.track)
        const lim = fonte && limits(fonte)
        if (lim) await disgalmTransporte.aplicarParametrosSender(s, lim, log)
      }
    }

    // Each connection has its own id in every message: this reveals when the
    // other side recreated its connection and left ours orphaned.
    const signalPeer = (id, data) => app.sinalizar(id, { ...data, de: pares.get(id)?.conexao })

    // Perfect negotiation roles follow id order, not arrival order: both sides
    // can recreate a connection at once after an outage, so a symmetric rule
    // is needed to guarantee one polite and one impolite peer.
    function createPeer(id, nome) {
      const polite = app.meuId() < id
      // 'relay' discards host and srflx candidates, ensuring a real TURN
      // connection. Otherwise peers almost always connect directly and skip TURN.
      const soRelay = !!app.soRelay()
      const pc = new RTCPeerConnection({
        iceServers: app.ice(),
        iceTransportPolicy: soRelay ? 'relay' : 'all',
      })
      const p = { pc, polite, fazendoOferta: false, ignorandoOferta: false, respostaPendente: false,
                  conexao: Math.random().toString(36).slice(2, 10), remota: null,
                  amostras: [], relato: null }
      pares.set(id, p)
      const publicadas = app.fontes.lista()
      telemetria('par_criado', { par: id, polite, soRelay,
        enviaCam: publicadas.some(f => f.tipo === 'camera'),
        enviaTelas: publicadas.filter(f => f.tipo === 'tela-video').length,
        enviaMic: publicadas.some(f => f.tipo === 'mic') })
      app.pessoaConectando(id, nome)

      // The receiver of a degraded image cannot know why the sender degraded;
      // the sender can. Each side sends its own send stats over this channel.
      // A fixed negotiated id lets both sides create it without ondatachannel.
      // It is peer-to-peer, so signaling's Durable Object gets no extra messages.
      p.canal = pc.createDataChannel('telemetria', { negotiated: true, id: 0 })
      p.canal.onmessage = e => {
        try { p.relato = { ...JSON.parse(e.data), recebidoEm: Date.now() } }
        catch { log(`relato inválido de ${app.nome(id)}`) }
      }

      for (const f of publicadas) pc.addTrack(f.track, f.stream)

      pc.ontrack = e => app.trackRecebida(id, e.track, e.streams[0])

      const erros = new Map()
      let timerErros
      p.emitirErrosIce = () => {
        clearTimeout(timerErros)
        timerErros = null
        for (const { codigo, url, detalhes, contagem } of erros.values()) {
          const texto = detalhes.join(' | ')
          log(`ICE erro ${codigo} em ${url} (×${contagem}) — ${texto}`)
          telemetria('ice_erro', { par: id, codigo, url, texto, contagem })
        }
        erros.clear()
      }
      const tipos = new Set()
      pc.onicecandidate = e => {
        if (!e.candidate) {
          p.emitirErrosIce()
          telemetria('candidatos_locais', { par: id, tipos: [...tipos].join(',') || 'nenhum' })
          return log(`candidatos de ${app.nome(id)}: ${[...tipos].join(', ') || 'NENHUM'}`)
        }
        if (!tipos.has(e.candidate.type)) {
          tipos.add(e.candidate.type)
          log(`candidato ${e.candidate.type}/${e.candidate.protocol} para ${app.nome(id)}`)
        }
        signalPeer(id, { candidate: e.candidate })
      }
      pc.onicecandidateerror = ({ errorCode: codigo, url, errorText }) => {
        const chave = `${codigo}:${url}`
        const erro = erros.get(chave) ?? { codigo, url, detalhes: [], contagem: 0 }
        erro.contagem++
        const texto = errorText?.slice(0, 160)
        if (texto && erro.detalhes.length < 3 && !erro.detalhes.includes(texto)) erro.detalhes.push(texto)
        erros.set(chave, erro)
        // Late errors may have no subsequent end-of-candidates event.
        if (pc.iceGatheringState === 'complete') timerErros ??= setTimeout(p.emitirErrosIce, 1000)
      }

      pc.oniceconnectionstatechange = () => {
        log(`${app.nome(id)}: ${pc.iceConnectionState}`)
        telemetria('ice', { par: id, estado: pc.iceConnectionState })
        if (pc.iceConnectionState === 'connected') { pathType(id, pc); monitor(id, pc) }
        if (pc.iceConnectionState === 'failed') {
          whyFailed(id, pc)
          // Network changed during a call: new candidates, same connection.
          if (app.sinalizacaoAberta()) pc.restartIce()
        }
      }
      pc.onconnectionstatechange = () => {
        log(`${app.nome(id)}: conexão ${pc.connectionState}`)
        telemetria('conexao', { par: id, estado: pc.connectionState })
        if (pares.get(id)?.pc === pc) app.conexaoMudou(id)
      }

      // The impolite peer makes the first offer. If both offer at once and the
      // polite peer has more media (camera on while the other has none), Chromium
      // fails to answer after rollback ("Failed to start SCTP transport") and
      // the connection stays 'new'; this happened with two phones. The event
      // fires again when the answer stabilizes the connection. If the polite peer
      // recreated its connection alone after resumption, nobody else offers, so
      // it offers after 3 s without one.
      pc.onnegotiationneeded = async () => {
        if (polite && !pc.remoteDescription) {
          if (!p.esperandoOferta) p.esperandoOferta = setTimeout(() => {
            if (pares.get(id) === p && !pc.remoteDescription && pc.signalingState === 'stable') negotiate()
          }, 3000)
          return
        }
        return negotiate()
      }
      const negotiate = async () => {
        if (p.fazendoOferta) { p.renegociarDepois = true; return }
        try {
          p.fazendoOferta = true
          await setLocal(pc, app.fontes, app.ordemCodecs?.())
          if (pares.get(id) === p) signalPeer(id, { description: pc.localDescription })
        } catch (e) { log('negotiationneeded:', e.message); telemetria('negociacao_erro', { par: id, erro: e.message }) }
        finally {
          p.fazendoOferta = false
          if (p.renegociarDepois && pares.get(id) === p && pc.signalingState === 'stable') {
            p.renegociarDepois = false
            negotiate()
          }
        }
      }
      return p
    }

    async function pathType(id, pc) {
      const st = await pc.getStats()
      let current
      st.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) current = r })
      if (!current) return
      const l = st.get(current.localCandidateId), r = st.get(current.remoteCandidateId)
      const via = l?.candidateType === 'relay' || r?.candidateType === 'relay' ? 'RELAY (TURN)' : 'direto'
      // With two TURN servers, knowing relay was used does not identify which
      // responded. The relay candidate address identifies the allocating server.
      const quem = l?.candidateType === 'relay' ? ` via ${l.address}` : ''
      log(`caminho com ${app.nome(id)}: ${via}${quem} — ${l?.candidateType}/${r?.candidateType}`)
      telemetria('caminho', { par: id, local: l?.candidateType, protocolo: l?.relayProtocol ?? l?.protocol,
        remoto: r?.candidateType, relay: l?.candidateType === 'relay' ? l.url ?? null : null })
    }

    async function whyFailed(id, pc) {
      const st = await pc.getStats()
      const cand = new Map()
      st.forEach(r => { if (r.type.endsWith('candidate')) cand.set(r.id, r) })
      const linhas = []
      st.forEach(r => {
        if (r.type !== 'candidate-pair') return
        const l = cand.get(r.localCandidateId), rm = cand.get(r.remoteCandidateId)
        linhas.push(`  ${l?.candidateType}/${l?.protocol} → ${rm?.candidateType}: ${r.state}`)
      })
      const remotes = new Set([...cand.values()].filter(c => c.type === 'remote-candidate').map(c => c.candidateType))
      telemetria('ice_falhou', { par: id, pares: linhas.map(l => l.trim()).slice(0, 30),
        candidatosRemotos: [...remotes].join(',') || 'nenhum' })
      log(`por que falhou com ${app.nome(id)}:\n${linhas.join('\n') || '  nenhum par formado'}`)
    }

    function monitor(id, pc) {
      const p = pares.get(id)
      // ICE returns to 'connected' after each 'disconnected': without the guard,
      // each return added another timer and duplicated samples.
      if (!p || p.timer) return
      const previousStats = new Map()
      p.timer = setInterval(async () => {
        if (pares.get(id) !== p) return clearInterval(p.timer)
        try { await app.amostrar(id, pc, previousStats) }
        catch (e) { log(`estatísticas de vídeo: ${e.message}`) }
      }, 2000)
    }

    // An offer sent over the failed socket, or to the other's dead socket,
    // never arrived. localDescription already includes gathered candidates.
    function resync(id) {
      const p = pares.get(id)
      if (p.pc.signalingState === 'have-local-offer') {
        log(`reenviando oferta pendente para ${app.nome(id)}`)
        signalPeer(id, { description: p.pc.localDescription })
      }
      if (p.pc.iceConnectionState === 'failed') p.pc.restartIce()
    }

    function removePeer(id) {
      const p = pares.get(id)
      if (!p) return
      // Departing peers take their samples with them: the room saves them first.
      app.pessoaDesconectando(id, p)
      clearInterval(p.timer)
      p.emitirErrosIce()
      p.pc.close()
      pares.delete(id)
      app.pessoaDesconectada(id)
    }

    // Resume without a live connection, or an unknown person: start from scratch.
    function recriar(id, nome) {
      removePeer(id)
      return createPeer(id, nome)
    }

    // Receive only transport data: description and candidates. Announced person
    // state belongs to the room.
    async function receberSinal(id, data) {
      let p = pares.get(id)
      // Description from another instance: the other side recreated its
      // connection (resumed after an outage or found ours dead). Ours is
      // orphaned; recreate it and accept the offer. An answer was for the
      // orphaned connection: the new one negotiates from scratch.
      const offer = data.description?.type === 'offer'
      if (data.de && data.description && (p ? p.remota && p.remota !== data.de : offer)) {
        log(`${app.nome(id) ?? id} recriou a conexão — recriando a nossa`)
        telemetria('par_recriado', { par: id })
        p = recriar(id, app.nome(id) ?? '?')
        app.pessoaReconectada(id)
        if (!offer) return
      }
      if (!p) return
      if (data.de && !data.description && p.remota && p.remota !== data.de) return
      const { pc } = p
      try {
        if (data.description) {
          // A late answer to an offer already replaced or rolled back after a
          // collision arrives in 'stable': ignore it without dropping the call.
          if (data.description.type === 'answer' && pc.signalingState === 'stable') {
            telemetria('resposta_ignorada', { par: id })
            return log(`resposta atrasada de ${app.nome(id)} ignorada`)
          }
          // receberSinal has no queue: the answerer's renegotiation follows its
          // answer while setRemoteDescription(answer) is pending and the
          // connection is in have-local-offer. This is not a collision; the
          // browser applies both in order. Only crossed offers collide.
          const pronto = !p.fazendoOferta && (pc.signalingState === 'stable' || p.respostaPendente)
          const collision = data.description.type === 'offer' && !pronto
          p.ignorandoOferta = !p.polite && collision
          if (p.ignorandoOferta) {
            telemetria('oferta_ignorada', { par: id })
            return log(`oferta ignorada de ${app.nome(id)} (impolite)`)
          }
          // Only an applied description binds the instance: a leftover from the
          // connection ours replaced would make us drop the new one's answer.
          if (data.de) p.remota = data.de
          p.respostaPendente = data.description.type === 'answer'
          try { await pc.setRemoteDescription(data.description) }
          catch (e) { if (!pc.remoteDescription) p.remota = null; throw e }
          finally { p.respostaPendente = false }
          // The connection was recreated while this waited: the answer would
          // be sent with the new connection's id.
          if (pares.get(id) !== p) return
          if (data.description.type === 'offer') {
            await setLocal(pc, app.fontes, app.ordemCodecs?.())
            if (pares.get(id) === p) signalPeer(id, { description: pc.localDescription })
          }
          if (pares.get(id) === p && lastLimits && pc.signalingState === 'stable')
            await applyToPeer(pc, lastLimits)
        } else if (data.candidate) {
          try { await pc.addIceCandidate(data.candidate) } catch (e) { if (!p.ignorandoOferta) throw e }
        }
      } catch (e) { log('sinal:', e.message); telemetria('sinal_erro', { par: id, erro: e.message }) }
    }

    const transporte = {
      nome: 'mesh',
      pares,

      // New id: others see a different person and old peers never get signals.
      // On resumption peers remain; only negotiation is checked.
      entrar(presentes, { retomada } = {}) {
        if (!retomada) for (const id of [...pares.keys()]) removePeer(id)
        for (const { id, nome } of presentes) {
          const p = pares.get(id)
          if (p && !dead(p.pc)) resync(id)
          else recriar(id, nome)
        }
      },

      pessoaEntrou(id, nome) { recriar(id, nome) },

      // The other side reconnected with the same id. Messages sent to its old
      // socket may have been lost.
      pessoaVoltou(id, nome) {
        const p = pares.get(id)
        if (p && !dead(p.pc)) { resync(id); return false }
        recriar(id, nome)
        return true
      },

      // A signaling outage (volta=true) does not drop live media: the person
      // should resume the id in seconds. limparAusentes removes it if media dies.
      pessoaSaiu(id, { volta } = {}) {
        if (volta && pares.get(id)?.pc.connectionState === 'connected') return false
        removePeer(id)
        return true
      },

      // An unlisted peer whose connection died is a ghost: the person reloaded
      // or left while signaling was down and the notice was lost. Keep an
      // unlisted peer with live media: it may be reconnecting.
      limparAusentes(presentes) {
        for (const [id, p] of pares)
          if (!presentes.has(id) && (dead(p.pc) || p.pc.connectionState === 'disconnected')) {
            log(`${app.nome(id)} não está na sala e a conexão está ${p.pc.connectionState} — removendo`)
            removePeer(id)
          }
      },

      sair() { for (const id of [...pares.keys()]) removePeer(id) },

      receberSinal,

      // Mesh: each connection carries its own copy of each source.
      publicar(fonte) {
        for (const [, p] of pares) p.pc.addTrack(fonte.track, fonte.stream)
      },

      // replaceTrack does not renegotiate, so the receiver does not see a
      // swap, and the dead transceiver left by removeTrack/addTrack disappears.
      async substituir(fonte, track) {
        const previous = fonte.track
        const changed = []
        try {
          for (const [id, p] of pares)
            for (const sd of p.pc.getSenders()) {
              if (sd.track !== previous) continue
              await sd.replaceTrack(track)
              changed.push({ id, p, sd })
            }
        } catch (e) {
          // The caller stops the rejected capture. Restore every sender first.
          for (const { id, p, sd } of changed) {
            if (pares.get(id) !== p || sd.track !== track) continue
            try { await sd.replaceTrack(previous) }
            catch {
              // A broken sender can rejoin from the still-current registry.
              if (pares.get(id) === p) recriar(id, app.nome(id))
            }
          }
          throw e
        }
      },

      parar(fonte) {
        for (const [, p] of pares)
          for (const sd of p.pc.getSenders())
            if (sd.track && sd.track === fonte.track) p.pc.removeTrack(sd)
      },

      // In mesh all owner publications already arrive; subscribe just confirms the path.
      assinar: dono => pares.has(dono),

      // In mesh, send a copy to EACH peer; connections do not coordinate and
      // each probes bandwidth alone, so the first to rise takes it. A PER-PEER
      // ceiling makes total upload grow as people join. Declare and divide the
      // total to keep one connection from starving another. Every screen goes
      // to every peer even if they view only one, so screens share the ceiling.
      planejarEnvio({ kbpsTela, orcamentoKbps = 0, telas = 0 }) {
        const copias = Math.max(1, pares.size)
        const kbpsPorCopia = orcamentoKbps ? Math.min(kbpsTela, Math.floor(orcamentoKbps / copias)) : kbpsTela
        return { copias, kbpsPorCopia, kbpsPorTela: Math.floor(kbpsPorCopia / Math.max(1, telas)) }
      },

      async aplicarEnvio(limits) {
        lastLimits = limits
        for (const [, p] of pares) await applyToPeer(p.pc, limits)
      },

      stats: () => Promise.all([...pares].map(async ([id, p]) => ({ pessoa: id, relatorio: await p.pc.getStats() }))),

      relatarUso() { for (const [id, p] of pares) app.relayUsado(id, p) },

      // Without TURN in the new list (budget denied it), restarting ICE cannot
      // find a relay: the connection continues until allocation drops, then
      // failure handling takes over.
      async atualizarIce(servers) {
        const comTurn = disgalmTransporte.temTurn(servers)
        let reiniciados = 0
        for (const [id, p] of pares) {
          try { disgalmTransporte.trocarIce(p.pc, servers) } catch (e) { log(`setConfiguration: ${e.message}`); continue }
          if (comTurn && !dead(p.pc) && await disgalmTransporte.usaRelay(p.pc)) {
            log(`credencial TURN renovada: refazendo o ICE com ${app.nome(id)}`)
            p.pc.restartIce()
            reiniciados++
          }
        }
        return reiniciados
      },
    }
    return disgalmTransporte.validar(transporte)
  }

  criarTransporteMesh.opusEstereo = opusEstereo
  globalThis.criarTransporteMesh = criarTransporteMesh
})()
