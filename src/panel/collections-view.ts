/**
 * Aba Coleções: requisições salvas fora das regras, no estilo do Postman. Lista de coleções à
 * esquerda (cartões como os grupos de regras), editor à direita com o mesmo card de requisição
 * (método, URL, Params, Headers, Body, Enviar e a resposta). Salva sozinho a cada alteração.
 */
import {
  buildApiCollectionsExport, buildRulePartialFromSavedRequest, convertImportedDataToApiCollections, createSavedRequest,
  isApiCollectionsExport,
} from '../shared/api-collections';
import { CurlParseError, buildCurlCommand, parseCurlCommand } from '../shared/curl-parser';
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, downloadJsonFile, getElementById, showToast, truncateText } from '../shared/dom';
import { focusElementByKey, getFocusedElementKey, makeElementKeyboardClickable, moveFocusBetweenItems } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t } from '../shared/i18n';
import { maskCurlRequest } from '../shared/sensitive-data';
import { STORAGE_KEYS, createApiCollection, getApiCollections, updateApiCollections } from '../shared/storage';
import type { ApiCollection, CurlExecutionResult, Rule, SavedRequest } from '../shared/types';
import {
  HTTP_METHODS, executeCurlRequest, getRequestPartTabs, isHttpUrl, renderRequestPartContent, renderResponsePartContent,
  renderResponseSummary, renderTabs, type RequestPartTab, type ResponsePartTab,
} from './http-request-editor';
import { openEnvironmentCompareDialog } from './environment-compare-dialog';
import { limitKvScrollAreas, restoreKvScrollPositions, saveKvScrollPositions } from './kv-scroll';
import { getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';
import { createCopyAsButton } from './copy-as-menu';
import { registerCommandProvider, showPanelView, type PaletteCommand } from './command-registry';
import {
  exportCollectionAsInsomnia, exportCollectionAsPostman, importExternalCollectionData, openCollectionVariablesDialog, renderSavedRequestFolder,
  resolveSavedRequestForSending,
} from './collection-formats-actions';

export interface CollectionsViewOptions {
  /** Abre o editor de regra com uma regra nova já preenchida (como a Escuta). */
  onCreateRule: (partial: Partial<Rule>) => void;
}

/** Estado visual por requisição salva (não vai para o storage). */
interface SavedRequestUiState {
  requestTab: RequestPartTab;
  responseTab: ResponsePartTab;
  isSending: boolean;
  isImportOpen: boolean;
  result?: CurlExecutionResult;
}

/** Espera entre a última alteração e a gravação. */
const AUTO_SAVE_DELAY_MS = 500;

let options: CollectionsViewOptions;
let collections: ApiCollection[] = [];
let selectedRequestId: string | undefined;
const collapsedCollectionIds = new Set<string>();
let openMenuCollectionId: string | undefined;
const uiStateByRequestId = new Map<string, SavedRequestUiState>();
/** Coleções alteradas no editor e ainda não gravadas. */
const dirtyCollectionIds = new Set<string>();
let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
/** O que esta aba gravou por último: o storage.onChanged disso não redesenha o editor (perderia o foco). */
let lastWrittenSignature: string | undefined;

const listContainer = () => getElementById('collection-list');
const editorContainer = () => getElementById('collection-editor');

function getUiState(requestId: string): SavedRequestUiState {
  let state = uiStateByRequestId.get(requestId);
  if (!state) {
    state = { requestTab: 'params', responseTab: 'body', isSending: false, isImportOpen: false };
    uiStateByRequestId.set(requestId, state);
  }
  return state;
}

function findSelected(): { collection: ApiCollection; saved: SavedRequest } | undefined {
  for (const collection of collections) {
    const saved = collection.requests.find((request) => request.id === selectedRequestId);
    if (saved) return { collection, saved };
  }
  return undefined;
}

// ───────────────────────────── gravação ─────────────────────────────

function setAutoSaveStatus(text: string): void {
  const status = document.getElementById('collection-autosave-status');
  if (status) status.textContent = text;
}

/** Grava as coleções alteradas no editor (só elas: outra aba pode ter mudado as demais). */
async function saveDirtyCollections(): Promise<void> {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = undefined;
  if (dirtyCollectionIds.size === 0) return;
  const edited = new Map(collections.filter((c) => dirtyCollectionIds.has(c.id)).map((c) => [c.id, structuredClone(c)]));
  dirtyCollectionIds.clear();
  const written = await updateApiCollections((current) => current.map((collection) => edited.get(collection.id) ?? collection));
  lastWrittenSignature = JSON.stringify(written);
  setAutoSaveStatus(t('collections.autoSaved'));
}

function markCollectionDirty(collectionId: string): void {
  dirtyCollectionIds.add(collectionId);
  setAutoSaveStatus(t('collections.autoSaving'));
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => void saveDirtyCollections(), AUTO_SAVE_DELAY_MS);
}

