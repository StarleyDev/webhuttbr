/**
 * Paleta de comandos (Ctrl+Shift+P; ⌘⇧P no Mac): busca por texto todas as ações registradas em
 * `command-registry.ts`. Combobox + listbox (ARIA): o foco fica no campo, ↑/↓ escolhem a opção
 * (aria-activedescendant), Enter executa, Esc fecha e devolve o foco a quem o tinha.
 */
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  addRecentCommandId, formatShortcutKeys, getCategoryRank, isCommandPaletteShortcut, searchCommands, type CommandSearchResult,
} from '../shared/command-search';
import { getCommandPaletteRecentIds, saveCommandPaletteRecentIds } from '../shared/storage';
import { getRegisteredCommands, type PaletteCommand } from './command-registry';

/** Rótulo de cada grupo de resultados. */
const CATEGORY_LABEL_KEYS: Record<string, TranslationKey> = {
  recent: 'commandPalette.categoryRecent',
  navigate: 'commandPalette.categoryNavigate',
  rules: 'commandPalette.categoryRules',
  groups: 'commandPalette.categoryGroups',
  collections: 'commandPalette.categoryCollections',
  listen: 'commandPalette.categoryListen',
  environments: 'commandPalette.categoryEnvironments',
  settings: 'commandPalette.categorySettings',
};
/** Grupo "Recentes" (só sem busca). */
const RECENT_GROUP = 'recent';
/** Mais que isso a lista não ajuda: refine a busca. */
const MAX_RESULTS = 150;
/** Quantos recentes aparecem no topo sem busca. */
const MAX_RECENT_SHOWN = 5;

let openPalette: { dialog: HTMLDialogElement; input: HTMLInputElement } | undefined;

export function isMacPlatform(): boolean {
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? '';
  return /mac/i.test(platform);
}

/** "Ctrl+Shift+P" ou "⌘⇧P", conforme o sistema. */
export function getCommandPaletteShortcutLabel(): string {
  return formatShortcutKeys('Mod+Shift+P', isMacPlatform()).join(isMacPlatform() ? '' : '+');
}

function getCategoryLabel(category: string): string {
  const key = CATEGORY_LABEL_KEYS[category];
  return key ? t(key) : category;
}

function renderShortcut(shortcut: string | undefined): HTMLElement | null {
  if (!shortcut) return null;
  return createElement('span', { class: 'command-palette-shortcut', 'aria-hidden': 'true' },
    ...formatShortcutKeys(shortcut, isMacPlatform()).map((key) => createElement('kbd', {}, key)));
}

/** Título com as letras que casaram em <mark>. */
function renderHighlightedTitle(title: string, positions: number[]): HTMLElement {
  const element = createElement('span', { class: 'command-palette-title' });
  const marked = new Set(positions);
  let buffer = '';
  let isBufferMarked = false;
  const flush = () => {
    if (!buffer) return;
    element.append(isBufferMarked ? createElement('mark', {}, buffer) : document.createTextNode(buffer));
    buffer = '';
  };
  [...title].forEach((char, index) => {
    const isMarked = marked.has(index);
    if (isMarked !== isBufferMarked) flush();
    isBufferMarked = isMarked;
    buffer += char;
  });
  flush();
  return element;
}

/** Agrupa na ordem de exibição: sem busca, recentes e depois as categorias; com busca, pelo melhor resultado de cada grupo. */
function groupResults(results: CommandSearchResult<PaletteCommand>[], hasQuery: boolean): Array<{ group: string; items: CommandSearchResult<PaletteCommand>[] }> {
  const groups = new Map<string, CommandSearchResult<PaletteCommand>[]>();
  let recentCount = 0;
  for (const result of results.slice(0, MAX_RESULTS)) {
    const isShownAsRecent = !hasQuery && result.isRecent && recentCount < MAX_RECENT_SHOWN;
    if (isShownAsRecent) recentCount++;
    const group = isShownAsRecent ? RECENT_GROUP : result.command.category;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(result);
  }
  const entries = [...groups.entries()].map(([group, items]) => ({ group, items }));
  if (hasQuery) return entries; // o Map guarda a ordem do primeiro (melhor) resultado de cada grupo
  return entries.sort((a, b) => (a.group === RECENT_GROUP ? -1 : b.group === RECENT_GROUP ? 1 : getCategoryRank(a.group) - getCategoryRank(b.group)));
}

