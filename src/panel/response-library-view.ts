/**
 * Tela "Respostas" (biblioteca de respostas reutilizáveis): lista com busca por nome/etiqueta à
 * esquerda e o editor da entrada à direita (nome, etiquetas, status, headers e body no editor de
 * código). Salva sozinho (como o editor de regras) e mostra em quantas regras a entrada é usada.
 *
 * Também serve o editor de regras: lista em cache para o menu "Biblioteca" do body e o "Salvar na
 * biblioteca" (response-library-menu.ts).
 */
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  convertLibraryReferencesToCopies, countLibraryEntryUsage, createLibraryEntry, filterLibraryEntries, getLibraryEntryIdsUsedByRule,
  getLibraryEntryProblems, getResponseLibrary, LIBRARY_BODY_MAX_CHARS, parseLibraryTags, updateResponseLibrary,
} from '../shared/response-library';
import { getRules, STORAGE_KEYS, updateRules } from '../shared/storage';
import type { HeaderEntry, ResponseLibraryEntry, Rule } from '../shared/types';
import { renderCodeField } from './code-field';
import { registerCommandProvider, showPanelView } from './command-registry';
import { renderKeyValueTable } from './http-request-editor';
import { createPaneResizer } from './pane-resizer';

const AUTOSAVE_DELAY_MS = 500;

let entries: ResponseLibraryEntry[] = [];
let rules: Rule[] = [];
let selectedId: string | undefined;
let searchText = '';
/** Cópia em edição da entrada aberta (só vai para o storage quando válida). */
let draft: ResponseLibraryEntry | undefined;
let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
let isInitialized = false;
const changeListeners = new Set<() => void>();

function getViewRoot(): HTMLElement | null {
  return document.getElementById('library-view');
}

/** Entradas atuais (para o menu do editor de regra, que precisa da lista sem esperar o storage). */
export function getCachedLibraryEntries(): ResponseLibraryEntry[] {
  return entries;
}

/** Em quantas regras salvas a entrada é usada por referência. */
export function getLibraryEntryUsageCount(entryId: string): number {
  return countLibraryEntryUsage(rules).get(entryId) ?? 0;
}