/** Alteração estrutural (nova coleção, excluir, mover): grava já, sob a trava. */
async function changeCollections(change: (current: ApiCollection[]) => ApiCollection[]): Promise<void> {
  await saveDirtyCollections();
  collections = await updateApiCollections(change);
  lastWrittenSignature = JSON.stringify(collections);
  renderCollectionsView();
}

/** Mudou no storage (outra aba, "Salvar na coleção…", importação): recarrega, mantendo o que está em edição. */
async function refreshCollectionsFromStorage(): Promise<void> {
  const stored = await getApiCollections();
  if (JSON.stringify(stored) === lastWrittenSignature) return;
  const editing = new Map(collections.filter((c) => dirtyCollectionIds.has(c.id)).map((c) => [c.id, c]));
  collections = stored.map((collection) => editing.get(collection.id) ?? collection);
  if (selectedRequestId && !findSelected()) selectedRequestId = undefined;
  renderCollectionsView();
}

// ───────────────────────────── lista ─────────────────────────────

function selectSavedRequest(requestId: string): void {
  selectedRequestId = requestId;
  renderCollectionsView();
}

async function createCollectionFromPrompt(): Promise<void> {
  const name = await showPromptDialog({
    title: t('dialog.newCollectionTitle'), label: t('collections.newCollectionPrompt'), defaultValue: t('collections.defaultName'),
    confirmLabel: t('dialog.createCollection'),
  });
  if (!name) return;
  const collection = createApiCollection(name);
  await changeCollections((current) => [...current, collection]);
}

async function addRequestToCollection(collectionId: string): Promise<void> {
  const saved = createSavedRequest(t('collections.newRequestName'), { url: '', method: 'GET', headers: [] });
  collapsedCollectionIds.delete(collectionId);
  selectedRequestId = saved.id;
  await changeCollections((current) => current.map((c) => (c.id === collectionId ? { ...c, requests: [...c.requests, saved] } : c)));
  editorContainer().querySelector<HTMLInputElement>('.pm-url')?.focus();
}

async function renameCollection(collection: ApiCollection): Promise<void> {
  const name = await showPromptDialog({
    title: t('dialog.renameCollectionTitle'), label: t('collections.renamePrompt'), defaultValue: collection.name, confirmLabel: t('dialog.rename'),
  });
  if (!name || name === collection.name) return;
  await changeCollections((current) => current.map((c) => (c.id === collection.id ? { ...c, name } : c)));
}

async function deleteCollection(collection: ApiCollection): Promise<void> {
  if (!await showConfirmDialog({
    title: t('dialog.deleteCollectionTitle'), message: t('collections.confirmDelete', { name: collection.name, count: collection.requests.length }),
    confirmLabel: t('dialog.delete'), tone: 'danger',
  })) return;
  if (collection.requests.some((r) => r.id === selectedRequestId)) selectedRequestId = undefined;
  dirtyCollectionIds.delete(collection.id);
  await changeCollections((current) => current.filter((c) => c.id !== collection.id));
}

