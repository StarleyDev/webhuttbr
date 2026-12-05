/**
 * Botão "Copiar como ▾": copia a requisição em cURL (bash/cmd), fetch, axios, HTTPie ou PowerShell.
 * Usado no inspetor da Escuta, nas Coleções e no card de requisição da regra.
 *
 * Máscara LGPD: ligada, a requisição passa por `maskCurlRequest` antes de virar código (URL, headers
 * de credencial e body mascarados), igual ao "Copiar cURL"; o toast avisa quando isso aconteceu.
 */
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { REQUEST_SNIPPET_FORMATS, buildRequestSnippet, type RequestSnippetFormat } from '../shared/request-snippets';
import { maskCurlRequest } from '../shared/sensitive-data';
import type { CurlRequest } from '../shared/types';
import { getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';

/** Copia a requisição no formato pedido (mascarada se a Máscara LGPD estiver ligada). */
export async function copyRequestAs(request: CurlRequest, format: RequestSnippetFormat): Promise<void> {
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  const text = buildRequestSnippet(isMaskEnabled ? maskCurlRequest(request) : request, format);
  await navigator.clipboard.writeText(text);
  const label = REQUEST_SNIPPET_FORMATS.find((option) => option.id === format)?.label ?? format;
  showToast(t('copyAs.copied', { format: label }) + (isMaskEnabled ? getMaskedToastSuffix() : ''));
}

export interface CopyAsButtonOptions {
  /** Classe do botão (cada tela tem o seu estilo: `btn`, `listen-action-button`). */
  buttonClass?: string;
  /** Só o ícone (o nome vai no title/aria-label). */
  isIconOnly?: boolean;
}

/** Botão com menu dos formatos. `getRequest` é lido na hora de copiar (pega a edição mais recente). */
export function createCopyAsButton(getRequest: () => CurlRequest | undefined, options: CopyAsButtonOptions = {}): HTMLElement {
  const menuId = `copy-as-menu-${crypto.randomUUID()}`;
  const button = createElement('button', {
    type: 'button', class: `${options.buttonClass ?? 'btn'} copy-as-button`, title: t('copyAs.title'),
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId, 'data-action': 'copy-as',
  }, createIcon('code', { tone: 'outgoing' }), options.isIconOnly ? null : ` ${t('copyAs.label')}`, createIcon('chevron-down', { size: 12 }));
  if (options.isIconOnly) button.setAttribute('aria-label', t('copyAs.title'));
  const wrapper = createElement('span', { class: 'copy-as' }, button);
  let menu: HTMLElement | undefined;

  const closeMenu = (returnFocus: boolean) => {
    if (!menu) return;
    menu.remove();
    menu = undefined;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocumentClick, true);
    if (returnFocus) button.focus();
  };
  const onDocumentClick = (e: MouseEvent) => {
    if (!wrapper.contains(e.target as Node)) closeMenu(false);
  };

  const openMenu = () => {
    const items = REQUEST_SNIPPET_FORMATS.map((format) => createElement('button', {
      type: 'button', role: 'menuitem', tabindex: '-1', class: 'copy-as-item', 'data-format': format.id,
      onclick: () => {
        const request = getRequest();
        closeMenu(true);
        if (request) void copyRequestAs(request, format.id);
      },
    }, format.label));
    menu = createElement('div', {
      id: menuId, class: 'copy-as-menu', role: 'menu', 'aria-label': t('copyAs.title'),
      onkeydown: (e: Event) => {
        const event = e as KeyboardEvent;
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation(); // não fecha outra coisa (editor, importação) junto
          closeMenu(true);
        } else if (event.key === 'Tab') {
          closeMenu(false);
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next].focus();
        }
      },
    }, ...items);
    wrapper.append(menu);
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', onDocumentClick, true);
    items[0].focus();
  };

  button.addEventListener('click', () => (menu ? closeMenu(true) : openMenu()));
  button.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && !menu) {
      e.preventDefault();
      openMenu();
    }
  });
  return wrapper;
}
