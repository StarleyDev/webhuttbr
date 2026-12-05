import { getCurrentLanguage } from './i18n';

type Child = Node | string | null | undefined | false;
type Attributes = Record<string, string | number | boolean | EventListener | undefined>;

/** Cria um elemento: createElement('button', { class: 'btn', onclick: fn }, 'Salvar'). */
export function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Attributes = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      element.addEventListener(key.slice(2), value);
    } else if (key === 'value' && 'value' in element) {
      (element as HTMLInputElement).value = String(value);
    } else if (key === 'checked' && 'checked' in element) {
      (element as HTMLInputElement).checked = Boolean(value);
    } else {
      element.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child);
  }
  return element;
}

export function getElementById<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Elemento #${id} não encontrado`);
  return element as T;
}

/** Baixa um JSON como arquivo (exportações). */
export function downloadJsonFile(data: unknown, fileName: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const link = createElement('a', { href: URL.createObjectURL(blob), download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** Mensagem temporária no canto da tela. */
export function showToast(message: string, kind: 'ok' | 'error' = 'ok'): void {
  const toast = createElement('div', { class: `toast toast-${kind}` }, message);
  document.body.append(toast);
  setTimeout(() => toast.remove(), 3200);
}

/**
 * Toast com um botão de ação (ex.: "Desfazer" depois de excluir). Fica mais tempo que o comum,
 * para dar tempo de clicar; clicar executa a ação e fecha.
 */
export function showToastWithAction(message: string, action: { label: string; onClick: () => void }, durationMs = 8000): void {
  const toast = createElement('div', { class: 'toast toast-ok toast-with-action' },
    createElement('span', { class: 'grow' }, message),
    createElement('button', {
      type: 'button', class: 'toast-action',
      onclick: () => {
        toast.remove();
        action.onClick();
      },
    }, action.label),
  );
  document.body.append(toast);
  setTimeout(() => toast.remove(), durationMs);
}

export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(getCurrentLanguage());
}

export function truncateText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// ───────────────────────────── acessibilidade (teclado e foco) ─────────────────────────────

/**
 * Linha clicável que não pode ser <button> (tem switch e botões dentro): entra no Tab e responde a
 * Enter/Espaço como um clique. As teclas nos filhos (switch, setas de prioridade) seguem com eles.
 */
export function makeElementKeyboardClickable<T extends HTMLElement>(element: T): T {
  element.tabIndex = 0;
  element.setAttribute('role', 'button');
  element.addEventListener('keydown', (event) => {
    if (event.target !== element || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault(); // Espaço rolaria a lista
    element.click();
  });
  return element;
}

/**
 * Chave de foco (`data-focus-key`) do elemento focado dentro do contêiner. Listas redesenhadas
 * com replaceChildren perdem o foco: guarde a chave antes e devolva o foco com `focusElementByKey`.
 */
export function getFocusedElementKey(container: Element): string | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return undefined;
  return active.dataset.focusKey;
}

/** Devolve o foco ao elemento com a chave. Retorna se achou. */
export function focusElementByKey(container: ParentNode, key: string | undefined): boolean {
  if (!key) return false;
  const target = [...container.querySelectorAll<HTMLElement>('[data-focus-key]')].find((element) => element.dataset.focusKey === key);
  target?.focus();
  return !!target;
}

/**
 * Setas ↑/↓ (e Home/End) movem o foco entre os itens visíveis da lista. Retorna se tratou a tecla.
 * Só age com o foco num dos itens: dentro de um campo ou switch as setas ficam com eles.
 */
export function moveFocusBetweenItems(container: ParentNode, itemSelector: string, event: KeyboardEvent): boolean {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return false;
  const items = [...container.querySelectorAll<HTMLElement>(itemSelector)].filter((item) => item.getClientRects().length > 0);
  const index = items.indexOf(event.target as HTMLElement);
  if (index === -1) return false;
  const nextIndex = event.key === 'Home' ? 0
    : event.key === 'End' ? items.length - 1
      : Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
  event.preventDefault();
  items[nextIndex].focus();
  return true;
}

/**
 * Botões e links só com ícone ganham `aria-label` igual ao `title` (o leitor de tela lê o nome,
 * não o tooltip). Observa a página: vale também para o que é desenhado depois e para títulos trocados.
 * Quem já tem `aria-label` próprio fica como está.
 */
export function watchIconOnlyButtonLabels(root: HTMLElement = document.body): void {
  const labelIconOnlyButtons = (scope: HTMLElement) => {
    const candidates = scope.matches('button[title], a[title]') ? [scope] : [];
    candidates.push(...scope.querySelectorAll<HTMLElement>('button[title], a[title]'));
    for (const element of candidates) {
      const title = element.getAttribute('title');
      const hasOwnLabel = element.hasAttribute('aria-label') && element.dataset.autoAriaLabel === undefined;
      if (!title || hasOwnLabel || element.textContent?.trim()) continue;
      element.setAttribute('aria-label', title);
      element.dataset.autoAriaLabel = '';
    }
  };
  labelIconOnlyButtons(root);
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') labelIconOnlyButtons(mutation.target as HTMLElement);
      else mutation.addedNodes.forEach((node) => node instanceof HTMLElement && labelIconOnlyButtons(node));
    }
  }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
}
