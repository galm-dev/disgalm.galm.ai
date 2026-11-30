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

test('conta transições entre imagens consecutivas e libera cada quadro', async () => {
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

test('falta de acesso à captura fica distinta de imagem estática', async () => {
  const ctx = {}
  runInNewContext(lerPublico('quadros-tela.js'), ctx)
  const r = await ctx.observarQuadrosTela({}, 1500)
  assert.equal(r.observacao, 'indisponivel')
  assert.equal(r.mudancas, undefined)
})