async function deleteSavedRequest(collectionId: string, saved: SavedRequest): Promise<void> {
  if (!await showConfirmDialog({
    title: t('dialog.deleteRequestTitle'), message: t('collections.confirmDeleteRequest', { name: saved.name }), confirmLabel: t('dialog.delete'), tone: 'danger',
  })) return;
  if (saved.id === selectedRequestId) selectedRequestId = undefined;
  await changeCollections((current) => current.map((c) => (c.id === collectionId ? { ...c, requests: c.requests.filter((r) => r.id !== saved.id) } : c)));
}

async function duplicateSavedRequest(collectionId: string, saved: SavedRequest): Promise<void> {
  const copy = createSavedRequest(t('panel.copyName', { name: saved.name }), saved.request);
  selectedRequestId = copy.id;
  await changeCollections((current) => current.map((c) => {
    if (c.id !== collectionId) return c;
    const index = c.requests.findIndex((r) => r.id === saved.id);
    const requests = [...c.requests];
    requests.splice(index + 1, 0, copy);
    return { ...c, requests };
  }));
}

async function moveSavedRequest(fromCollectionId: string, toCollectionId: string, saved: SavedRequest): Promise<void> {
  if (fromCollectionId === toCollectionId) return;
  await changeCollections((current) => current.map((c) => {
    if (c.id === fromCollectionId) return { ...c, requests: c.requests.filter((r) => r.id !== saved.id) };
    if (c.id === toCollectionId) return { ...c, requests: [...c.requests, saved] };
    return c;
  }));
}

/** Baixa uma coleção (ou todas) no formato próprio; com a máscara LGPD, os dados sensíveis saem mascarados. */
function exportCollections(collection?: ApiCollection): void {
  const exported = collection ? [collection] : collections;
  if (exported.length === 0) {
    showToast(t('collections.exportEmpty'), 'error');
    return;
  }
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  const date = new Date().toISOString().slice(0, 10);
  const namePart = collection ? collection.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'colecao' : 'todas';
  downloadJsonFile(buildApiCollectionsExport(exported, isMaskEnabled), `webhuttbr-colecao-${namePart}-${date}.json`);
  const requestCount = exported.reduce((total, c) => total + c.requests.length, 0);
  showToast(t('collections.exported', { count: requestCount }) + (isMaskEnabled && requestCount > 0 ? getMaskedToastSuffix() : ''));
}

/** Importa o formato próprio, uma coleção do Postman (v2.0/v2.1) ou uma exportação do Insomnia (v4): tudo entra como coleção. */
export async function importCollectionsFromFile(file: File): Promise<void> {
  try {
    const data = JSON.parse(await file.text()) as unknown;
    let imported: ApiCollection[];
    let skippedCount = 0;
    if (isApiCollectionsExport(data)) {
      ({ collections: imported, skippedCount } = convertImportedDataToApiCollections(data));
    } else if (await importExternalCollectionData(data, (result) => changeCollections((current) => [...current, ...result]))) {
      // Postman/Insomnia: pastas, variáveis e o relatório do que ficou de fora (collection-formats-actions.ts).
      return;
    } else {
      throw new Error(t('collections.importNotCollection'));
    }
    if (imported.length === 0) throw new Error(t('collections.importEmpty'));
    await changeCollections((current) => [...current, ...imported]);
    const requestCount = imported.reduce((total, c) => total + c.requests.length, 0);
    showToast(t('collections.imported', { collections: imported.length, requests: requestCount })
      + (skippedCount ? ` ${t('collections.importSkipped', { count: skippedCount })}` : ''), skippedCount ? 'error' : 'ok');
  } catch (error) {
    showToast(t('panel.importFailed', { error: (error as Error).message }), 'error');
  }
}

/** Elemento da lista que recebe o foco no próximo redesenho (1º item do menu, ou o "⋯" ao fechar). */
let pendingListFocusKey: string | undefined;

function closeCollectionMenu(): void {
  if (openMenuCollectionId === undefined) return;
  if (document.activeElement?.closest('.group-menu')) pendingListFocusKey = `collection-menu:${openMenuCollectionId}`;
  openMenuCollectionId = undefined;
  renderCollectionList();
}

