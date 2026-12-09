// Which process to exclude from loopback. Pure, for testing without Windows:
// procs = [{ pid, ppid, nome }], criadoEm(pid) = creation time in ms or null.
// Loopback excludes ONE process tree. Discord runs several processes (main,
// GPU, renderer, utilities), all children of the main Discord.exe; the target
// is therefore the root Discord.exe whose parent is not Discord.exe. A reused
// PID does not count as a parent when the parent was created after the child.
function raizesDe(procs, nomes, criadoEm) {
  const nomesMin = new Set(nomes.map(n => n.toLowerCase()))
  const alvo = procs.filter(p => nomesMin.has(p.nome.toLowerCase()))
  const pids = new Map(alvo.map(p => [p.pid, p]))
  const criado = new Map()
  const nasceu = pid => {
    if (!criado.has(pid)) criado.set(pid, criadoEm(pid))
    return criado.get(pid)
  }
  // A parent created after its child is a different process using an old PID.
  const paiReusado = p => {
    const pai = nasceu(p.ppid), filho = nasceu(p.pid)
    return pai != null && filho != null && pai > filho
  }
  const raizes = alvo.filter(p => !pids.has(p.ppid) || paiReusado(p))
  // With multiple roots (Discord restarting or an orphan), choose the one
  // with most descendants, which plays voice. Reused PIDs can create a ppid
  // cycle; count each process once.
  const contar = (pid, vistos = new Set([pid])) => procs.reduce((n, p) => {
    if (p.ppid !== pid || vistos.has(p.pid) || paiReusado(p)) return n
    vistos.add(p.pid)
    return n + 1 + contar(p.pid, vistos)
  }, 0)
  return raizes.map(p => ({ pid: p.pid, nome: p.nome, descendentes: contar(p.pid) }))
    .sort((a, b) => b.descendentes - a.descendentes)
}

// Windows excludes only ONE tree per capture. To omit both Disgalm and Discord,
// invert the selection: one INCLUDE capture per program with an audio session,
// excluding those programs. Return PIDs without repeating trees: capturing an
// included ancestor already captures its descendants.
function planejarInclusoes(procs, sessoes, { pidApp, nomes }) {
  const porPid = new Map(procs.map(p => [p.pid, p]))
  const nomesMin = new Set(nomes.map(n => n.toLowerCase()))
  const ancestrais = pid => {
    const cadeia = []
    for (let atual = pid, passos = 0; atual && passos < 64; passos++) {
      cadeia.push(atual)
      const p = porPid.get(atual)
      if (!p || p.ppid === atual) break
      atual = p.ppid
    }
    return cadeia
  }
  const excluido = pid => ancestrais(pid).some(a => a === pidApp || nomesMin.has(porPid.get(a)?.nome.toLowerCase()))
  const candidatos = [...new Set(sessoes.map(s => s.pid))].filter(pid => pid > 4 && porPid.has(pid) && !excluido(pid))
  const conjunto = new Set(candidatos)
  return candidatos.filter(pid => !ancestrais(pid).slice(1).some(a => conjunto.has(a))).sort((a, b) => a - b)
}

// macOS: the tap excludes a list of Core Audio process objects. Exclude audio
// processes belonging to the app (or descendants such as Chromium's audio
// service) or descending from a process whose name matches `padrao` (Discord,
// Discord Helper, DiscordPTB…).
function objetosParaExcluir(procs, audio, { pidApp, padrao = /^discord/i }) {
  const porPid = new Map(procs.map(p => [p.pid, p]))
  const fora = pid => {
    for (let atual = pid, passos = 0; atual && passos < 64; passos++) {
      const p = porPid.get(atual)
      if (atual === pidApp || (p && padrao.test(p.nome))) return true
      if (!p || p.ppid === atual) return false
      atual = p.ppid
    }
    return false
  }
  return [...new Set(audio.filter(a => fora(a.pid)).map(a => a.objeto))].sort((a, b) => a - b)
}

module.exports = { raizesDe, planejarInclusoes, objetosParaExcluir }
