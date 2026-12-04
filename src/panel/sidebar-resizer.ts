/**
 * Largura da lista de regras: arrastável pela borda direita, com a largura original como mínimo.
 * Fica salva (webhutt.panelLayout) e vale para as outras abas do painel na próxima abertura.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { DEFAULT_PANEL_LAYOUT, getPanelLayout, savePanelLayout } from '../shared/storage';

/** Largura original da lista; é também o mínimo. */
const MIN_SIDEBAR_WIDTH = DEFAULT_PANEL_LAYOUT.sidebarWidth;
/** O editor nunca fica mais estreito que isto. */
const MIN_EDITOR_WIDTH = 480;
const KEYBOARD_STEP = 24;

function getMaxSidebarWidth(): number {
  return Math.max(MIN_SIDEBAR_WIDTH, window.innerWidth - MIN_EDITOR_WIDTH);
}

function clampSidebarWidth(width: number): number {
  return Math.round(Math.min(Math.max(width, MIN_SIDEBAR_WIDTH), getMaxSidebarWidth()));
}

function applySidebarWidth(layout: HTMLElement, width: number): number {
  const clamped = clampSidebarWidth(width);
  layout.style.setProperty('--sidebar-width', `${clamped}px`);
  return clamped;
}

export async function initSidebarResizer(): Promise<void> {
  const layout = document.getElementById('rules-view');
  const sidebar = layout?.querySelector('aside');
  if (!layout || !sidebar) return;

  let width = applySidebarWidth(layout, (await getPanelLayout()).sidebarWidth);
  const saveWidth = () => void savePanelLayout({ sidebarWidth: width });

  const handle = createElement('div', {
    class: 'sidebar-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    tabindex: 0,
    'data-i18n-title': 'panel.sidebarResizeTitle',
    'data-i18n-aria-label': 'panel.sidebarResizeTitle',
    title: t('panel.sidebarResizeTitle'),
    'aria-label': t('panel.sidebarResizeTitle'),
  });
  sidebar.append(handle);

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = width;
    document.body.classList.add('is-resizing-sidebar');
    const onMove = (move: PointerEvent) => { width = applySidebarWidth(layout, startWidth + move.clientX - startX); };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      document.body.classList.remove('is-resizing-sidebar');
      saveWidth();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp, { once: true });
    handle.addEventListener('pointercancel', onUp, { once: true });
  });
  // Duplo clique volta ao mínimo; setas do teclado também ajustam (acessível sem mouse).
  handle.addEventListener('dblclick', () => {
    width = applySidebarWidth(layout, MIN_SIDEBAR_WIDTH);
    saveWidth();
  });
  handle.addEventListener('keydown', (e) => {
    const delta = e.key === 'ArrowRight' ? KEYBOARD_STEP : e.key === 'ArrowLeft' ? -KEYBOARD_STEP : 0;
    if (!delta) return;
    e.preventDefault();
    width = applySidebarWidth(layout, width + delta);
    saveWidth();
  });
  // Janela estreitou: a lista encolhe junto para o editor continuar com espaço.
  window.addEventListener('resize', () => { applySidebarWidth(layout, width); });
}