function renderCollectionMenu(collection: ApiCollection): HTMLElement {
  const runMenuAction = (action: () => void) => (e: Event) => {
    e.stopPropagation();
    openMenuCollectionId = undefined;
    pendingListFocusKey = `collection-menu:${collection.id}`;
    renderCollectionList();
    action();
  };
  return createElement('div', {
    class: 'group-menu', role: 'menu', 'aria-label': t('panel.groupMoreActions'),
    onclick: (e: Event) => e.stopPropagation(),
    onkeydown: (e: Event) => moveFocusBetweenItems(e.currentTarget as HTMLElement, '[role="menuitem"]', e as KeyboardEvent),
  },
    createElement('button', {
      role: 'menuitem', 'data-focus-key': `collection-menu-item:${collection.id}`, onclick: runMenuAction(() => void renameCollection(collection)),
    }, createIcon('pencil'), t('collections.rename')),
    createElement('button', { role: 'menuitem', onclick: runMenuAction(() => exportCollections(collection)) },
      createIcon('upload', { tone: 'outgoing' }), t('collections.export')),
    createElement('button', { role: 'menuitem', 'data-action': 'collection-variables', onclick: runMenuAction(() => openCollectionVariablesDialog(collection, changeCollections)) },
      createIcon('braces', { tone: 'ref' }), collection.variables?.length ? `${t('collectionFormats.variables')} (${collection.variables.length})` : t('collectionFormats.variables')),
    createElement('button', { role: 'menuitem', 'data-action': 'export-postman', onclick: runMenuAction(() => exportCollectionAsPostman(collection)) },
      createIcon('upload', { tone: 'outgoing' }), t('collectionFormats.exportPostman')),
    createElement('button', { role: 'menuitem', 'data-action': 'export-insomnia', onclick: runMenuAction(() => exportCollectionAsInsomnia(collection)) },
      createIcon('upload', { tone: 'outgoing' }), t('collectionFormats.exportInsomnia')),
    createElement('hr'),
    createElement('button', { role: 'menuitem', class: 'is-danger', onclick: runMenuAction(() => void deleteCollection(collection)) }, createIcon('trash'), t('collections.delete')),
  );
}

function renderCollectionHeader(collection: ApiCollection, isCollapsed: boolean): HTMLElement {
  const stop = (e: Event) => e.stopPropagation();
  const isMenuOpen = openMenuCollectionId === collection.id;
  const folderIcon = createIcon('folder', { tone: 'ref' });
  folderIcon.classList.add('group-folder');
  return createElement('div', {
    class: `group-header ${isMenuOpen ? 'menu-open' : ''}`,
    title: t('panel.groupToggleCollapse'),
    onclick: () => {
      if (collapsedCollectionIds.has(collection.id)) collapsedCollectionIds.delete(collection.id);
      else collapsedCollectionIds.add(collection.id);
      renderCollectionList();
    },
  },
    createElement('button', {
      class: 'caret', 'aria-label': t('panel.groupToggleCollapseNamed', { group: collection.name }),
      'aria-expanded': String(!isCollapsed), 'data-focus-key': `collection-caret:${collection.id}`,
    },
      createIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 12 })),
    createElement('span', { class: 'group-name grow' }, folderIcon, createElement('span', { class: 'group-name-text' }, collection.name)),
    createElement('span', { class: 'group-count' }, String(collection.requests.length)),
    createElement('button', {
      class: 'group-add', title: t('collections.newRequest'), 'aria-label': t('collections.newRequest'), 'data-action': 'add-request',
      onclick: (e: Event) => { stop(e); void addRequestToCollection(collection.id); },
    }, '+'),
    createElement('button', {
      class: 'icon-button group-menu-button', title: t('panel.groupMoreActions'), 'aria-label': t('panel.groupMoreActions'),
      'aria-haspopup': 'menu', 'aria-expanded': String(isMenuOpen), 'data-focus-key': `collection-menu:${collection.id}`,
      onclick: (e: Event) => {
        stop(e);
        openMenuCollectionId = isMenuOpen ? undefined : collection.id;
        pendingListFocusKey = isMenuOpen ? `collection-menu:${collection.id}` : `collection-menu-item:${collection.id}`;
        renderCollectionList();
      },
    }, createIcon('ellipsis')),
    isMenuOpen && renderCollectionMenu(collection),
  );
}

