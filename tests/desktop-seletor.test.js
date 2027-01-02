import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const CODE = fs.readFileSync(new URL('../desktop/renderer/seletor.js', import.meta.url), 'utf8')

// Just enough DOM for the picker: a selector always returns the same element,
// and the card list holds the cards the picker appends.
function element() {
  const found = new Map()
  const children = []
  return {
    dataset: {}, style: {}, children,
    setAttribute() {}, prepend() {}, remove() {}, focus() {}, showModal() { this.modal = true },
    append(c) { children.push(c) },
    querySelector(s) {
      const id = /^\[data-id="(.*)"\]$/.exec(s)?.[1]
      if (id) return children.find(c => c.dataset.id === id) ?? null
      if (s === '.vazio' || s === 'img') return null
      if (!found.has(s)) found.set(s, element())
      return found.get(s)
    },
    querySelectorAll(s) { return s === '.fonte' ? [...children] : [] },
  }
}

function openPicker(fontes) {
  const sent = []
  let open, keydown
  const root = element()
  root.activeElement = null
  const window = { disgalmDesktop: { tela: {
    aoEscolher: f => { open = f }, aoAtualizar() {}, escolher: (pedido, id) => sent.push(id),
  } } }
  vm.runInNewContext(CODE, {
    window, CSS: { escape: s => s },
    document: { body: element(), createElement: () => Object.assign(element(), { attachShadow: () => root }) },
    addEventListener: (type, f) => { keydown = f },
    removeEventListener() {},
  })
  open({ pedido: 1, fontes })
  // As in the browser: unless keydown is prevented, Enter clicks the focused button.
  const enterOn = el => {
    root.activeElement = el
    let prevented = false
    keydown({ key: 'Enter', preventDefault() { prevented = true }, stopPropagation() {} })
    if (!prevented) el?.onclick?.()
  }
  return { sent, enterOn, html: root.innerHTML, button: s => root.querySelector(s), card: id => root.querySelector('.grade').querySelector(`[data-id="${id}"]`) }
}

const ONE_SCREEN = [{ id: 'screen:1', nome: 'Screen 1', tipo: 'tela' }]
const TWO_SCREENS = [...ONE_SCREEN, { id: 'screen:2', nome: 'Screen 2', tipo: 'tela' }]

test('Enter on Cancelar cancels instead of sharing the preselected screen', () => {
  const p = openPicker(ONE_SCREEN)
  p.enterOn(p.button('.fraco'))
  assert.deepEqual(p.sent, [null])
})

test('Enter on another card chooses it, and a second Enter shares it', () => {
  const p = openPicker(TWO_SCREENS)
  p.enterOn(p.card('screen:1'))
  p.enterOn(p.card('screen:2'))
  assert.deepEqual(p.sent, [])
  p.enterOn(p.card('screen:2'))
  assert.deepEqual(p.sent, ['screen:2'])
})

test('Enter shares the preselected screen from its card, from Compartilhar and without focus', () => {
  for (const focus of [p => p.card('screen:1'), p => p.button('.forte'), () => null]) {
    const p = openPicker(ONE_SCREEN)
    p.enterOn(focus(p))
    assert.deepEqual(p.sent, ['screen:1'])
  }
})

test('the picker is a modal dialog, so Tab cannot reach the page behind it', () => {
  const p = openPicker(ONE_SCREEN)
  assert.match(p.html, /<dialog class="fundo"/)
  assert.equal(p.button('.fundo').modal, true)
})

test('every picker button shows keyboard focus, although its class resets the outline', () => {
  const { html } = openPicker(ONE_SCREEN)
  assert.match(html, /(^|\n)button:focus-visible \{ outline: 2px solid/)
})
