// Registry of sources published by this tab. Capture (getUserMedia,
// getDisplayMedia, ruido.js, desktop native audio) supplies tracks; each becomes
// a logical source with id, type, owner and generation, and the transport
// publishes the source, not the track. Recapturing a screen or changing the
// microphone replaces the track and increments the generation without changing
// the id. A screen's video and audio share its id so receivers can group them.
//
// The id does not include the owner: the microphone opens before welcome, and
// reconnecting with a new id does not change the source. The owner is a field
// updated by definirDono.
(() => {
  const TIPOS = ['mic', 'camera', 'tela-video', 'tela-audio']
  // Order in which a new connection receives tracks, unchanged from before the registry.
  const ORDER = { mic: 0, 'tela-video': 1, 'tela-audio': 1, camera: 2 }

  function criarRegistro() {
    const fontes = new Map()
    let dono = null, seq = 0

    const registry = {
      get dono() { return dono },
      definirDono(id) {
        dono = id ?? null
        for (const f of fontes.values()) f.dono = dono
      },

      // Logical screen id shared by its video and audio sources.
      novaTela: () => `tela-${++seq}`,

      abrir(tipo, track, stream, { tela } = {}) {
        if (!TIPOS.includes(tipo)) throw new TypeError(`tipo de fonte desconhecido: ${tipo}`)
        if (!track) throw new TypeError(`fonte ${tipo} sem track`)
        const fromScreen = tipo.startsWith('tela-')
        if (fromScreen && !tela) throw new TypeError(`${tipo} sem id de tela`)
        if (!fromScreen && tela) throw new TypeError(`${tipo} não pertence a uma tela`)
        const id = fromScreen ? `${tela}/${tipo === 'tela-video' ? 'video' : 'audio'}` : `${tipo}-${++seq}`
        if (fontes.has(id)) throw new Error(`fonte repetida: ${id}`)
        const f = { id, tipo, dono, geracao: 1, track, stream, ...(fromScreen && { tela }) }
        fontes.set(id, f)
        return f
      },

      // Same source, different track. Only the microphone gets a new stream when reopened.
      substituir(f, track, stream = f.stream) {
        if (fontes.get(f?.id) !== f) return null
        f.track = track
        f.stream = stream
        f.geracao++
        return f
      },

      fechar(f) { return !!f && fontes.get(f.id) === f && fontes.delete(f.id) },

      porId: id => fontes.get(id) ?? null,
      porTrack: track => [...fontes.values()].find(f => f.track === track) ?? null,
      doStream: stream => [...fontes.values()].filter(f => f.stream === stream),
      daTela: tela => ({ video: fontes.get(`${tela}/video`) ?? null, audio: fontes.get(`${tela}/audio`) ?? null }),
      // The other source of the same screen: audio for video and vice versa.
      associada(f) {
        if (!f?.tela) return null
        const { video, audio } = registry.daTela(f.tela)
        return f.tipo === 'tela-video' ? audio : video
      },

      // sort is stable: within each type, preserve opening order.
      lista: () => [...fontes.values()].sort((a, b) => ORDER[a.tipo] - ORDER[b.tipo]),

      // What is announced to others. No track or owner: the receiver already
      // knows who sent it, and the remote track id differs from the local one.
      catalogo: () => registry.lista().map(f => ({
        id: f.id, tipo: f.tipo, geracao: f.geracao, stream: f.stream?.id ?? null, ...(f.tela && { tela: f.tela }),
      })),
    }
    return registry
  }

  globalThis.disgalmFontes = { TIPOS, criarRegistro }
})()