function renderSavedRequestRow(saved: SavedRequest): HTMLElement {
  const method = saved.request.method || 'GET';
  return makeElementKeyboardClickable(createElement('div', {
    class: `rule-row collection-request-row ${saved.id === selectedRequestId ? 'selected' : ''}`,
    'data-request-id': saved.id, 'data-focus-key': `request:${saved.id}`,
    'aria-current': saved.id === selectedRequestId ? 'true' : undefined,
    onclick: () => selectSavedRequest(saved.id),
  },
    createElement('div', { class: 'rule-body' },
      createElement('div', { class: 'rule-title' }, renderSavedRequestFolder(saved), saved.name),
      createElement('div', { class: 'rule-url', title: saved.request.url },
        createElement('span', { class: `rule-method method-${method.toLowerCase()}` }, method),
        ` ${truncateText(saved.request.url || t('collections.noUrl'), 90)}`),
    ),
  ));
}

function isSavedRequestMatchingSearch(saved: SavedRequest, search: string): boolean {
  const text = `${saved.folder?.join(' ') ?? ''} ${saved.name} ${saved.request.method} ${saved.request.url}`.toLowerCase();
  return text.includes(search.toLowerCase());
}

function renderCollectionList(): void {
  const list = listContainer();
  const search = getElementById<HTMLInputElement>('collection-search').value.trim();
  // O redesenho troca os elementos: o foco (teclado) volta para o equivalente na lista nova.
  const focusKey = pendingListFocusKey ?? getFocusedElementKey(list);
  pendingListFocusKey = undefined;
  list.replaceChildren();
  if (collections.length === 0) {
    list.append(createElement('div', { class: 'empty' }, t('collections.empty')));
    return;
  }
  let visibleCount = 0;
  for (const collection of collections) {
    const requests = search
      ? collection.requests.filter((saved) => isSavedRequestMatchingSearch(saved, search) || collection.name.toLowerCase().includes(search.toLowerCase()))
      : collection.requests;
    if (search && requests.length === 0) continue;
    visibleCount += requests.length;
    const isCollapsed = collapsedCollectionIds.has(collection.id) && !search;
    const card = createElement('div', { class: `group-card collection-card ${isCollapsed ? 'is-collapsed' : ''}`, 'data-collection-id': collection.id },
      renderCollectionHeader(collection, isCollapsed));
    if (!isCollapsed) {
      card.append(createElement('div', { class: 'group-rules' },
        requests.length === 0 && createElement('div', { class: 'group-empty' }, t('collections.collectionEmpty')),
        ...requests.map(renderSavedRequestRow),
      ));
    }
    list.append(card);
  }
  if (search && visibleCount === 0) list.append(createElement('div', { class: 'empty' }, t('collections.noResults')));
  focusElementByKey(list, focusKey);
}

// ───────────────────────────── editor ─────────────────────────────

function renderEmptyCollectionEditor(): void {
  editorContainer().replaceChildren(
    createElement('div', { class: 'empty' },
      createElement('p', {}, t('collections.emptyEditor')),
      createElement('p', { class: 'small' }, t('collections.emptyEditorTip')),
    ),
  );
}

async function sendSavedRequest(saved: SavedRequest, state: SavedRequestUiState, redraw: () => void): Promise<void> {
  // Variáveis da coleção ({{vars.x}}) e do ambiente ativo ({{env.x}}) trocadas antes de enviar.
  const request = await resolveSavedRequestForSending(saved, collections.find((c) => c.requests.includes(saved)));
  if (!isHttpUrl(request.url)) {
    showToast(t('request.sendNeedsUrl'), 'error');
    return;
  }
  state.isSending = true;
  redraw();
  try {
    state.result = await executeCurlRequest(request);
  } finally {
    state.isSending = false;
    redraw();
  }
}

function createRuleFromSavedRequest(saved: SavedRequest, state: SavedRequestUiState): void {
  if (!isHttpUrl(saved.request.url)) {
    showToast(t('request.sendNeedsUrl'), 'error');
    return;
  }
  const partial = buildRulePartialFromSavedRequest(saved.request, state.result);
  options.onCreateRule({ ...partial, name: saved.name || partial.name });
}

