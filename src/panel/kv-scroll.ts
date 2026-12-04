/**
 * Listas de chave/valor do editor (headers, params, operações) mostram até 6 linhas; o resto
 * fica na rolagem da própria lista. Requisição com 20 headers não empurra o editor para baixo.
 *
 * O editor é redesenhado inteiro a cada mudança de estrutura, então este módulo também guarda
 * a rolagem de cada lista (pela chave) entre um desenho e outro.
 */
import { createElement } from '../shared/dom';

export const KV_VISIBLE_ROWS = 6;

/** Marca uma linha da lista (é ela que entra na conta das 6). */
export const KV_ROW_ATTRIBUTE = 'data-kv-row';

/** Lista que pediu para rolar até o fim no próximo desenho (acabou de ganhar uma linha). */
let scrollToEndKey: string | undefined;

/** Listas desenhadas escondidas (aba ou bloco fechado): medidas quando aparecem. */
const pendingAreaObserver = typeof ResizeObserver === 'undefined'
  ? undefined
  : new ResizeObserver((entries) => {
      for (const entry of entries) {
        const area = entry.target as HTMLElement;
        if (limitKvScrollArea(area)) pendingAreaObserver?.unobserve(area);
      }
    });

/** Área rolável de uma lista. `key` identifica a lista entre redesenhos (ex.: `response-headers`). */
export function createKvScrollArea(key: string, ...children: Array<Node | null | false | undefined>): HTMLElement {
  return createElement('div', { class: 'kv-scroll', 'data-scroll-key': key }, ...children);
}

/** Atributos de uma linha da lista, para usar no createElement. */
export function getKvRowAttributes(): Record<string, string> {
  return { [KV_ROW_ATTRIBUTE]: '' };
}

/** Pede para a lista rolar até a linha nova no próximo desenho (chamar antes de adicionar). */
export function scrollKvAreaToEndOnNextRender(key: string): void {
  scrollToEndKey = key;
}

/** Limita a altura da área a 6 linhas. Devolve false se ela está escondida (sem medida). */
function limitKvScrollArea(area: HTMLElement): boolean {
  const rows = area.querySelectorAll<HTMLElement>(`[${KV_ROW_ATTRIBUTE}]`);
  if (rows.length <= KV_VISIBLE_ROWS) {
    area.style.maxHeight = '';
    area.classList.remove('is-scrolling');
    return true;
  }
  if (area.getClientRects().length === 0) return false;
  // Do topo da área (cabeçalho da tabela incluído) até o começo da 7ª linha.
  const areaTop = area.getBoundingClientRect().top - area.scrollTop;
  const height = rows[KV_VISIBLE_ROWS].getBoundingClientRect().top - areaTop;
  area.style.maxHeight = `${Math.ceil(height)}px`;
  area.classList.add('is-scrolling');
  area.dataset.rowCount = String(rows.length);
  return true;
}

/** Mede as listas recém-desenhadas. Chamar logo depois de inserir no DOM (antes da pintura). */
export function limitKvScrollAreas(root: HTMLElement): void {
  for (const area of root.querySelectorAll<HTMLElement>('.kv-scroll')) {
    if (!limitKvScrollArea(area)) pendingAreaObserver?.observe(area);
  }
}

/** Rolagem de cada lista antes de redesenhar. */
export function saveKvScrollPositions(root: HTMLElement): Map<string, number> {
  const positions = new Map<string, number>();
  for (const area of root.querySelectorAll<HTMLElement>('.kv-scroll[data-scroll-key]')) {
    positions.set(area.dataset.scrollKey!, area.scrollTop);
  }
  return positions;
}

/** Devolve a rolagem de cada lista; a que ganhou linha rola até ela e foca o primeiro campo. */
export function restoreKvScrollPositions(root: HTMLElement, positions: Map<string, number>): void {
  for (const area of root.querySelectorAll<HTMLElement>('.kv-scroll[data-scroll-key]')) {
    const key = area.dataset.scrollKey!;
    if (key === scrollToEndKey) {
      area.scrollTop = area.scrollHeight;
      const rows = area.querySelectorAll<HTMLElement>(`[${KV_ROW_ATTRIBUTE}]`);
      const lastRow = rows[rows.length - 1];
      (lastRow?.querySelector<HTMLElement>('input') ?? lastRow?.querySelector<HTMLElement>('select'))?.focus({ preventScroll: true });
    } else if (positions.has(key)) {
      area.scrollTop = positions.get(key)!;
    }
  }
  scrollToEndKey = undefined;
}
