/**
 * Biblioteca de respostas no editor do body (Substituir):
 * - menu recolhível com busca: cada entrada pode ser inserida como cópia (no cursor) ou, no body da
 *   resposta, usada por referência (a regra passa a seguir a entrada);
 * - "Salvar na biblioteca": guarda o body atual (com o status e os headers da regra, se houver);
 * - faixa da referência: nome da entrada, "usada em N regras", abrir na biblioteca e desvincular.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { filterLibraryEntries } from '../shared/response-library';
import type { BodyAction, HeaderEntry, ResponseLibraryEntry } from '../shared/types';
import { getCachedLibraryEntries, getLibraryEntryUsageCount, openLibraryEntry, saveBodyToLibrary } from './response-library-view';

type ReplaceBodyAction = Extract<BodyAction, { type: 'replace' }>;

export interface LibraryMenuOptions {
  action: ReplaceBodyAction;
  /** Referência só no body da resposta (e nos passos); no da requisição, só cópia. */
  isReferenceAllowed: boolean;
  insertCopy: (text: string) => void;
  /** Status e headers da regra, guardados junto ao salvar (opcional). */
  getSaveFields?: () => { status?: number; headers?: HeaderEntry[] };
  onStructureChanged: () => void;
}

/** Abertura do menu entre redesenhos do editor. */
let isMenuOpen = false;
let menuSearch = '';

function renderEntryRow(entry: ResponseLibraryEntry, options: LibraryMenuOptions): HTMLElement {
  return createElement('div', { class: 'library-menu-entry', role: 'listitem', 'data-library-menu-entry': entry.id },
    createElement('div', { class: 'library-menu-entry-text' },
      createElement('span', { class: 'library-entry-name' }, entry.name),
      createElement('span', { class: 'small muted' },
        [entry.status !== undefined ? String(entry.status) : '', ...entry.tags].filter(Boolean).join(' · ')),
    ),
    createElement('button', {
      type: 'button', class: 'btn library-insert-copy', title: t('library.insertCopyTitle'),
      onmousedown: (e: Event) => e.preventDefault(),
      onclick: () => options.insertCopy(entry.body),
    }, t('library.insertCopy')),
    options.isReferenceAllowed
      ? createElement('button', {
          type: 'button', class: 'btn btn-primary library-use-reference', title: t('library.useReferenceTitle'),
          onclick: () => {
            options.action.libraryEntryId = entry.id;
            options.action.content = entry.body;
            isMenuOpen = false;
            options.onStructureChanged();
          },
        }, createIcon('link'), ` ${t('library.useReference')}`)
      : null,
  );
}

/** Menu "Biblioteca de respostas" + "Salvar na biblioteca", ao lado dos dados BR e do "Gerar com IA". */
export function renderLibraryMenu(options: LibraryMenuOptions): HTMLElement {
  const list = createElement('div', { class: 'library-menu-list', role: 'list' });
  const renderList = () => {
    const entries = filterLibraryEntries(getCachedLibraryEntries(), menuSearch);
    list.replaceChildren(
      ...(getCachedLibraryEntries().length === 0 ? [createElement('div', { class: 'help' }, t('library.menuEmpty'))] : []),
      ...entries.slice(0, 50).map((entry) => renderEntryRow(entry, options)),
    );
  };
  const search = createElement('input', {
    type: 'search', class: 'library-menu-search', value: menuSearch, placeholder: t('library.searchPlaceholder'),
    'aria-label': t('library.searchPlaceholder'),
    oninput: (e: Event) => { menuSearch = (e.target as HTMLInputElement).value; renderList(); },
  });
  renderList();
  const details = createElement('details', { class: 'library-menu' },
    createElement('summary', { class: 'small' }, createIcon('library-big', { size: 14 }), ` ${t('library.menuTitle')}`),
    createElement('div', { class: 'stack library-menu-body' },
      createElement('div', { class: 'help' }, options.isReferenceAllowed ? t('library.menuHelp') : t('library.menuHelpCopyOnly')),
      search,
      list,
    ),
  );
  details.open = isMenuOpen;
  details.addEventListener('toggle', () => {
    isMenuOpen = details.open;
    if (details.open) renderList();
  });
  const saveButton = createElement('button', {
    type: 'button', class: 'btn library-save-body', title: t('library.saveBodyTitle'),
    onclick: async () => {
      const extra = options.getSaveFields?.() ?? {};
      const entry = await saveBodyToLibrary({ body: options.action.content, status: extra.status, headers: extra.headers });
      if (entry) renderList();
    },
  }, createIcon('library-big', { size: 14 }), ` ${t('library.saveBody')}`);
  return createElement('div', { class: 'row wrap library-tools' }, details, saveButton);
}

/** Faixa do body ligado à biblioteca: de onde vem, quantas regras usam e como desligar. */
export function renderLibraryReferenceBanner(options: LibraryMenuOptions & { entry: ResponseLibraryEntry | undefined }): HTMLElement {
  const { action, entry } = options;
  const usage = entry ? getLibraryEntryUsageCount(entry.id) : 0;
  return createElement('div', { class: 'library-reference-banner', role: 'status', 'data-library-reference': action.libraryEntryId ?? '' },
    createIcon('link', { size: 14 }),
    createElement('div', { class: 'grow stack library-reference-text' },
      createElement('span', {}, entry
        ? t('library.referenceBanner', { name: entry.name })
        : t('library.referenceMissing')),
      entry ? createElement('span', { class: 'small muted library-reference-usage' }, t('library.usedIn', { count: Math.max(usage, 1) })) : null,
      createElement('span', { class: 'help' }, t('library.referenceHelp')),
    ),
    entry ? createElement('button', {
      type: 'button', class: 'btn library-open-entry', onclick: () => openLibraryEntry(entry.id),
    }, createIcon('external-link', { size: 14 }), ` ${t('library.openInLibrary')}`) : null,
    createElement('button', {
      type: 'button', class: 'btn library-unlink', title: t('library.unlinkTitle'),
      onclick: () => {
        // Vira cópia: o texto atual fica na regra e ela para de seguir a biblioteca.
        if (entry) action.content = entry.body;
        delete action.libraryEntryId;
        options.onStructureChanged();
      },
    }, createIcon('unlink', { size: 14 }), ` ${t('library.unlink')}`),
  );
}