/** Avisa quando a biblioteca ou as regras mudam (o editor de regra atualiza o selo "usada em N"). */
export function addLibraryChangeListener(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

// ───────────────────────────── ações ─────────────────────────────

/**
 * "Salvar na biblioteca": pede o nome e as etiquetas e cria a entrada com o body (e o status e os
 * headers, quando vierem). Devolve a entrada criada, ou undefined se o usuário cancelou.
 */
export async function saveBodyToLibrary(fields: { body: string; status?: number; headers?: HeaderEntry[] }): Promise<ResponseLibraryEntry | undefined> {
  if (fields.body.length > LIBRARY_BODY_MAX_CHARS) {
    showToast(t('library.bodyTooLarge', { max: Math.round(LIBRARY_BODY_MAX_CHARS / 1024) }), 'error');
    return undefined;
  }
  const name = await showPromptDialog({
    title: t('library.saveTitle'), label: t('library.nameLabel'), placeholder: t('library.namePlaceholder'), confirmLabel: t('library.saveConfirm'),
    validate: (value) => (value ? undefined : t('library.nameRequired')),
  });
  if (!name) return undefined;
  const tagsText = await showPromptDialog({
    title: t('library.saveTitle'), label: t('library.tagsLabel'), placeholder: t('library.tagsPlaceholder'), confirmLabel: t('library.saveConfirm'),
  });
  if (tagsText === undefined) return undefined;
  const headers = fields.headers?.filter((header) => header.name.trim()).map((header) => ({ name: header.name.trim(), value: header.value }));
  const entry = createLibraryEntry({ name, body: fields.body, tags: parseLibraryTags(tagsText), status: fields.status, headers });
  await updateResponseLibrary((current) => [...current, entry]);
  entries = [...entries.filter((item) => item.id !== entry.id), entry];
  showToast(t('library.saved', { name }));
  return entry;
}

/** Abre a tela Respostas com a entrada selecionada. */
export function openLibraryEntry(entryId?: string): void {
  if (entryId) selectEntry(entryId);
  showPanelView('library');
  renderLibraryView();
}

async function createNewEntry(): Promise<void> {
  const entry = createLibraryEntry({ name: t('library.newEntryName'), body: '{\n  \n}' });
  await updateResponseLibrary((current) => [...current, entry]);
  entries = [...entries, entry];
  searchText = '';
  selectEntry(entry.id);
  renderLibraryView();
  getViewRoot()?.querySelector<HTMLInputElement>('.library-name-input')?.select();
}

async function duplicateEntry(entry: ResponseLibraryEntry): Promise<void> {
  const copy = createLibraryEntry({ ...structuredClone(entry), id: undefined, createdAt: undefined, name: t('library.copyName', { name: entry.name }) });
  await updateResponseLibrary((current) => [...current, copy]);
  entries = [...entries, copy];
  selectEntry(copy.id);
  renderLibraryView();
}

/** Apaga a entrada; as regras que a usam por referência ficam com uma cópia do texto atual. */
async function deleteEntry(entry: ResponseLibraryEntry): Promise<void> {
  const usage = getLibraryEntryUsageCount(entry.id);
  const isConfirmed = await showConfirmDialog({
    title: t('library.deleteTitle'),
    message: usage ? t('library.deleteUsedMessage', { name: entry.name, count: usage }) : t('library.deleteMessage', { name: entry.name }),
    confirmLabel: t('editor.delete'), tone: 'danger',
  });
  if (!isConfirmed) return;
  clearTimeout(autosaveTimer);
  if (usage) await updateRules((current) => convertLibraryReferencesToCopies(current, entry));
  await updateResponseLibrary((current) => current.filter((item) => item.id !== entry.id));
  entries = entries.filter((item) => item.id !== entry.id);
  selectedId = undefined;
  draft = undefined;
  renderLibraryView();
  showToast(t('library.deleted', { name: entry.name }));
}

function selectEntry(entryId: string | undefined): void {
  flushLibraryAutosave();
  selectedId = entryId;
  const entry = entries.find((item) => item.id === entryId);
  draft = entry ? structuredClone(entry) : undefined;
}

/** Grava já a edição pendente (trocar de entrada ou de tela não perde o que foi digitado). */
export function flushLibraryAutosave(): void {
  if (autosaveTimer === undefined) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = undefined;
  void saveDraftEntry();
}

function getDraftProblems(entry: ResponseLibraryEntry): string[] {
  return getLibraryEntryProblems(entry).map((problem) => {
    switch (problem) {
      case 'name': return t('library.nameRequired');
      case 'nameTooLong': return t('library.nameTooLong');
      case 'bodyTooLarge': return t('library.bodyTooLarge', { max: Math.round(LIBRARY_BODY_MAX_CHARS / 1024) });
      case 'status': return t('library.statusInvalid');
      case 'header': return t('library.headerInvalid');
      default: return t('library.tagsInvalid');
    }
  });
}

async function saveDraftEntry(): Promise<void> {
  const current = draft;
  if (!current) return;
  const problems = getDraftProblems(current);
  updateEditorStatus(problems);
  if (problems.length) return;
  const saved: ResponseLibraryEntry = {
    ...current,
    name: current.name.trim(),
    headers: current.headers?.filter((header) => header.name.trim()).map((header) => ({ name: header.name.trim(), value: header.value })),
    updatedAt: Date.now(),
  };
  if (!saved.headers?.length) delete saved.headers;
  if (saved.status === undefined) delete saved.status;
  await updateResponseLibrary((list) => list.map((item) => (item.id === saved.id ? saved : item)));
  entries = entries.map((item) => (item.id === saved.id ? saved : item));
  renderLibraryList();
  const status = getViewRoot()?.querySelector('.library-autosave-status');
  if (status) status.textContent = t('library.autoSaved');
}

function scheduleDraftSave(): void {
  clearTimeout(autosaveTimer);
  const status = getViewRoot()?.querySelector('.library-autosave-status');
  if (status) status.textContent = t('library.saving');
  autosaveTimer = setTimeout(() => {
    autosaveTimer = undefined;
    void saveDraftEntry();
  }, AUTOSAVE_DELAY_MS);
}

function updateEditorStatus(problems: string[]): void {
  const box = getViewRoot()?.querySelector<HTMLElement>('.library-problems');
  if (!box) return;
  box.replaceChildren(...problems.map((problem) => createElement('div', {}, problem)));
  box.hidden = problems.length === 0;
}

// ───────────────────────────── desenho ─────────────────────────────

function renderEntryBadges(entry: ResponseLibraryEntry): HTMLElement {
  const usage = getLibraryEntryUsageCount(entry.id);
  return createElement('div', { class: 'row wrap library-entry-badges' },
    entry.status !== undefined ? createElement('span', { class: 'badge mono' }, String(entry.status)) : null,
    ...entry.tags.map((tag) => createElement('span', { class: 'badge library-tag' }, tag)),
    createElement('span', { class: 'small muted library-usage' }, t('library.usedIn', { count: usage })),
  );
}

function renderLibraryList(): void {
  const list = getViewRoot()?.querySelector<HTMLElement>('.library-list');
  if (!list) return;
  const focusedId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-library-entry]')?.dataset.libraryEntry;
  const visible = filterLibraryEntries(entries, searchText);
  list.replaceChildren(
    ...(entries.length === 0 ? [createElement('div', { class: 'empty' }, t('library.empty'))] : []),
    ...(entries.length > 0 && visible.length === 0 ? [createElement('div', { class: 'empty' }, t('library.noResults'))] : []),
    ...visible.map((entry) => createElement('button', {
      type: 'button', class: `library-entry${entry.id === selectedId ? ' selected' : ''}`, 'data-library-entry': entry.id,
      'aria-current': entry.id === selectedId ? 'true' : 'false',
      onclick: () => {
        selectEntry(entry.id);
        renderLibraryView();
      },
    },
    createElement('span', { class: 'library-entry-name' }, entry.name),
    renderEntryBadges(entry))),
  );
  if (focusedId) list.querySelector<HTMLElement>(`[data-library-entry="${CSS.escape(focusedId)}"]`)?.focus();
}

