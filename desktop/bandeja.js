// Tray icon (Windows, Linux) or menu bar icon (Mac). Closing the window does
// not exit the app: it stays in the room, and the icon shows what is active.
// Red dot: microphone on. Green badge: screen sharing. The menu shares the
// last selected screen without opening the window.
const { app, Menu, Tray, nativeImage, BrowserWindow } = require('electron')
const { simplificado } = require('./marca.js')
const fs = require('node:fs')
const path = require('node:path')

// Draw the icon on a canvas in a hidden window, in a 64 px space: the GALM
// symbol in Névoa on a Noite square, like the brand's app icon. The dark
// square keeps it legible on light and dark trays. gerar-icone.js generates the
// app icon (build/icon.png) from the same artwork; the margin follows the Mac
// icon grid. The function runs serialized in the renderer, so the symbol
// (marca.js) arrives as a parameter.
function desenho({ mic, tela, px = 64, margem = 0, simbolo, diametro = 46, brilho = false }) {
  const c = document.createElement('canvas')
  c.width = c.height = px
  const g = c.getContext('2d')
  const s = (px - 2 * margem) / 64
  const space = ctx => { ctx.setTransform(s, 0, 0, s, margem, margem) }
  space(g)
  g.fillStyle = '#07080b'
  g.beginPath(); g.roundRect(4, 4, 56, 56, 14); g.fill()
  if (brilho) {
    const light = g.createRadialGradient(20, 10, 0, 20, 10, 44)
    light.addColorStop(0, 'rgba(180, 190, 203, 0.12)')
    light.addColorStop(1, 'rgba(180, 190, 203, 0)')
    g.fillStyle = light
    g.beginPath(); g.roundRect(4, 4, 56, 56, 14); g.fill()
  }
  // The cutout (destination-out) affects only the symbol canvas, not the square.
  const m = document.createElement('canvas')
  m.width = m.height = px
  const h = m.getContext('2d')
  space(h)
  const k = diametro / (2 * simbolo.raio)
  h.transform(k, 0, 0, k, 32 - 50 * k, 32 - 50 * k)
  h.fillStyle = '#edeef2'
  h.beginPath(); h.arc(50, 50, simbolo.raio, 0, 7); h.fill()
  h.globalCompositeOperation = 'destination-out'
  h.lineCap = 'round'
  for (const [d, largura] of simbolo.ondas) { h.lineWidth = largura; h.stroke(new Path2D(d)) }
  for (const d of simbolo.estrelas) h.fill(new Path2D(d))
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.drawImage(m, 0, 0)
  space(g)
  const badge = (x, y, color, shape) => {
    g.fillStyle = '#07080b'
    g.beginPath(); shape === 'circulo' ? g.arc(x, y, 15, 0, 7) : g.roundRect(x - 15, y - 12, 30, 24, 6); g.fill()
    g.fillStyle = color
    g.beginPath(); shape === 'circulo' ? g.arc(x, y, 11, 0, 7) : g.roundRect(x - 11, y - 8, 22, 16, 4); g.fill()
  }
  if (mic) badge(49, 15, '#f04444', 'circulo')
  if (tela) badge(48, 50, '#3ddc84', 'retangulo')
  return c.toDataURL('image/png')
}

async function drawIcons() {
  const w = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { offscreen: true } })
  await w.loadURL('data:text/html,<meta charset="utf-8"><body></body>')
  const icons = {}
  for (const mic of [false, true]) for (const tela of [false, true]) {
    const url = await w.webContents.executeJavaScript(`(${desenho})(${JSON.stringify({ mic, tela, simbolo: simplificado })})`)
    const grande = nativeImage.createFromDataURL(url)
    // Notification area size: 16 on Windows, 18 pt on Mac, 22–24 on KDE.
    const base = process.platform === 'win32' ? 16 : process.platform === 'darwin' ? 18 : 24
    const img = nativeImage.createEmpty()
    img.addRepresentation({ scaleFactor: 1, width: base, height: base, dataURL: grande.resize({ width: base }).toDataURL() })
    img.addRepresentation({ scaleFactor: 2, width: base * 2, height: base * 2,
      dataURL: grande.resize({ width: base * 2 }).toDataURL() })
    icons[`${+mic}${+tela}`] = img
  }
  w.destroy()
  return icons
}

