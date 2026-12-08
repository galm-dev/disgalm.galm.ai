import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { registrarAbertura, LIMITE } = createRequire(import.meta.url)('../desktop/saude.js')

// Open the version n times from a given state without ever becoming healthy.
const abrir = (estado, versao, n = 1) => {
  let r = { estado }
  for (let i = 0; i < n; i++) r = registrarAbertura(r.estado, versao)
  return r
}

test('first installation: without a previous healthy version, never request rollback', () => {
  const r = abrir(null, '0.5.0', LIMITE + 5)
  assert.equal(r.crashLoop, false)
  assert.equal(r.estado.ultimaSaudavel, null)
})

test('a new version that never becomes healthy requests rollback after the limit', () => {
  const saudavel = { versao: '0.5.0', saudavel: true, tentativas: 0, ultimaSaudavel: '0.5.0', bloqueadas: [] }
  assert.equal(abrir(saudavel, '0.6.0', LIMITE).crashLoop, false)
  const r = abrir(saudavel, '0.6.0', LIMITE + 1)
  assert.equal(r.crashLoop, true)
  assert.equal(r.estado.ultimaSaudavel, '0.5.0')
})

test('changing version resets attempts and keeps the last healthy version', () => {
  const ruim = abrir({ versao: '0.5.0', saudavel: true, ultimaSaudavel: '0.5.0', bloqueadas: [] }, '0.6.0', 2).estado
  const r = registrarAbertura({ ...ruim, saudavel: false }, '0.6.1')
  assert.equal(r.estado.tentativas, 1)
  assert.equal(r.estado.ultimaSaudavel, '0.5.0')
})

test('reopening a healthy version does not request rollback', () => {
  const r = abrir({ versao: '0.5.0', saudavel: true, tentativas: 0, ultimaSaudavel: '0.5.0', bloqueadas: [] }, '0.5.0', 10)
  assert.equal(r.crashLoop, false)
})

test('returning to a blocked version unblocks it; the list holds at most 10', () => {
  const bloqueadas = Array.from({ length: 12 }, (_, i) => `0.${i}.0`)
  const r = registrarAbertura({ versao: '0.9.0', saudavel: true, ultimaSaudavel: '0.9.0', bloqueadas }, '0.3.0')
  assert.ok(!r.estado.bloqueadas.includes('0.3.0'))
  assert.ok(r.estado.bloqueadas.length <= 10)
})
