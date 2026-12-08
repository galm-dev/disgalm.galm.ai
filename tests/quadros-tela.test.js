import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { lerPublico } from './cliente.js'

async function observar(imagens) {
  let pixel, fechados = 0
  const leitor = {
    async read() {
      if (!imagens.length) return { done: true }
      return { value: { pixel: imagens.shift(), close() { fechados++ } } }
    },
    async cancel() {}, releaseLock() {},
  }
  const ctx = {
    clearTimeout, setTimeout, performance,
    MediaStreamTrackProcessor: class { readable = { getReader: () => leitor } },
    OffscreenCanvas: class {
      getContext() { return { drawImage(q) { pixel = q.pixel }, getImageData: () => ({ data: [pixel] }) } }
    },
  }
  runInNewContext(lerPublico('quadros-tela.js'), ctx)
  const amostra = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(fechados, amostra.quadrosObservados)
  return amostra
}

test('counts transitions between consecutive images and releases each frame', async () => {
  for (const [sequencia, esperado] of [
    [[0, 1, 2, 3, 0, 1], 5], [[0, 0, 0, 1, 1, 1], 1], [[0, 0, 0], 0], [[0], 0], [[], 0],
  ]) {
    const n = sequencia.length
    const r = await observar(sequencia)
    assert.equal(r.mudancas, esperado)
    assert.equal(r.quadrosObservados, n)
    assert.equal(r.comparacoes, Math.max(0, n - 1))
  }
})

test('unavailable capture is distinct from a static image', async () => {
  const ctx = {}
  runInNewContext(lerPublico('quadros-tela.js'), ctx)
  const r = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(r.observacao, 'indisponivel')
  assert.equal(r.mudancas, undefined)
})

test('send stats measure per-packet queue and only concurrent load on the same transport', async () => {
  const ctx = { setTimeout: f => f(), document: { visibilityState: 'visible' },
    resumoTransporte: () => null, resumoEnvio: () => ({}) }
  runInNewContext(lerPublico('quadros-tela.js'), ctx)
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
  async function enviar(antes, depois) {
    const relatorios = [antes, depois]
    let envio
    await ctx.medirQuadrosTela(fontes, new Map(), {
      stats: async () => [{ pessoa: 'par', relatorio: relatorios.shift() }],
    }, () => true, (evento, campos) => { if (evento === 'envio_tela') envio = campos })
    return envio
  }
  const antes = snapshot(0), depois = snapshot(1)
  const envio = await enviar(antes, depois)
  assert.deepEqual({ ...envio.cargaConcorrente }, { audioKbps: 160, outroVideoKbps: 200 })
  assert.equal(envio.filaEnvioMsPorPacote, 20)
  depois.delete('mic')
  depois.get('tela').packetsSent = antes.get('tela').packetsSent
  const incompleto = await enviar(antes, depois)
  assert.equal(incompleto.cargaConcorrente, undefined)
  assert.equal(incompleto.filaEnvioMsPorPacote, undefined)
})

test('intervaloMinMs limits GPU readbacks while closing every frame', async () => {
  const imagens = [1, 2, 3, 4, 5, 6]
  let pixel, fechados = 0, leituras = 0, relogio = 0
  const tempos = [0, 20, 40, 110, 130, 220]
  const leitor = {
    async read() {
      if (!imagens.length) return { done: true }
      relogio = tempos.shift()
      return { value: { pixel: imagens.shift(), close() { fechados++ } } }
    },
    async cancel() {}, releaseLock() {},
  }
  const ctx = {
    clearTimeout, setTimeout, performance: { now: () => relogio },
    MediaStreamTrackProcessor: class { readable = { getReader: () => leitor } },
    OffscreenCanvas: class {
      getContext() { return { drawImage(q) { pixel = q.pixel }, getImageData: () => { leituras++; return { data: [pixel] } } } }
    },
  }
  runInNewContext(lerPublico('quadros-tela.js'), ctx)
  const r = await ctx.observarQuadrosTela({}, 1500, 100)
  assert.equal(fechados, 6)
  assert.equal(leituras, 3)
  assert.equal(r.quadrosObservados, 3)
  assert.equal(r.mudancas, 2)
})
