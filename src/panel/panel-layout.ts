/**
 * Disposição do painel: divisores das colunas fixas no HTML (lista de regras, lista de Coleções,
 * lista × inspetor da Escuta) e a barra lateral de ícones recolhível. Os painéis desenhados por
 * código (prévia ao vivo, Sessões, Pausas, índice da Ajuda) criam o próprio divisor ao desenhar.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { isRailCollapsed, saveRailCollapsed } from '../shared/storage';
import { createPaneResizer, loadPaneWidths } from './pane-resizer';

/** Divisor na borda direita do <aside> de um `.layout` (lista à esquerda, editor à direita). */
function attachAsideResizer(layoutId: string, paneId: 'rules' | 'collectionsList', labelKey: 'paneResizer.rules' | 'paneResizer.collections'): void {
  const layout = document.getElementById(layoutId);
  const aside = layout?.querySelector<HTMLElement>(':scope > aside');
  if (!layout || !aside) return;
  aside.append(createPaneResizer({
    paneId, container: layout, getPane: () => aside, cssVariable: '--sidebar-width', edge: 'end', labelKey,
  }));
}

export async function initPaneResizers(): Promise<void> {
  const loading = loadPaneWidths();
  attachAsideResizer('rules-view', 'rules', 'paneResizer.rules');
  attachAsideResizer('collections-view', 'collectionsList', 'paneResizer.collections');
  const listenSplit = document.querySelector<HTMLElement>('#listen-view .listen-split');
  const listenList = document.getElementById('listen-list');
  if (listenSplit && listenList) {
    // Fica numa coluna própria (0 px) entre a lista e o inspetor: a lista rola sem levar o divisor junto.
    listenList.after(createPaneResizer({
      paneId: 'listenList', container: listenSplit, getPane: () => listenList, cssVariable: '--listen-list-width',
      edge: 'end', labelKey: 'paneResizer.listen',
    }));
  }
  await loading;
}

/**
 * Barra de ícones: não é arrastável (os rótulos têm uma largura só); o botão no pé alterna entre
 * "ícones + rótulo" (76 px) e "só ícones" (52 px, rótulo no tooltip e no nome acessível). Fica salvo.
 */
export async function initRailToggle(): Promise<void> {
  const rail = document.querySelector<HTMLElement>('.app-rail');
  if (!rail) return;
  const toggle = createElement('button', { type: 'button', class: 'rail-toggle', 'aria-controls': 'app-rail' });
  const showRailState = (isCollapsed: boolean) => {
    rail.classList.toggle('is-collapsed', isCollapsed);
    const labelKey = isCollapsed ? 'rail.expand' : 'rail.collapse';
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    toggle.dataset.i18nTitle = labelKey;
    toggle.dataset.i18nAriaLabel = labelKey;
    toggle.title = t(labelKey);
    toggle.setAttribute('aria-label', t(labelKey));
    toggle.replaceChildren(createIcon(isCollapsed ? 'panel-left-open' : 'panel-left-close', { size: 16 }));
  };
  toggle.addEventListener('click', () => {
    const isCollapsed = !rail.classList.contains('is-collapsed');
    showRailState(isCollapsed);
    void saveRailCollapsed(isCollapsed);
  });
  rail.append(toggle);
  showRailState(await isRailCollapsed().catch(() => false));
}