function renderUsageDetails(entry: ResponseLibraryEntry): HTMLElement {
  const users = rules.filter((rule) => getLibraryEntryIdsUsedByRule(rule).includes(entry.id));
  return createElement('div', { class: 'help library-usage-detail', 'data-library-usage': String(users.length) },
    users.length === 0
      ? t('library.usedInNone')
      : `${t('library.usedIn', { count: users.length })}: ${users.slice(0, 6).map((rule) => rule.name || rule.match.url).join(', ')}${users.length > 6 ? '…' : ''}`,
  );
}

function renderLibraryEditor(): HTMLElement {
  const entry = draft;
  if (!entry) {
    return createElement('div', { class: 'empty' },
      createElement('p', {}, t('library.emptyEditor')),
      createElement('p', { class: 'small' }, t('library.emptyEditorTip')),
    );
  }
  entry.headers ??= [];
  const headers = entry.headers;
  const field = (label: string, input: HTMLElement, help?: string) =>
    createElement('label', { class: 'field' }, label, input, help ? createElement('span', { class: 'help' }, help) : null);
  const codeField = renderCodeField({
    name: 'library-body', language: 'auto', value: entry.body, minLines: 14, maxLines: 40, hasTemplateCompletions: true,
    ariaLabel: t('library.bodyLabel'), placeholder: t('editor.bodyReplacePlaceholder'),
    onChange: (value) => { entry.body = value; scheduleDraftSave(); },
  });
  return createElement('div', { class: 'editor library-editor' },
    createElement('div', { class: 'card stack' },
      createElement('div', { class: 'grid-2' },
        field(t('library.nameLabel'), createElement('input', {
          type: 'text', class: 'library-name-input', value: entry.name, maxlength: 120,
          oninput: (e: Event) => { entry.name = (e.target as HTMLInputElement).value; scheduleDraftSave(); },
        })),
        field(t('library.tagsLabel'), createElement('input', {
          type: 'text', class: 'library-tags-input', value: entry.tags.join(', '), placeholder: t('library.tagsPlaceholder'),
          oninput: (e: Event) => { entry.tags = parseLibraryTags((e.target as HTMLInputElement).value); scheduleDraftSave(); },
        })),
      ),
      field(t('library.statusLabel'), createElement('input', {
        type: 'number', class: 'library-status-input', min: 100, max: 599, value: entry.status ?? '', placeholder: t('library.statusPlaceholder'),
        oninput: (e: Event) => {
          const value = (e.target as HTMLInputElement).value.trim();
          entry.status = value === '' ? undefined : Number(value);
          scheduleDraftSave();
        },
      }), t('library.statusHelp')),
      renderUsageDetails(entry),
    ),
    createElement('div', { class: 'card stack' },
      createElement('h3', {}, t('library.headersTitle')),
      createElement('div', { class: 'help' }, t('library.headersHelp')),
      renderKeyValueTable(headers, 'library-headers', { name: 'Content-Type', value: 'application/json' }, scheduleDraftSave, () => {
        scheduleDraftSave();
        renderLibraryView();
      }),
    ),
    createElement('div', { class: 'card stack' },
      createElement('h3', {}, t('library.bodyLabel')),
      codeField.element,
    ),
    createElement('div', { class: 'small status-error library-problems', role: 'alert', hidden: true }),
    createElement('div', { class: 'sticky-actions editor-actions' },
      createElement('button', { type: 'button', class: 'btn', onclick: () => void duplicateEntry(entry) }, createIcon('copy'), ` ${t('editor.duplicate')}`),
      createElement('span', { class: 'small muted autosave-status library-autosave-status', 'aria-live': 'polite' }, t('editor.autoSaveHint')),
      createElement('div', { class: 'grow' }),
      createElement('button', { type: 'button', class: 'btn btn-danger', onclick: () => void deleteEntry(entry) }, createIcon('trash'), ` ${t('editor.delete')}`),
    ),
  );
}

