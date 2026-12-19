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

test('observarQuadrosTela reuses its OffscreenCanvas and detects byte changes across Uint8ClampedArray frames', async () => {
  let canvasCreates = 0
  let current
  const makeFrame = (len, diffIndex = -1) => {
    const a = new Uint8ClampedArray(len)
    for (let i = 0; i < len; i++) a[i] = (i * 13) & 255
    if (diffIndex >= 0) a[diffIndex] ^= 1
    return a
  }
  const makeReader = frames => ({
    async read() {
      if (!frames.length) return { done: true }
      return { value: { buf: frames.shift(), close() {} } }
    },
    async cancel() {}, releaseLock() {},
  })
  let nextFrames = []
  const ctx = {
    clearTimeout, setTimeout, performance,
    MediaStreamTrackProcessor: class { readable = { getReader: () => makeReader(nextFrames) } },
    OffscreenCanvas: class {
      constructor(w, h) { this.width = w; this.height = h; canvasCreates++ }
      getContext() { return { drawImage(q) { current = q.buf }, getImageData: () => ({ data: current }) } }
    },
  }
  runInNewContext(readPublic('quadros-tela.js'), ctx)

  // Cycle 1: 96x54 RGBA frames with identical pair, first-byte diff, and last-byte diff.
  const base = makeFrame(96 * 54 * 4)
  nextFrames = [base, makeFrame(96 * 54 * 4), makeFrame(96 * 54 * 4, 0), makeFrame(96 * 54 * 4, 96 * 54 * 4 - 1)]
  const r1 = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(r1.quadrosObservados, 4)
  assert.equal(r1.mudancas, 2)

  // Cycle 2: non-multiple-of-4 tail diff, verifying canvas is reused without reallocation.
  nextFrames = [makeFrame(10), makeFrame(10), makeFrame(10, 9)]
  const r2 = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(r2.quadrosObservados, 3)
  assert.equal(r2.mudancas, 1)
  assert.equal(canvasCreates, 1)

  // Cycle 3: lost 2D context forces canvas recreation; null context reports 'falhou'.
  let lost = true, returnNullCtx = false
  ctx.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h; canvasCreates++ }
    getContext() {
      if (returnNullCtx) return null
      return { isContextLost: () => lost, drawImage(q) { current = q.buf }, getImageData: () => ({ data: current }) }
    }
  }
  // Mark the previously cached context lost via a fresh run with isContextLost=true.
  const ctx2 = {
    clearTimeout, setTimeout, performance,
    MediaStreamTrackProcessor: class { readable = { getReader: () => makeReader(nextFrames) } },
    OffscreenCanvas: ctx.OffscreenCanvas,
  }
  runInNewContext(readPublic('quadros-tela.js'), ctx2)
  canvasCreates = 0
  nextFrames = [makeFrame(8)]
  await ctx2.observarQuadrosTela({}, 1500)
  assert.equal(canvasCreates, 1)
  nextFrames = [makeFrame(8)]
  await ctx2.observarQuadrosTela({}, 1500)
  assert.equal(canvasCreates, 2) // recreated because isContextLost() was true
  lost = false
  nextFrames = [makeFrame(8)]
  await ctx2.observarQuadrosTela({}, 1500)
  assert.equal(canvasCreates, 2) // reused once healthy

  returnNullCtx = true
  const ctx3 = {
    clearTimeout, setTimeout, performance,
    MediaStreamTrackProcessor: class { readable = { getReader: () => makeReader([makeFrame(8)]) } },
    OffscreenCanvas: ctx.OffscreenCanvas,
  }
  runInNewContext(readPublic('quadros-tela.js'), ctx3)
  const failed = await ctx3.observarQuadrosTela({}, 1500)
  assert.equal(failed.observacao, 'falhou')
})
