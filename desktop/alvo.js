// Which process to exclude from loopback. Pure, for testing without Windows:
// procs = [{ pid, ppid, nome }], criadoEm(pid) = creation time in ms or null.

// A parent created after its child is a different process using an old PID.
function reusedParentCheck(criadoEm) {
  const criado = new Map()
  const birthOf = pid => {
    if (!criado.has(pid)) criado.set(pid, criadoEm(pid))
    return criado.get(pid)
  }
  return p => {
    const parentBirth = birthOf(p.ppid), childBirth = birthOf(p.pid)
    return parentBirth != null && childBirth != null && parentBirth > childBirth
  }
}

// Loopback excludes ONE process tree. Discord runs several processes (main,
// GPU, renderer, utilities), all children of the main Discord.exe; the target
// is therefore the root Discord.exe whose parent is not Discord.exe. A reused
// PID does not count as a parent when the parent was created after the child.
function raizesDe(procs, nomes, criadoEm) {
  const lowerNames = new Set(nomes.map(n => n.toLowerCase()))
  const alvo = procs.filter(p => lowerNames.has(p.nome.toLowerCase()))
  const pids = new Map(alvo.map(p => [p.pid, p]))
  const reusedParent = reusedParentCheck(criadoEm)
  const roots = alvo.filter(p => !pids.has(p.ppid) || reusedParent(p))
  // With multiple roots (Discord restarting or an orphan), choose the one
  // with most descendants, which plays voice. Reused PIDs can create a ppid
  // cycle; count each process once.
  const count = (pid, vistos = new Set([pid])) => procs.reduce((n, p) => {
    if (p.ppid !== pid || vistos.has(p.pid) || reusedParent(p)) return n
    vistos.add(p.pid)
    return n + 1 + count(p.pid, vistos)
  }, 0)
  return roots.map(p => ({ pid: p.pid, nome: p.nome, descendentes: count(p.pid) }))
    .sort((a, b) => b.descendentes - a.descendentes)
}

// Windows excludes only ONE tree per capture. To omit both Disgalm and Discord,
// invert the selection: one INCLUDE capture per program with an audio session,
// excluding those programs. Return PIDs without repeating trees: capturing an
// included ancestor already captures its descendants. Windows keeps the ppid of
// a parent that exited, so a reused PID ends the chain as in raizesDe: without
// that, a program whose old parent's PID went to Discord would be left out.
// A program that launched Discord or Disgalm has them in its tree, so INCLUDE
// would leak them: drop that program's own sound. Its other children, such as
// a browser's audio service, still get their own capture.
function planejarInclusoes(procs, sessoes, { pidApp, nomes, criadoEm }) {
  const byPid = new Map(procs.map(p => [p.pid, p]))
  const lowerNames = new Set(nomes.map(n => n.toLowerCase()))
  const reusedParent = reusedParentCheck(criadoEm)
  const ancestors = pid => {
    const chain = []
    for (let current = pid, passos = 0; current && passos < 64; passos++) {
      chain.push(current)
      const p = byPid.get(current)
      if (!byPid.has(p?.ppid) || p.ppid === current || reusedParent(p)) break
      current = p.ppid
    }
    return chain
  }
  const isProtected = pid => pid === pidApp || lowerNames.has(byPid.get(pid)?.nome.toLowerCase())
  const launchers = new Set(procs.filter(p => isProtected(p.pid)).flatMap(p => ancestors(p.pid)))
  const excluded = pid => launchers.has(pid) || ancestors(pid).some(isProtected)
  const candidatos = [...new Set(sessoes.map(s => s.pid))].filter(pid => pid > 4 && byPid.has(pid) && !excluded(pid))
  const conjunto = new Set(candidatos)
  // INCLUDE captures a tree, so an active child also prioritizes its root.
  const ativas = new Set()
  for (const { pid, ativa } of sessoes) {
    if (ativa && conjunto.has(pid)) for (const a of ancestors(pid)) ativas.add(a)
  }
  return candidatos.filter(pid => !ancestors(pid).slice(1).some(a => conjunto.has(a)))
    .sort((a, b) => Number(ativas.has(b)) - Number(ativas.has(a)) || a - b)
}

// macOS: the tap excludes a list of Core Audio process objects. Exclude audio
// processes belonging to the app (or descendants such as Chromium's audio
// service) or descending from a process whose name matches `padrao` (Discord,
// Discord Helper, DiscordPTB…).
function objetosParaExcluir(procs, audio, { pidApp, padrao = /^discord/i }) {
  const byPid = new Map(procs.map(p => [p.pid, p]))
  const fora = pid => {
    for (let current = pid, passos = 0; current && passos < 64; passos++) {
      const p = byPid.get(current)
      if (current === pidApp || (p && padrao.test(p.nome))) return true
      if (!p || p.ppid === current) return false
      current = p.ppid
    }
    return false
  }
  return [...new Set(audio.filter(a => fora(a.pid)).map(a => a.objeto))].sort((a, b) => a - b)
}

module.exports = { raizesDe, planejarInclusoes, objetosParaExcluir }
