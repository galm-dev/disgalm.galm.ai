import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { planejar, SAIDA } = createRequire(import.meta.url)('../desktop/pipewire.js')
const DISCORD = /^discord/i

// Minimal pw-dump: virtual output (FL/FR ports), three streams and an old link.
const no = (id, props) => ({ id, type: 'PipeWire:Interface:Node', info: { props } })
const porta = (id, node, dir, canal) => ({ id, type: 'PipeWire:Interface:Port',
  info: { props: { 'node.id': node, 'port.direction': dir, 'audio.channel': canal } } })
const cliente = (id, pid) => ({ id, type: 'PipeWire:Interface:Client', info: { props: { 'pipewire.sec.pid': pid } } })
const link = (id, saida, entrada) => ({ id, type: 'PipeWire:Interface:Link', info: { 'output-port-id': saida, 'input-port-id': entrada } })
const fluxo = props => ({ 'media.class': 'Stream/Output/Audio', ...props })

const dump = [
  no(10, { 'node.name': SAIDA, 'media.class': 'Audio/Sink' }), porta(11, 10, 'in', 'FL'), porta(12, 10, 'in', 'FR'),
  // Ordinary stereo browser: included.
  no(20, fluxo({ 'application.process.id': '500', 'application.process.binary': 'firefox' })),
  porta(21, 20, 'out', 'FL'), porta(22, 20, 'out', 'FR'),
  // Disgalm itself (PID in excluded tree): excluded.
  no(30, fluxo({ 'application.process.id': '900', 'application.process.binary': 'disgalm' })),
  porta(31, 30, 'out', 'FL'), porta(32, 30, 'out', 'FR'),
  // pw-play without node PID, Discord child through client: excluded.
  no(40, fluxo({ 'client.id': 41 })), cliente(41, 777), porta(42, 40, 'out', 'MONO'),
  // Ordinary mono, PID only on client: included on both channels.
  no(50, fluxo({ 'client.id': 51 })), cliente(51, 600), porta(52, 50, 'out', 'MONO'),
  // Discord by binary name: excluded.
  no(60, fluxo({ 'application.process.id': '800', 'application.process.binary': 'Discord' })), porta(61, 60, 'out', 'FL'),
  // Link left from when Disgalm was not excluded.
  link(70, 31, 11),
]

test('connects copies of non-Disgalm and non-Discord streams, mono on both channels', () => {
  const plano = planejar(dump, new Set([900, 777]), DISCORD)
  assert.deepEqual(plano.querido.sort(), [[21, 11], [22, 12], [52, 11], [52, 12]].sort())
})

test('lists current virtual output links so stale links can be removed', () => {
  assert.deepEqual(planejar(dump, new Set([900, 777]), DISCORD).atuais, [[31, 11]])
})

test('without the virtual output there is no plan', () => {
  assert.equal(planejar(dump.filter(o => o.id !== 10), new Set(), DISCORD), null)
})
