import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

const script = new URL('../desktop/captura.js', import.meta.url)
const require = createRequire(script)

function capture(platform, native) {
  let message, now = 0
  const events = [], timers = new Map()
  const parentPort = { on(_, fn) { message = fn }, postMessage(e) { events.push(e) } }
  runInNewContext(readFileSync(script, 'utf8'), {
    process: { platform, parentPort },
    require: path => path.endsWith('.node') ? native : require(path),
    performance: { now: () => now },
    setInterval(fn, ms) { timers.set(ms, fn); return ms },
    clearInterval(ms) { timers.delete(ms) },
  })
  message({ data: { abrir: 1, pidApp: 100, excluir: [] }, ports: [{ start() {}, close() {} }] })
  return {
    events, timers,
    tick() { now += 1000; timers.get(1000)() },
    advance(ms) { now += ms },
    close() { message({ data: { fechar: 1 } }) },
  }
}

test('macOS retries the same exclusion after failure and stops after success', () => {
  let objeto = 1
  const attempts = []
  const c = capture('darwin', {
    listarProcessos: () => [],
    processosDeAudio: () => [{ pid: 100, objeto }],
    CapturaMac: class {
      constructor(ids) { assert.deepEqual(ids, [1]) }
      excluir(ids) { attempts.push(ids); return attempts.length === 2 }
      parar() {}
    },
  })
  objeto = 2
  c.tick()
  c.tick()
  c.tick()
  assert.deepEqual(attempts, [[2], [2]])
  assert.equal(c.events.filter(e => e.tipo === 'erro').length, 1)
  c.close()
  assert.equal(c.timers.size, 0)
})

test('Windows keeps an active session ahead of 16 inactive trees', () => {
  const opened = []
  const procs = Array.from({ length: 17 }, (_, i) => ({ pid: i + 10, ppid: 1, nome: 'app' }))
  capture('win32', {
    listarProcessos: () => procs,
    sessoesDeAudio: () => procs.map(({ pid }) => ({ pid, ativa: pid === 26 })),
    Captura: class { constructor(pid) { opened.push(pid) } },
  })
  assert.deepEqual(opened, [26, ...procs.slice(0, 15).map(p => p.pid)])
})

test('Windows captures a program whose old parent PID went to Disgalm', () => {
  const opened = []
  const births = { 100: 2000, 300: 1000 }
  capture('win32', {
    listarProcessos: () => [{ pid: 100, ppid: 1, nome: 'Disgalm.exe' }, { pid: 300, ppid: 100, nome: 'chrome.exe' }],
    sessoesDeAudio: () => [{ pid: 300, ativa: true }],
    criadoEm: pid => births[pid],
    Captura: class { constructor(pid) { opened.push(pid) } },
  })
  assert.deepEqual(opened, [300])
})

for (const platform of ['win32', 'darwin']) {
  test(platform + ' warns only above 20 ms and throttles slow rescans', () => {
    let delay = 0
    const c = capture(platform, {
      listarProcessos() { if (delay) c.advance(delay); return [] },
      sessoesDeAudio: () => [], processosDeAudio: () => [], CapturaMac: class {},
    })
    const warnings = () => c.events.filter(e => e.tipo === 'aviso')
    delay = 20
    c.tick()
    assert.equal(warnings().length, 0)
    delay = 21
    c.tick()
    c.tick()
    assert.equal(warnings().length, 1)
    assert.match(warnings()[0].valor, /21\.0 ms/)
    c.advance(60000)
    c.tick()
    assert.equal(warnings().length, 2)
  })
}
