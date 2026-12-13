import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readPublic } from './cliente.js'

async function observe(images) {
  let pixel, closedOnes = 0
  const reader = {
    async read() {
      if (!images.length) return { done: true }
      return { value: { pixel: images.shift(), close() { closedOnes++ } } }
    },
    async cancel() {}, releaseLock() {},
  }
  const ctx = {
    clearTimeout, setTimeout, performance,
    MediaStreamTrackProcessor: class { readable = { getReader: () => reader } },
    OffscreenCanvas: class {
      getContext() { return { drawImage(q) { pixel = q.pixel }, getImageData: () => ({ data: [pixel] }) } }
    },
  }
  runInNewContext(readPublic('quadros-tela.js'), ctx)
  const sample = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(closedOnes, sample.quadrosObservados)
  return sample
}

test('counts transitions between consecutive images and releases each frame', async () => {
  for (const [sequence, esperado] of [
    [[0, 1, 2, 3, 0, 1], 5], [[0, 0, 0, 1, 1, 1], 1], [[0, 0, 0], 0], [[0], 0], [[], 0],
  ]) {
    const n = sequence.length
    const r = await observe(sequence)
    assert.equal(r.mudancas, esperado)
    assert.equal(r.quadrosObservados, n)
    assert.equal(r.comparacoes, Math.max(0, n - 1))
  }
})

test('unavailable capture is distinct from a static image', async () => {
  const ctx = {}
  runInNewContext(readPublic('quadros-tela.js'), ctx)
  const r = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(r.observacao, 'indisponivel')
  assert.equal(r.mudancas, undefined)
})

test('send stats measure per-packet queue and only concurrent load on the same transport', async () => {
  const ctx = { setTimeout: f => f(), document: { visibilityState: 'visible' },
    resumoTransporte: () => null, resumoEnvio: () => ({}) }
  runInNewContext(readPublic('quadros-tela.js'), ctx)
  const tela = { tipo: 'tela-video', track: { id: 'track', getSettings: () => ({}) },
    stream: { id: 'stream' } }
  const fontes = { lista: () => [tela], porId: () => tela }
  function snapshot(i) {
    const saida = (id, kind, bps, transportId = 't') => ({ id, kind, transportId,
      type: 'outbound-rtp', timestamp: 1000 + i * 1500, bytesSent: i * 1.5 * bps / 8 })
    const linhas = [
      { ...saida('tela', 'video', 30000), mediaSourceId: 'origem',
        packetsSent: 20 + 4 * i, totalPacketSendDelay: 10 + 0.08 * i },
      { id: 'origem', trackIdentifier: 'track' },
      saida('mic', 'audio', 64000), saida('som', 'audio', 96000),
      saida('outraTela', 'video', 200000), saida('outroTransporte', 'video', 900000, 't2'),
    ]
    return new Map(linhas.map(r => [r.id, r]))
  }
  async function send(antes, depois) {
    const reports = [antes, depois]
    let envio
    await ctx.medirQuadrosTela(fontes, new Map(), {
      stats: async () => [{ pessoa: 'par', relatorio: reports.shift() }],
    }, () => true, (evento, fields) => { if (evento === 'envio_tela') envio = fields })
    return envio
  }
  const antes = snapshot(0), depois = snapshot(1)
  const envio = await send(antes, depois)
  assert.deepEqual({ ...envio.cargaConcorrente }, { audioKbps: 160, outroVideoKbps: 200 })
  assert.equal(envio.filaEnvioMsPorPacote, 20)
  depois.delete('mic')
  depois.get('tela').packetsSent = antes.get('tela').packetsSent
  const incomplete = await send(antes, depois)
  assert.equal(incomplete.cargaConcorrente, undefined)
  assert.equal(incomplete.filaEnvioMsPorPacote, undefined)
})

test('intervaloMinMs limits GPU readbacks while closing every frame', async () => {
  const images = [1, 2, 3, 4, 5, 6]
  let pixel, closedOnes = 0, readings = 0, relogio = 0
  const times = [0, 20, 40, 110, 130, 220]
  const reader = {
    async read() {
      if (!images.length) return { done: true }
      relogio = times.shift()
      return { value: { pixel: images.shift(), close() { closedOnes++ } } }
    },
    async cancel() {}, releaseLock() {},
  }
  const ctx = {
    clearTimeout, setTimeout, performance: { now: () => relogio },
    MediaStreamTrackProcessor: class { readable = { getReader: () => reader } },
    OffscreenCanvas: class {
      getContext() { return { drawImage(q) { pixel = q.pixel }, getImageData: () => { readings++; return { data: [pixel] } } } }
    },
  }
  runInNewContext(readPublic('quadros-tela.js'), ctx)
  const r = await ctx.observarQuadrosTela({}, 1500, 100)
  assert.equal(closedOnes, 6)
  assert.equal(readings, 3)
  assert.equal(r.quadrosObservados, 3)
  assert.equal(r.mudancas, 2)
})

test('SFU screen samples use local mids without track identifiers and reject a rebuilt connection', async () => {
  const ctx = { setTimeout: f => f(), document: { visibilityState: 'visible' },
    resumoTransporte: () => null, resumoEnvio: () => ({}), receiveSummary: () => ({}) }
  runInNewContext(readPublic('quadros-tela.js'), ctx)
  const tela = { id: 'tela-1/video', geracao: 1, tipo: 'tela-video',
    track: { id: 'local', getSettings: () => ({}) }, stream: { id: 'screen' } }
  const fontes = { lista: () => [tela], porId: () => tela }
  const pessoas = new Map([['peer', { telas: new Map([['remote', { getVideoTracks: () => [{ id: 'rx' }] }]]) }]])
  const midias = new Map([
    ['0', { tipo: tela.tipo, fonte: tela.id, geracao: 1, direcao: 'envio', track: 'local', dono: 'me' }],
    ['1', { tipo: tela.tipo, fonte: tela.id, geracao: 1, direcao: 'recebe', track: 'rx', dono: 'peer', stream: 'remote' }],
  ])
  for (const rebuild of [false, true]) {
    let n = 0
    const eventos = []
    const transporte = { nome: 'sfu', async stats() {
      const timestamp = ++n * 1500
      return [{ pessoa: 'sfu', conexao: rebuild ? n : 1, midias, relatorio: new Map([
        ['tx', { id: 'tx', mid: '0', kind: 'video', type: 'outbound-rtp', timestamp }],
        ['rx', { id: 'rx', mid: '1', kind: 'video', type: 'inbound-rtp', timestamp }],
      ]) }]
    } }
    await ctx.medirQuadrosTela(fontes, pessoas, transporte, () => true, (e, f) => {
      if (e !== 'captura_tela') eventos.push([e, f.par, f.dono, f.fonte])
    })
    assert.deepEqual(eventos, rebuild ? [] : [
      ['envio_tela', 'sfu', 'me', tela.id], ['recepcao_tela', 'sfu', 'peer', tela.id],
    ])
  }
})