/** Abre a paleta (ou só foca o campo, se já estiver aberta). */
export async function openCommandPalette(initialQuery = ''): Promise<void> {
  if (openPalette) {
    openPalette.input.focus();
    return;
  }
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const listId = 'command-palette-list';
  const input = createElement('input', {
    type: 'text', class: 'command-palette-input', role: 'combobox', value: initialQuery,
    'aria-expanded': 'true', 'aria-controls': listId, 'aria-autocomplete': 'list', 'aria-haspopup': 'listbox',
    'aria-label': t('commandPalette.inputLabel'), placeholder: t('commandPalette.placeholder'),
    autocomplete: 'off', spellcheck: 'false', 'data-field': 'command-palette-search',
  });
  const list = createElement('div', { id: listId, class: 'command-palette-list', role: 'listbox', 'aria-label': t('commandPalette.listLabel') });
  const status = createElement('div', { class: 'command-palette-live', role: 'status', 'aria-live': 'polite' });
  const dialog = createElement('dialog', { class: 'command-palette', 'aria-label': t('commandPalette.title'), 'data-dialog': 'command-palette' },
    createElement('div', { class: 'command-palette-search' },
      createIcon('search', { size: 15 }), input, createElement('kbd', { class: 'command-palette-esc', 'aria-hidden': 'true' }, 'Esc')),
    list,
    createElement('div', { class: 'command-palette-footer', 'aria-hidden': 'true' },
      createElement('span', {}, createElement('kbd', {}, '↑'), createElement('kbd', {}, '↓'), ` ${t('commandPalette.footerMove')}`),
      createElement('span', {}, createElement('kbd', {}, 'Enter'), ` ${t('commandPalette.footerRun')}`),
      createElement('span', {}, createElement('kbd', {}, 'Esc'), ` ${t('commandPalette.footerClose')}`),
      createElement('span', { class: 'grow' }),
      createElement('span', {}, getCommandPaletteShortcutLabel()),
    ),
    status,
  );
  openPalette = { dialog, input };

  let commands: PaletteCommand[] = [];
  let recentIds: string[] = [];
  let visibleResults: CommandSearchResult<PaletteCommand>[] = [];
  let activeIndex = 0;
  let isRunning = false;

  const setActiveIndex = (index: number, { scroll = true } = {}) => {
    if (!visibleResults.length) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = (index + visibleResults.length) % visibleResults.length;
    list.querySelectorAll<HTMLElement>('[role="option"]').forEach((option) => {
      const isActive = Number(option.dataset.index) === activeIndex;
      option.classList.toggle('is-active', isActive);
      option.setAttribute('aria-selected', String(isActive));
      if (isActive) {
        input.setAttribute('aria-activedescendant', option.id);
        if (scroll) option.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const runResult = async (result: CommandSearchResult<PaletteCommand> | undefined) => {
    if (!result || isRunning) return;
    isRunning = true;
    void saveCommandPaletteRecentIds(addRecentCommandId(recentIds, result.command.id));
    // O "close" chega depois (tarefa própria) e devolve o foco: o comando roda só depois disso,
    // para o foco que ele escolher (campo de busca, grupo, URL) não ser desfeito.
    const closed = new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
    dialog.close();
    await closed;
    try {
      await result.command.run();
    } catch (error) {
      console.error('[WebHuttBr] comando da paleta falhou:', error);
    }
  };

  const renderResults = () => {
    const query = input.value;
    const hasQuery = !!query.trim();
    const groups = groupResults(searchCommands(commands, query, recentIds), hasQuery);
    visibleResults = groups.flatMap((group) => group.items);
    let index = 0;
    list.replaceChildren(...groups.map(({ group, items }) => {
      const labelId = `command-palette-group-${group.replace(/[^\w-]/g, '_')}`;
      return createElement('div', { class: 'command-palette-group', role: 'group', 'aria-labelledby': labelId },
        createElement('div', { class: 'command-palette-group-label', id: labelId, role: 'presentation' }, getCategoryLabel(group)),
        ...items.map((result) => {
          const optionIndex = index++;
          const { command } = result;
          return createElement('div', {
            id: `command-palette-option-${optionIndex}`, class: 'command-palette-option', role: 'option', 'aria-selected': 'false',
            'data-index': String(optionIndex), 'data-command-id': command.id,
            onmousemove: () => { if (activeIndex !== optionIndex) setActiveIndex(optionIndex, { scroll: false }); },
            // mousedown: o clique não tira o foco do campo.
            onmousedown: (e: Event) => e.preventDefault(),
            onclick: () => void runResult(result),
          },
            createElement('span', { class: 'command-palette-icon', 'aria-hidden': 'true' },
              command.icon ? createIcon(command.icon, { size: 14, tone: command.iconTone }) : null),
            renderHighlightedTitle(command.title, result.titlePositions),
            command.detail ? createElement('span', { class: 'command-palette-detail' }, command.detail) : null,
            renderShortcut(command.shortcut),
          );
        }),
      );
    }));
    if (!visibleResults.length) {
      list.append(createElement('div', { class: 'command-palette-empty', role: 'presentation' },
        hasQuery ? t('commandPalette.noResults', { query: query.trim() }) : t('commandPalette.loading')));
    }
    status.textContent = hasQuery ? t('commandPalette.resultCount', { count: visibleResults.length }) : '';
    setActiveIndex(0);
  };

  input.addEventListener('input', renderResults);
  dialog.addEventListener('keydown', (e) => {
    // Atalhos da página (Ctrl+K, Ctrl+S, Alt+L…) não valem com a paleta aberta.
    e.stopPropagation();
    if (isCommandPaletteShortcut(e)) {
      e.preventDefault();
      dialog.close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex(activeIndex + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault();
      setActiveIndex(Math.max(0, Math.min(visibleResults.length - 1, activeIndex + (e.key === 'PageDown' ? 8 : -8))));
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      void runResult(visibleResults[activeIndex]);
    } else if (e.key === 'Tab') {
      e.preventDefault(); // o foco fica no campo (a lista anda pelas setas)
    }
  });
  dialog.addEventListener('keyup', (e) => e.stopPropagation());
  // Clique no fundo escuro fecha.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    openPalette = undefined;
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  });

  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  input.select();
  renderResults();
  [commands, recentIds] = await Promise.all([getRegisteredCommands(), getCommandPaletteRecentIds()]);
  if (dialog.isConnected) renderResults();
}

/** Ctrl+Shift+P (⌘⇧P) em qualquer tela do painel; com outra janela aberta, não abre por cima. */
export function initCommandPalette(): void {
  document.addEventListener('keydown', (e) => {
    if (!isCommandPaletteShortcut(e) || openPalette) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    void openCommandPalette();
  }, true);
}