function renderCurlImport(saved: SavedRequest, state: SavedRequestUiState, commitChange: () => void, redraw: () => void): HTMLElement {
  const textarea = createElement('textarea', { rows: 6, spellcheck: 'false', placeholder: t('request.curlPlaceholder') });
  setTimeout(() => textarea.focus(), 0);
  const applyCurl = () => {
    try {
      saved.request = parseCurlCommand(textarea.value);
    } catch (error) {
      showToast(error instanceof CurlParseError ? error.message : t('request.curlInvalid', { error: (error as Error).message }), 'error');
      return;
    }
    state.isImportOpen = false;
    state.result = undefined;
    state.requestTab = saved.request.body !== undefined ? 'body' : 'headers';
    commitChange();
    showToast(t('request.curlApplied', { method: saved.request.method, url: saved.request.url }));
  };
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) applyCurl();
  });
  return createElement('div', { class: 'stack pm-import' },
    createElement('div', { class: 'help' }, t('request.curlHelp')),
    textarea,
    createElement('div', { class: 'row' },
      createElement('button', { class: 'btn btn-primary', onclick: applyCurl }, t('panel.import')),
      createElement('button', { class: 'btn', onclick: () => { state.isImportOpen = false; redraw(); } }, t('common.cancel')),
    ),
  );
}

function renderSavedRequestResponse(saved: SavedRequest, state: SavedRequestUiState, redraw: () => void): HTMLElement {
  const result = state.result;
  if (state.isSending) return createElement('div', { class: 'pm-response muted' }, t('request.sending'));
  if (!result) return createElement('div', { class: 'pm-response pm-response-empty muted small' }, t('collections.responseEmpty'));
  if (!result.ok) {
    return createElement('div', { class: 'pm-response status-error' }, t('request.sendFailed', { error: result.error ?? t('request.unknownError') }));
  }
  return createElement('div', { class: 'pm-response stack collection-response' },
    createElement('div', { class: 'row wrap' },
      ...renderResponseSummary(result),
      createElement('div', { class: 'grow' }),
      createElement('button', {
        class: 'btn btn-primary', title: t('collections.createRuleTitle'), 'data-action': 'create-rule-from-request',
        onclick: () => createRuleFromSavedRequest(saved, state),
      }, createIcon('wand', { tone: 'outgoing' }), ` ${t('collections.createRule')}`),
    ),
    renderTabs<ResponsePartTab>(
      [{ value: 'body', label: 'Body' }, { value: 'headers', label: `Headers (${result.headers.length})` }],
      state.responseTab,
      (tab) => { state.responseTab = tab; redraw(); },
    ),
    result.isTruncated && createElement('div', { class: 'status-warn small' }, t('collections.truncatedNotice')),
    renderResponsePartContent(result, state.responseTab),
  );
}

