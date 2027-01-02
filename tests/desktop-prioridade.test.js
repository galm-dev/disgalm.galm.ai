import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { createRequire } from 'node:module'

const { ALVO, INTERVALO_MS, elevarPrioridade, manterPrioridade } =
  createRequire(import.meta.url)('../desktop/prioridade.js')

const {
  PRIORITY_LOW,
  PRIORITY_BELOW_NORMAL,
  PRIORITY_NORMAL,
  PRIORITY_ABOVE_NORMAL,
  PRIORITY_HIGH,
  PRIORITY_HIGHEST,
} = os.constants.priority

function erroSistema(errno, message) {
  return Object.assign(new Error(message), { code: 'ERR_SYSTEM_ERROR', info: { code: errno } })
}

test('elevates Normal, BelowNormal and Idle processes to AboveNormal without downgrading higher ones', () => {
  const atuais = new Map([
    [101, PRIORITY_NORMAL],
    [102, PRIORITY_BELOW_NORMAL],
    [103, PRIORITY_LOW],
    [104, PRIORITY_ABOVE_NORMAL],
    [105, PRIORITY_HIGH],
    [106, PRIORITY_HIGHEST],
  ])
  const chamadas = []
  elevarPrioridade([101, 102, 103, 104, 105, 106, 101, 0, -1, null], {
    getPriority: pid => atuais.get(pid),
    setPriority: (pid, prio) => { chamadas.push([pid, prio]); atuais.set(pid, prio) },
  })
  assert.deepEqual(chamadas, [
    [101, ALVO],
    [102, ALVO],
    [103, ALVO],
  ])
  assert.equal(atuais.get(104), PRIORITY_ABOVE_NORMAL)
  assert.equal(atuais.get(105), PRIORITY_HIGH)
  assert.equal(atuais.get(106), PRIORITY_HIGHEST)
})

test('a failing PID does not stop elevating the remaining PIDs', () => {
  const falhas = []
  const elevados = []
  elevarPrioridade([201, 202, 203], {
    getPriority: pid => {
      if (pid === 201) throw erroSistema('ESRCH', 'no such process')
      return PRIORITY_NORMAL
    },
    setPriority: (pid, prio) => {
      if (pid === 202) throw erroSistema('EACCES', 'permission denied')
      elevados.push([pid, prio])
    },
    aoFalhar: (pid, e) => falhas.push([pid, e.info.code]),
  })
  assert.deepEqual(falhas, [[201, 'ESRCH'], [202, 'EACCES']])
  assert.deepEqual(elevados, [[203, ALVO]])
})

test('manterPrioridade is a no-op outside Windows', () => {
  let chamadas = 0
  let agendado = false
  for (const platform of ['linux', 'darwin']) {
    const relogio = manterPrioridade({ getAppMetrics: () => [{ pid: 10 }] }, {
      platform,
      pidPrincipal: 10,
      getPriority: () => { chamadas++; return PRIORITY_NORMAL },
      setPriority: () => { chamadas++ },
      agendar: () => { agendado = true; return {} },
    })
    assert.equal(relogio, null)
  }
  assert.equal(chamadas, 0)
  assert.equal(agendado, false)
})

test('manterPrioridade elevates immediately on Windows, catches new or downgraded children, and deduplicates errors by errno', () => {
  const prioridades = new Map([
    [10, PRIORITY_NORMAL],        // main
    [20, PRIORITY_ABOVE_NORMAL],  // GPU
    [30, PRIORITY_NORMAL],        // NetworkService
  ])
  let metrics = [{ pid: 10 }, { pid: 20 }, { pid: 30 }]
  let erroPid88 = erroSistema('EACCES', 'access denied')
  const elevados = []
  const logs = []
  let tick = null
  let intervaloUsado = null
  let unrefChamado = false

  const relogio = { unref: () => { unrefChamado = true } }
  const retornado = manterPrioridade({ getAppMetrics: () => metrics }, {
    platform: 'win32',
    pidPrincipal: 10,
    getPriority: pid => {
      if (pid === 99) throw erroSistema('ESRCH', 'no such process')
      if (pid === 88) throw erroPid88
      return prioridades.get(pid)
    },
    setPriority: (pid, prio) => {
      elevados.push([pid, prio])
      prioridades.set(pid, prio)
    },
    agendar: (fn, ms) => {
      tick = fn
      intervaloUsado = ms
      return relogio
    },
    log: (...args) => logs.push(args.join(' ')),
  })

  // Immediate sweep elevates main and NetworkService, skips GPU already at AboveNormal.
  assert.equal(retornado, relogio)
  assert.equal(intervaloUsado, INTERVALO_MS)
  assert.equal(unrefChamado, true)
  assert.deepEqual(elevados, [[10, ALVO], [30, ALVO]])

  // Second sweep with no changes is a no-op (idempotent).
  elevados.length = 0
  tick()
  assert.deepEqual(elevados, [])

  // New lazy utility (VideoCaptureService/captura), downgraded child, exited PID (ESRCH), and denied PID (EACCES).
  prioridades.set(30, PRIORITY_NORMAL)
  prioridades.set(40, PRIORITY_NORMAL)
  metrics = [{ pid: 10 }, { pid: 20 }, { pid: 30 }, { pid: 40 }, { pid: 99 }, { pid: 88 }]
  tick()
  assert.deepEqual(elevados, [[30, ALVO], [40, ALVO]])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /process priority: 88/)

  // Repeated sweep with same errno does not spam; a different errno on the same PID is logged.
  tick()
  assert.equal(logs.length, 1)
  erroPid88 = erroSistema('EPERM', 'operation not permitted')
  tick()
  assert.equal(logs.length, 2)
  assert.match(logs[1], /operation not permitted/)
})

test('manterPrioridade ignores a real Node ESRCH system error for an exited PID', () => {
  const logs = []
  const relogio = manterPrioridade({ getAppMetrics: () => [{ pid: 2147483647 }] }, {
    platform: 'win32',
    pidPrincipal: 2147483647,
    agendar: () => ({ unref() {} }),
    log: (...args) => logs.push(args.join(' ')),
  })
  assert.ok(relogio)
  assert.deepEqual(logs, [])
})

test('manterPrioridade still elevates the main PID if getAppMetrics throws before ready', () => {
  const elevados = []
  manterPrioridade({ getAppMetrics: () => { throw new Error('not ready') } }, {
    platform: 'win32',
    pidPrincipal: 55,
    getPriority: () => PRIORITY_NORMAL,
    setPriority: (pid, prio) => elevados.push([pid, prio]),
    agendar: () => ({}),
  })
  assert.deepEqual(elevados, [[55, ALVO]])
})