function renderLibraryView(): void {
  const root = getViewRoot();
  if (!root) return;
  let aside = root.querySelector<HTMLElement>(':scope > aside');
  if (!aside) {
    // Monta a coluna uma vez (o divisor e a busca não são recriados a cada desenho).
    const search = createElement('input', {
      type: 'search', class: 'library-search', placeholder: t('library.searchPlaceholder'), 'aria-label': t('library.searchPlaceholder'),
      oninput: (e: Event) => { searchText = (e.target as HTMLInputElement).value; renderLibraryList(); },
    });
    aside = createElement('aside', {},
      createElement('div', { class: 'filters stack' },
        createElement('div', { class: 'sidebar-actions' },
          createElement('div', { class: 'search-field grow' }, search, createElement('span', { class: 'search-field-icon' }, createIcon('search'))),
          createElement('button', { type: 'button', class: 'btn btn-primary library-new', onclick: () => void createNewEntry() },
            createIcon('plus'), ` ${t('library.newEntry')}`),
        ),
        createElement('div', { class: 'help sidebar-help' }, t('library.sidebarHelp')),
      ),
      createElement('div', { class: 'library-list', role: 'list' }),
    );
    const pane = aside;
    aside.append(createPaneResizer({
      paneId: 'libraryList', container: root, getPane: () => pane, cssVariable: '--sidebar-width', edge: 'end', labelKey: 'paneResizer.library',
    }));
    root.replaceChildren(aside, createElement('main', { class: 'library-main' }));
  }
  const search = aside.querySelector<HTMLInputElement>('.library-search');
  if (search && search.value !== searchText) search.value = searchText;
  renderLibraryList();
  root.querySelector('.library-main')?.replaceChildren(renderLibraryEditor());
}

// ───────────────────────────── início ─────────────────────────────

async function reloadLibraryData(): Promise<void> {
  [entries, rules] = await Promise.all([getResponseLibrary(), getRules()]);
  // Entrada aberta apagada em outra janela: fecha o editor.
  if (selectedId && !entries.some((entry) => entry.id === selectedId)) {
    selectedId = undefined;
    draft = undefined;
  }
}

/** Liga a tela (uma vez): carrega os dados, acompanha o storage e registra os comandos da paleta. */
export async function initResponseLibraryView(): Promise<void> {
  if (isInitialized) return;
  isInitialized = true;
  await reloadLibraryData();
  renderLibraryView();
  // O editor de regra pode ter desenhado antes da biblioteca carregar: avisa para ele se atualizar.
  changeListeners.forEach((listener) => listener());
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.responseLibrary in changes || STORAGE_KEYS.rules in changes)) return;
    void reloadLibraryData().then(() => {
      // Editando agora: só atualiza a lista (o editor não perde o cursor); senão redesenha tudo.
      if (autosaveTimer !== undefined || getViewRoot()?.contains(document.activeElement)) renderLibraryList();
      else {
        const entry = entries.find((item) => item.id === selectedId);
        draft = entry ? structuredClone(entry) : undefined;
        renderLibraryView();
      }
      changeListeners.forEach((listener) => listener());
    });
  });
  registerCommandProvider('response-library', () => [
    {
      id: 'library.open', category: 'navigate', icon: 'library-big', title: t('commandPalette.openLibrary'),
      keywords: ['library', 'biblioteca', 'respostas', 'responses', 'mock'],
      run: () => openLibraryEntry(),
    },
    {
      id: 'library.new', category: 'rules', icon: 'plus', title: t('commandPalette.newLibraryEntry'),
      keywords: ['library', 'biblioteca', 'resposta', 'response', 'nova', 'new'],
      run: async () => {
        showPanelView('library');
        await createNewEntry();
      },
    },
  ]);
}