function renderCollectionEditor(): void {
  const container = editorContainer();
  const selected = findSelected();
  if (!selected) {
    renderEmptyCollectionEditor();
    return;
  }
  const { collection, saved } = selected;
  const request = saved.request;
  const state = getUiState(saved.id);
  const redraw = () => {
    const scrollTop = container.scrollTop;
    const scrollPositions = saveKvScrollPositions(container);
    renderCollectionEditor();
    restoreKvScrollPositions(container, scrollPositions);
    container.scrollTop = scrollTop;
  };
  const onValueChanged = () => markCollectionDirty(collection.id);
  const commitChange = () => {
    markCollectionDirty(collection.id);
    renderCollectionList();
    redraw();
  };

  const header = createElement('div', { class: 'editor-title-bar' },
    createElement('input', {
      type: 'text', class: 'editor-title-input', value: saved.name, placeholder: t('collections.requestNamePlaceholder'),
      'data-field': 'saved-request-name',
      oninput: (e: Event) => { saved.name = (e.target as HTMLInputElement).value; onValueChanged(); },
      onchange: () => renderCollectionList(),
    }),
    createElement('label', { class: 'field collection-move-field' },
      createElement('select', {
        title: t('collections.moveTitle'),
        onchange: (e: Event) => void moveSavedRequest(collection.id, (e.target as HTMLSelectElement).value, saved),
      }, ...collections.map((c) => createElement('option', { value: c.id, selected: c.id === collection.id }, c.name))),
    ),
  );

  const bar = createElement('div', { class: 'pm-bar' },
    createElement('select', {
      class: `pm-method method-${request.method.toLowerCase()}`,
      onchange: (e: Event) => { request.method = (e.target as HTMLSelectElement).value; commitChange(); },
    }, ...HTTP_METHODS.map((m) => createElement('option', { value: m, selected: m === request.method }, m))),
    createElement('input', {
      type: 'text', class: 'pm-url mono', value: request.url, spellcheck: 'false', placeholder: t('request.urlPlaceholder'),
      oninput: (e: Event) => { request.url = (e.target as HTMLInputElement).value.trim(); onValueChanged(); },
      // Só a lista: redesenhar o editor aqui trocaria o botão Enviar no meio do clique (o blur vem antes).
      onchange: () => renderCollectionList(),
      onkeydown: (e: Event) => {
        if ((e as KeyboardEvent).key === 'Enter') void sendSavedRequest(saved, state, redraw);
      },
    }),
    createElement('button', {
      class: 'btn btn-primary pm-send', disabled: state.isSending, 'data-shortcut': 'send-saved-request', title: t('request.sendTitle'),
      onclick: () => void sendSavedRequest(saved, state, redraw),
    }, createIcon(state.isSending ? 'reload' : 'send'), ` ${state.isSending ? t('request.sending') : t('request.send')}`),
    createElement('button', {
      class: `btn ${state.isImportOpen ? 'active' : ''}`, title: t('request.importCurlTitle'),
      onclick: () => { state.isImportOpen = !state.isImportOpen; redraw(); },
    }, createIcon('clipboard-paste', { tone: 'incoming' }), createElement('span', { class: 'pm-bar-label' }, t('request.importCurl'))),
    createElement('button', {
      class: 'btn btn-icon', title: t('request.copyCurl'),
      onclick: async () => {
        const isMaskEnabled = isSensitiveDataMaskEnabled();
        await navigator.clipboard.writeText(buildCurlCommand(isMaskEnabled ? maskCurlRequest(request) : request));
        showToast(t('request.curlCopied') + (isMaskEnabled ? getMaskedToastSuffix() : ''));
      },
    }, createIcon('copy')),
    createCopyAsButton(() => request, { isIconOnly: true }),
  );

  const requestCard = createElement('div', { class: 'card stack' },
    createElement('div', { class: 'editor-card-head' },
      createElement('h3', {}, t('request.title')),
      createElement('span', { class: 'muted small' }, collection.name),
    ),
    bar,
    state.isImportOpen ? renderCurlImport(saved, state, commitChange, redraw) : null,
    renderTabs(getRequestPartTabs(request), state.requestTab, (tab) => { state.requestTab = tab; redraw(); }),
    renderRequestPartContent(request, state.requestTab, { commitChange, onValueChanged, onUrlChanged: () => renderCollectionList() }),
    renderSavedRequestResponse(saved, state, redraw),
  );

  const actions = createElement('div', { class: 'sticky-actions editor-actions' },
    createElement('button', {
      class: 'btn btn-primary', title: t('collections.createRuleTitle'), onclick: () => createRuleFromSavedRequest(saved, state),
    }, createIcon('wand'), ` ${t('collections.createRule')}`),
    createElement('button', { class: 'btn', onclick: () => void duplicateSavedRequest(collection.id, saved) }, createIcon('copy'), ` ${t('editor.duplicate')}`),
    createElement('button', {
      class: 'btn', title: t('envCompare.buttonTitle'), 'data-action': 'compare-environments',
      onclick: () => void openEnvironmentCompareDialog(structuredClone(request)),
    }, createIcon('columns', { tone: 'incoming' }), ` ${t('envCompare.button')}`),
    createElement('span', { id: 'collection-autosave-status', class: 'small muted autosave-status' },
      dirtyCollectionIds.size ? t('collections.autoSaving') : t('collections.autoSaveHint')),
    createElement('div', { class: 'grow' }),
    createElement('button', { class: 'btn btn-danger', onclick: () => void deleteSavedRequest(collection.id, saved) }, createIcon('trash'), ` ${t('editor.delete')}`),
  );

  container.replaceChildren(createElement('div', { class: 'editor collection-editor' }, header, requestCard, actions));
  limitKvScrollAreas(container);
}

