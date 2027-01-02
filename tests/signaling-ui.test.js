import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { runClient } from './cliente.js'

function fixture(storage = new Map()) {
  const elements = new Map()
  const get = id => {
    if (!elements.has(id)) {
      const classes = new Set()
      elements.set(id, { textContent: '', hidden: true, classes,
        classList: { toggle(name, on) { on ? classes.add(name) : classes.delete(name) } } })
    }
    return elements.get(id)
  }
  const localStorage = {
    getItem(key) { return storage.get(key) ?? null },
    setItem(key, value) { storage.set(key, String(value)) },
  }
  const state = { document: {getElementById:get}, addEventListener() {}, setInterval() {}, localStorage, URL }
  get('logbox').open = true
  runClient(state)
  return { get, state, execute: code => runInNewContext(code, state) }
}

test('a saved name is available after a new load', () => {
  const storage = new Map()
  fixture(storage).execute("salvarNome('Marcus')")
  assert.equal(fixture(storage).execute('nomeSalvo()'), 'Marcus')
})

test('blocked storage does not prevent joining', () => {
  const {state,execute} = fixture()
  state.localStorage.getItem = state.localStorage.setItem = () => { throw Error('bloqueado') }
  assert.equal(execute('nomeSalvo()'), '')
  assert.doesNotThrow(() => execute("salvarNome('Marcus')"))
})

test('a room joined after 30 others stays on the list', () => {
  const storage = new Map()
  const {execute} = fixture(storage)
  execute("for (let i = 1; i <= 31; i++) rememberRoom('room-' + i)")
  const rooms = fixture(storage).execute('knownRooms()')
  assert.equal(rooms.at(-1), 'room-31')
  assert.ok(rooms.includes('room-1'))
})

test('abnormal closure marks disconnection and records browser details', () => {
  const {get,state} = fixture()
  state.sinalizacaoFechada({code:1006,reason:'',wasClean:false})
  assert.equal(get('connection-alert').hidden, false)
  assert.equal(get('connection-label').textContent, 'Sinalização desconectada')
  assert.equal(get('my-status').textContent, 'Desconectado')
  assert.equal(get('sala').classes.has('desconectada'), true)
  assert.match(get('log').textContent, /código=1006; motivo=\(não informado\); fechamento completo=false/)
})

test('normal closure also disconnects; an ordinary message does not remove the warning', () => {
  const {get,state} = fixture()
  state.sinalizacaoFechada({code:1000,reason:'servidor fechou',wasClean:true})
  get('ui-notice').textContent = 'Link copiado'
  assert.equal(get('connection-alert').hidden, false)
  assert.match(get('log').textContent, /código=1000; motivo=servidor fechou/)
})

test('a new welcome clears disconnection state', () => {
  const {get,state} = fixture()
  state.atualizarSinalizacao(false)
  state.atualizarSinalizacao(true)
  assert.equal(get('connection-alert').hidden, true)
  assert.equal(get('sala').classes.has('desconectada'), false)
  assert.equal(get('my-status').textContent, 'Na sala')
})

test('losing signaling does not stop media that may still be working', () => {
  const {get,state} = fixture()
  state.peer = {nome:'Teste',pc:{connectionState:'connected',iceConnectionState:'connected',close(){throw Error('mídia encerrada')}}}
  runInNewContext("pares.set('p', peer); pessoas.set('p', peer)",state)
  state.sinalizacaoFechada({code:1006,reason:'',wasClean:false})
  assert.match(get('log').textContent, /conexão com Teste: connected; ICE=connected/)
})

test('closed log skips DOM writes and reopens with only the latest 2000 events', () => {
  const { get, execute } = fixture()
  const box = get('logbox'), output = get('log')
  box.open = false
  execute('for (let i = 0; i <= 2000; i++) log("event", i)')
  assert.equal(output.textContent, '')
  assert.equal(output.scrollTop, undefined)
  box.open = true
  box.ontoggle()
  assert.equal(output.textContent, execute("eventos.join('\\n')"))
  assert.equal(output.textContent.split('\n').length, 2000)
  assert.match(output.textContent.split('\n')[0], /event 1$/)
  execute('log("last")')
  assert.equal(output.textContent.split('\n').length, 2000)
  assert.match(output.textContent, /last$/)
})
