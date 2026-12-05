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
