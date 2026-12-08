// Crash-loop rollback. t3code does not have this (docs/estudo-t3code-
// distribuicao.md §6); this design is ours.
//
// Each launch of a version counts as an attempt, recorded before anything
// else. A version becomes "healthy" only after SAUDAVEL_MS with the window
// loaded and no renderer crash. If a new version exceeds LIMITE attempts
// without becoming healthy, main asks the updater for the last healthy version
// (atualizacao.js) and blocks the bad version from being reinstalled. Exiting
// through the menu before becoming healthy is not a failure unless the renderer
// has crashed.
//
// This cannot catch an Electron crash before this file runs; that would require
// a supervisor process outside the app.
const fs = require('node:fs')
const path = require('node:path')

const LIMITE = 3
const SAUDAVEL_MS = 60_000

// Pure for testing: saved state + current version → new state and decision.
function registrarAbertura(gravado, versao) {
  let s = gravado && typeof gravado === 'object' ? { ...gravado } : {}
  if (s.versao !== versao) {
    s = {
      versao,
      tentativas: 0,
      saudavel: false,
      ultimaSaudavel: s.saudavel ? s.versao : s.ultimaSaudavel ?? null,
      bloqueadas: Array.isArray(s.bloqueadas) ? s.bloqueadas.filter(v => v !== versao).slice(-10) : [],
    }
  }
  s.tentativas = (s.tentativas || 0) + 1
  const crashLoop = !s.saudavel && s.tentativas > LIMITE && !!s.ultimaSaudavel && s.ultimaSaudavel !== versao
  return { estado: s, crashLoop }
}

function criarSaude(app) {
  const arquivo = path.join(app.getPath('userData'), 'saude.json')
  const ler = () => { try { return JSON.parse(fs.readFileSync(arquivo, 'utf8')) } catch { return null } }
  const gravar = s => { try { fs.mkdirSync(path.dirname(arquivo), { recursive: true }); fs.writeFileSync(arquivo, JSON.stringify(s)) } catch {} }

  const { estado, crashLoop } = registrarAbertura(ler(), app.getVersion())
  gravar(estado)
  let rendererCaiu = false
  let relogio = null

  return {
    estado,
    crashLoop,
    // Start counting when the window finishes loading.
    janelaCarregada() {
      if (estado.saudavel || relogio) return
      relogio = setTimeout(() => {
        if (rendererCaiu) return
        Object.assign(estado, { saudavel: true, tentativas: 0, ultimaSaudavel: estado.versao })
        gravar(estado)
      }, SAUDAVEL_MS)
    },
    rendererCaiu() {
      rendererCaiu = true
      clearTimeout(relogio)
      relogio = null
    },
    // A user exit before becoming healthy is not a version failure.
    saidaLimpa() {
      if (estado.saudavel || rendererCaiu) return
      estado.tentativas = Math.max(0, estado.tentativas - 1)
      gravar(estado)
    },
    bloquear(versao) {
      if (!estado.bloqueadas.includes(versao)) estado.bloqueadas.push(versao)
      gravar(estado)
    },
    bloqueada: versao => estado.bloqueadas.includes(versao),
  }
}

module.exports = { criarSaude, registrarAbertura, LIMITE }
