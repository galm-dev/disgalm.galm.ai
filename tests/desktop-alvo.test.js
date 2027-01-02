import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { raizesDe } = createRequire(import.meta.url)('../desktop/alvo.js')
const NAMES = ['Discord.exe', 'DiscordPTB.exe', 'DiscordCanary.exe']
const p = (pid, ppid, nome = 'Discord.exe') => ({ pid, ppid, nome })
const withoutDate = () => null

// Tree measured in the VM: Update.exe (already exited) → Discord.exe → 5 children.
const discord = [p(5016, 7092), p(10600, 5016), p(564, 5016), p(4372, 5016), p(7640, 5016), p(1452, 5016)]

test('the root is Discord.exe whose parent is not Discord, and counts the whole tree', () => {
  assert.deepEqual(raizesDe([...discord, p(1, 0, 'explorer.exe')], NAMES, withoutDate),
    [{ pid: 5016, nome: 'Discord.exe', descendentes: 5 }])
})

test('names are case-insensitive and include PTB/Canary', () => {
  const r = raizesDe([p(10, 1, 'discordptb.EXE'), p(11, 10, 'DiscordPTB.exe')], NAMES, withoutDate)
  assert.deepEqual(r.map(x => [x.pid, x.descendentes]), [[10, 1]])
})

test('with two roots, the one with more descendants comes first', () => {
  const r = raizesDe([p(900, 1), ...discord], NAMES, withoutDate)
  assert.deepEqual(r.map(x => x.pid), [5016, 900])
})

test('a parent with reused PID created after the child does not count as parent', () => {
  const births = { 20: 2000, 30: 1000, 31: 1500 }
  const procs = [p(20, 1), p(30, 20), p(31, 30)]
  assert.deepEqual(raizesDe(procs, NAMES, pid => births[pid] ?? null).map(x => [x.pid, x.descendentes]),
    [[30, 1], [20, 0]])
})

test('a ppid cycle from reused PIDs does not stall counting', () => {
  const births = { 40: 1000, 41: 500 }
  const procs = [p(40, 41), p(41, 40), p(42, 40)]
  // 41 was created before 40: it is the real parent, and 41 → 40 → 41 stops.
  assert.deepEqual(raizesDe(procs, NAMES, pid => births[pid] ?? null).map(x => [x.pid, x.descendentes]), [[41, 2]])
})

test('without Discord, the list is empty', () => {
  assert.deepEqual(raizesDe([p(1, 0, 'explorer.exe')], NAMES, withoutDate), [])
})

const { planejarInclusoes } = createRequire(import.meta.url)('../desktop/alvo.js')
const sessao = pid => ({ pid, ativa: true })
const tree = [
  p(1, 0, 'System'), p(100, 1, 'explorer.exe'),
  p(200, 100, 'Disgalm.exe'), p(201, 200, 'Disgalm.exe'),        // app and its audio service
  ...discord,                                                     // Discord 5016 and children
  p(300, 100, 'chrome.exe'), p(301, 300, 'chrome.exe'),           // browser and audio process
  p(400, 100, 'spotify.exe'),
]

test('includes playing processes except the Disgalm and Discord trees', () => {
  const sessoes = [sessao(201), sessao(1452), sessao(301), sessao(400), sessao(0)]
  assert.deepEqual(planejarInclusoes(tree, sessoes, { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [301, 400])
})

test('when parent and child play, capturing the parent suffices', () => {
  const sessoes = [sessao(300), sessao(301)]
  assert.deepEqual(planejarInclusoes(tree, sessoes, { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [300])
})

test('a session PID that has exited is excluded', () => {
  assert.deepEqual(planejarInclusoes(tree, [sessao(999)], { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [])
})

test('an active child prioritizes its inactive root once, after exclusions', () => {
  const sessions = [{ pid: 300 }, { pid: 250 }, sessao(301), sessao(301), sessao(201), { pid: 400 }]
  const procs = [...tree, p(250, 1, 'music.exe')]
  assert.deepEqual(planejarInclusoes(procs, sessions, { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [300, 250, 400])
})

test('a program whose old parent PID went to Discord or Disgalm is still captured', () => {
  const births = { 200: 5000, 5016: 5000, 300: 1000, 400: 1000, 401: 6000 }
  const procs = [...discord, p(200, 100, 'Disgalm.exe'),
    p(300, 5016, 'chrome.exe'), p(400, 200, 'spotify.exe'), p(401, 5016, 'child of Discord.exe')]
  assert.deepEqual(planejarInclusoes(procs, [sessao(300), sessao(400), sessao(401)],
    { pidApp: 200, nomes: NAMES, criadoEm: pid => births[pid] ?? null }), [300, 400])
})

test('a ppid cycle from reused PIDs keeps the real root', () => {
  const births = { 40: 1000, 41: 500 }
  const procs = [p(40, 41, 'game.exe'), p(41, 40, 'launcher.exe')]
  assert.deepEqual(planejarInclusoes(procs, [sessao(40), sessao(41)],
    { pidApp: 200, nomes: NAMES, criadoEm: pid => births[pid] ?? null }), [41])
})

test('a program that launched Discord loses its own sound but keeps its other children', () => {
  const procs = [p(100, 1, 'explorer.exe'), p(300, 100, 'chrome.exe'), p(301, 300, 'chrome.exe'),
    p(310, 300, 'Update.exe'), p(311, 310), p(312, 311), p(200, 100, 'Disgalm.exe'), p(400, 100, 'spotify.exe')]
  const sessoes = [sessao(100), sessao(300), sessao(301), sessao(310), sessao(312), sessao(400)]
  assert.deepEqual(planejarInclusoes(procs, sessoes, { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [301, 400])
})

test('a program that launched Disgalm is not captured', () => {
  const procs = [p(300, 100, 'chrome.exe'), p(200, 300, 'Disgalm.exe'), p(201, 200, 'Disgalm.exe'), p(400, 100, 'spotify.exe')]
  assert.deepEqual(planejarInclusoes(procs, [sessao(300), sessao(201), sessao(400)],
    { pidApp: 200, nomes: NAMES, criadoEm: withoutDate }), [400])
})

test('a program that reused the PID of the old Discord parent is still captured', () => {
  const births = { 300: 5000, 5016: 1000 }
  const procs = [p(300, 100, 'chrome.exe'), p(5016, 300)]
  assert.deepEqual(planejarInclusoes(procs, [sessao(300)],
    { pidApp: 200, nomes: NAMES, criadoEm: pid => births[pid] ?? null }), [300])
})
