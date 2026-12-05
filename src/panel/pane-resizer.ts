/**
 * Divisor arrastável entre um painel lateral e a área vizinha (lista de regras, prévia ao vivo,
 * Escuta, Coleções, Sessões, Pausas, índice da Ajuda). Arrastar, setas ←/→ (Shift = passo maior),
 * Home/End e duplo clique (volta ao padrão). A largura vai numa variável CSS do contêiner e fica
 * salva por painel em `webhutt.paneWidths`; a janela (ou a área) encolhendo estreita o painel na
 * tela sem perder a largura escolhida.
 * Limites e cálculo: src/shared/pane-widths.ts.
 */
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import {
  PANE_WIDTH_LIMITS, clampPaneWidth, getPaneWidthAfterDrag, getPaneWidthBounds, getPaneWidthForKey,
  type PaneId, type PaneWidths,
} from '../shared/pane-widths';
import { getPaneWidths, savePaneWidths } from '../shared/storage';

export interface PaneResizerOptions {
  paneId: PaneId;
  /** Contêiner dos dois lados: mede o espaço disponível e recebe a variável CSS. */
  container: HTMLElement;
  /** O painel redimensionado, medido na hora (pode ser trocado por outro ao redesenhar, como a prévia). */
  getPane: () => HTMLElement | null;
  /** Variável CSS que o layout usa para a largura do painel (ex.: `--sidebar-width`). */
  cssVariable: `--${string}`;
  /** Onde fica o divisor: 'end' = borda direita do painel (painel à esquerda); 'start' = borda esquerda. */
  edge: 'start' | 'end';
  /** Nome do divisor (título e aria-label). */
  labelKey: TranslationKey;
}

/** Larguras salvas (carregadas uma vez); divisores criados antes da leitura são atualizados quando ela chega. */
let savedWidths: PaneWidths = {};
let isLoaded = false;
const liveResizers = new Set<() => void>();

export async function loadPaneWidths(): Promise<void> {
  savedWidths = await getPaneWidths().catch((): PaneWidths => ({}));
  isLoaded = true;
  liveResizers.forEach((applyWidth) => applyWidth());
  liveResizers.clear();
}

function savePaneWidth(paneId: PaneId, width: number | undefined): void {
  if (width === undefined) delete savedWidths[paneId];
  else savedWidths[paneId] = width;
  if (isLoaded) void savePaneWidths({ ...savedWidths });
}

/** Espaço do contêiner sem o padding (0 = escondido ou fora da página). */
function getAvailableWidth(container: HTMLElement): number {
  if (!container.isConnected) return 0;
  const style = getComputedStyle(container);
  return container.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
}

/** Cria o divisor; quem chama o coloca no layout (o CSS posiciona). */
export function createPaneResizer(options: PaneResizerOptions): HTMLElement {
  const { paneId, container, getPane, cssVariable, edge, labelKey } = options;
  const limits = PANE_WIDTH_LIMITS[paneId];
  const handle = createElement('div', {
    class: 'pane-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    tabindex: 0,
    'data-pane': paneId,
    'data-edge': edge,
    'data-i18n-title': 'paneResizer.title',
    title: t('paneResizer.title'),
    'data-i18n-aria-label': labelKey,
    'aria-label': t(labelKey),
  });

  /** Largura mostrada agora (a escolhida, limitada ao espaço; ou a padrão do CSS). */
  const getShownWidth = () => Math.round(getPane()?.getBoundingClientRect().width ?? 0);
  const updateAria = () => {
    const available = getAvailableWidth(container);
    const bounds = getPaneWidthBounds(limits, available);
    handle.setAttribute('aria-valuemin', String(bounds.min));
    handle.setAttribute('aria-valuemax', String(bounds.max));
    const shown = getShownWidth();
    if (shown > 0) handle.setAttribute('aria-valuenow', String(shown));
  };
  /** Aplica a largura salva (ou a padrão) limitada ao espaço de agora; não grava. */
  const applyWidth = () => {
    const saved = savedWidths[paneId];
    const available = getAvailableWidth(container);
    if (saved === undefined && limits.defaultWidth === null) container.style.removeProperty(cssVariable);
    else {
      const width = saved ?? limits.defaultWidth ?? limits.min;
      // Fora da página ainda não dá para medir: usa a largura como está, e o ResizeObserver corrige.
      container.style.setProperty(cssVariable, `${available > 0 ? clampPaneWidth(width, limits, available) : Math.round(width)}px`);
    }
    updateAria();
  };
  /** Escolha do usuário: limita ao espaço, aplica e grava. */
  const setChosenWidth = (width: number) => {
    const clamped = clampPaneWidth(width, limits, getAvailableWidth(container));
    savePaneWidth(paneId, clamped);
    applyWidth();
  };

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.focus({ preventScroll: true });
    const startX = e.clientX;
    const startWidth = getShownWidth();
    let lastWidth: number | undefined;
    document.body.classList.add('is-resizing-pane');
    const onMove = (move: PointerEvent) => {
      lastWidth = clampPaneWidth(getPaneWidthAfterDrag(startWidth, move.clientX - startX, edge), limits, getAvailableWidth(container));
      container.style.setProperty(cssVariable, `${lastWidth}px`);
      updateAria();
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('is-resizing-pane');
      if (lastWidth !== undefined) setChosenWidth(lastWidth);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
  handle.addEventListener('dblclick', () => {
    savePaneWidth(paneId, undefined);
    applyWidth();
  });
  handle.addEventListener('keydown', (e) => {
    const bounds = getPaneWidthBounds(limits, getAvailableWidth(container));
    const width = getPaneWidthForKey(e.key, getShownWidth(), bounds, edge, e.shiftKey);
    if (width === undefined) return;
    e.preventDefault();
    setChosenWidth(width);
  });

  // Contêiner mudou de tamanho (janela, barra de ícones recolhida, aba aberta): reaplica dentro do espaço.
  const observer = new ResizeObserver(() => {
    if (!handle.isConnected) {
      observer.disconnect();
      liveResizers.delete(applyWidth);
      return;
    }
    applyWidth();
  });
  observer.observe(container);
  if (!isLoaded) liveResizers.add(applyWidth);
  applyWidth();
  return handle;
}