// Last source chosen in the picker, for the tray menu.
const file = () => path.join(app.getPath('userData'), 'ultima-tela.json')
function lerUltima() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8')) } catch { return null }
}
function gravarUltima(fonte) {
  try { fs.writeFileSync(file(), JSON.stringify({ id: fonte.id, nome: fonte.nome, tipo: fonte.tipo })) } catch {}
}

// Screens keep their id between sessions; windows get a new id each time, so
// use the name (window title) for those.
function acharUltima(fontes, ultima) {
  if (!ultima) return null
  return fontes.find(f => f.id === ultima.id) ||
    (ultima.tipo === 'janela' ? fontes.find(f => f.tipo === 'janela' && f.nome === ultima.nome) : null)
}

async function criarBandeja({ janela, comando, sair, atualizacao }) {
  const icons = await drawIcons()
  const tray = new Tray(icons['00'])
  let estado = { sala: null, mic: false, telas: 0 }

  const lastLabel = () => {
    const u = lerUltima()
    if (process.platform === 'linux') return 'Compartilhar tela…'
    if (!u) return 'Compartilhar tela…'
    return `Compartilhar a última: ${u.tipo === 'tela' ? 'tela inteira' : u.nome}`.slice(0, 60)
  }

  function atualizar() {
    tray.setImage(icons[`${+estado.mic}${+(estado.telas > 0)}`])
    const pieces = ['Disgalm']
    if (estado.sala) pieces.push(`sala ${estado.sala}`)
    if (estado.mic) pieces.push('microfone aberto')
    if (estado.telas) pieces.push(estado.telas > 1 ? `${estado.telas} telas compartilhadas` : 'tela compartilhada')
    tray.setToolTip(pieces.join(' · '))
    const naSala = !!estado.sala
    tray.setContextMenu(Menu.buildFromTemplate([
      ...updateItems(),
      { label: estado.sala ? `Na sala ${estado.sala}` : 'Fora da sala', enabled: false },
      { type: 'separator' },
      { label: lastLabel(), enabled: naSala, click: () => comando('tela') },
      { label: 'Parar de compartilhar', enabled: naSala && estado.telas > 0, click: () => comando('parar') },
      { label: estado.mic ? 'Silenciar microfone' : 'Ativar microfone', enabled: naSala, click: () => comando('mic') },
      { type: 'separator' },
      { label: 'Abrir Disgalm', click: () => mostrar() },
      { label: 'Sair', click: () => sair() },
    ]))
  }

  // Version, channel and update. Without support (dev, Linux outside AppImage), only version.
  function updateItems() {
    const a = atualizacao?.estado
    const versao = { label: `Disgalm ${app.getVersion()}`, enabled: false }
    if (!a?.suportado) return [versao, { type: 'separator' }]
    const items = [versao]
    if (a.situacao === 'pronta') {
      const inCall = estado.sala && (estado.mic || estado.telas)
      items.push({ label: `Reiniciar e atualizar para ${a.nova}${inCall ? ' (sai da chamada)' : ''}`,
        click: () => atualizacao.instalar() })
    } else if (a.situacao === 'baixando') items.push({ label: `Baixando ${a.nova}… ${a.progresso}%`, enabled: false })
    items.push({
      label: 'Canal de atualização',
      submenu: [['stable', 'Stable'], ['nightly', 'Nightly']].map(([id, nome]) => ({
        label: nome, type: 'radio', checked: a.canal === id, click: () => atualizacao.trocarCanal(id),
      })),
    })
    items.push({ label: a.situacao === 'procurando' ? 'Procurando atualizações…' : 'Procurar atualizações',
      enabled: a.situacao !== 'procurando' && a.situacao !== 'baixando', click: () => atualizacao.procurar() })
    if (a.situacao === 'erro') items.push({ label: `Erro na atualização: ${a.erro}`.slice(0, 80), enabled: false })
    items.push({ type: 'separator' })
    return items
  }

  function mostrar() {
    const w = janela()
    if (!w) return
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
  }

  // A single click opens the window on Windows and Linux; on Mac it opens the
  // menu, like other menu bar icons.
  if (process.platform !== 'darwin') tray.on('click', mostrar)
  atualizar()

  return {
    estado(novo) { estado = { ...estado, ...novo }; atualizar() },
    redesenhar: () => atualizar(),
    mostrar,
    destruir() { tray.destroy() },
  }
}

module.exports = { desenho, criarBandeja, lerUltima, gravarUltima, acharUltima }