function renderCollectionsView(): void {
  renderCollectionList();
  renderCollectionEditor();
}

/** Idioma trocado: redesenha a lista e o editor. */
export function redrawCollectionsView(): void {
  renderCollectionsView();
}

/** Grava já o que estiver pendente (ao trocar de aba ou fechar o painel). */
export function flushCollectionsAutoSave(): void {
  if (autoSaveTimer) void saveDirtyCollections();
}

export async function initCollectionsView(viewOptions: CollectionsViewOptions): Promise<void> {
  options = viewOptions;
  collections = await getApiCollections();
  lastWrittenSignature = JSON.stringify(collections);
  getElementById('new-collection').addEventListener('click', () => void createCollectionFromPrompt());
  getElementById('export-collections').addEventListener('click', () => exportCollections());
  getElementById('import-collection').addEventListener('click', () => getElementById('import-collection-file').click());
  getElementById<HTMLInputElement>('import-collection-file').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.files?.[0]) void importCollectionsFromFile(input.files[0]);
    input.value = '';
  });
  getElementById('collection-search').addEventListener('input', renderCollectionList);
  // Setas ↑/↓ entre as requisições e as coleções (o menu "⋯" tem as setas dele).
  listContainer().addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).closest('.group-menu')) return;
    moveFocusBetweenItems(listContainer(), '.collection-request-row, .group-header .caret', e);
  });
  document.addEventListener('click', closeCollectionMenu);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCollectionMenu();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.apiCollections in changes) void refreshCollectionsFromStorage();
  });
  window.addEventListener('beforeunload', flushCollectionsAutoSave);
  renderCollectionsView();
  registerCommandProvider('collections', buildCollectionCommands);
}

// ───────────────────────────── paleta de comandos ─────────────────────────────

/** Mostra a requisição salva na aba Coleções (abre a coleção dela se estiver recolhida). */
function showSavedRequest(collectionId: string, requestId: string): void {
  collapsedCollectionIds.delete(collectionId);
  showPanelView('collections');
  selectSavedRequest(requestId);
  editorContainer().querySelector<HTMLInputElement>('.pm-url')?.focus();
}

function buildCollectionCommands(): PaletteCommand[] {
  const commands: PaletteCommand[] = [{
    id: 'collections.new', category: 'collections', icon: 'folder-plus', iconTone: 'outgoing', title: t('commandPalette.newCollection'),
    keywords: ['new collection', 'postman', 'criar'],
    run: () => {
      showPanelView('collections');
      void createCollectionFromPrompt();
    },
  }];
  for (const collection of collections) {
    const [firstRequest] = collection.requests;
    commands.push({
      id: `collection.open:${collection.id}`, category: 'collections', icon: 'folder', iconTone: 'ref',
      title: t('commandPalette.openCollection', { name: collection.name }),
      detail: t('commandPalette.collectionRequestCount', { count: collection.requests.length }),
      run: () => {
        if (firstRequest) showSavedRequest(collection.id, firstRequest.id);
        else showPanelView('collections');
      },
    });
    for (const saved of collection.requests) {
      commands.push({
        id: `collection.request:${saved.id}`, category: 'collections', icon: 'send', iconTone: 'incoming',
        title: t('commandPalette.openSavedRequest', { name: saved.name || saved.request.url }),
        detail: `${collection.name} · ${saved.request.method} ${saved.request.url}`,
        keywords: [saved.request.url],
        run: () => showSavedRequest(collection.id, saved.id),
      });
    }
  }
  return commands;
}
