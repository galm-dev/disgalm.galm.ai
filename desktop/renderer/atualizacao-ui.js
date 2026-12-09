// Update badge at the top of the window, as in T3 Code: shown while a new
// version downloads ("Baixando 0.5.1… 40%") or is ready ("Atualizar e
// reiniciar"), hidden when current. Clicking a ready update installs and
// reopens the app. Loaded only in the app by preload; Shadow DOM isolates styles.
const d = window.disgalmDesktop

const host = document.createElement('div')
const raiz = host.attachShadow({ mode: 'closed' })
const direita = d?.plataforma === 'darwin' ? 16 : 150   // Windows/Linux: window buttons on the right
raiz.innerHTML = `<style>
  :host { all: initial }
  .badge { position: fixed; top: 7px; right: ${direita}px; z-index: 2147482000; display: none; align-items: center;
    gap: 7px; height: 26px; padding: 0 11px; border-radius: 999px; font: 500 12px var(--body, system-ui, sans-serif);
    color: var(--fg, #edeef2); background: var(--surface-3, #1a1b23); border: 1px solid var(--line-2, rgba(237,238,242,.14));
    -webkit-app-region: no-drag; user-select: none; cursor: default }
  .badge.pronta { cursor: pointer; background: #1f6f43; border-color: #2c9a5d }
  .badge.pronta:hover { background: #24804d }
  .ponto { width: 7px; height: 7px; border-radius: 50%; background: var(--accent-text, #b3b6c1) }
  .pronta .ponto { background: #7dffb0 }
</style><div class="badge" role="status"><span class="ponto"></span><span class="texto"></span></div>`
const badge = raiz.querySelector('.badge')
const texto = raiz.querySelector('.texto')

// "Atualizado para…" remains for a few seconds after reopening on a new version.
let mostrouAtualizado = false
function desenhar(a) {
  const atualizado = a?.recemAtualizado && !mostrouAtualizado
  if (!a?.suportado || (!['baixando', 'pronta', 'instalando'].includes(a.situacao) && !atualizado)) {
    badge.style.display = 'none'
    return
  }
  badge.style.display = 'flex'
  badge.classList.toggle('pronta', a.situacao === 'pronta' || (atualizado && a.situacao !== 'baixando'))
  if (a.situacao === 'pronta') texto.textContent = `Atualizar para ${a.nova} e reiniciar`
  else if (a.situacao === 'instalando') texto.textContent = 'Instalando a atualização… o Disgalm já volta'
  else if (a.situacao === 'baixando') texto.textContent = `Baixando ${a.nova}… ${a.progresso}%`
  else {
    texto.textContent = `Atualizado para ${a.recemAtualizado}`
    mostrouAtualizado = true
    setTimeout(() => { badge.style.display = 'none' }, 10_000)
  }
  badge.title = `Disgalm ${a.versao} · canal ${a.canal === 'nightly' ? 'Nightly' : 'Stable'}`
}
badge.onclick = () => { if (badge.classList.contains('pronta')) d.atualizacao.instalar() }

if (d?.atualizacao) {
  document.body.append(host)
  d.atualizacao.aoMudar(desenhar)
  d.atualizacao.estado().then(desenhar)
}
