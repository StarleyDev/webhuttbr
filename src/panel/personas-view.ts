/**
 * Aba Personas do painel: salvar o estado de um site aberto numa aba, entrar numa persona (limpa o
 * estado atual, aplica o salvo e recarrega), renomear, atualizar com o estado atual, excluir,
 * exportar (com confirmação: leva sessões e tokens) e importar. Monta-se dentro do contêiner dado.
 */
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, downloadJsonFile, focusElementByKey, getFocusedElementKey, showToast } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { getCachedOptionalPermission, hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { describePersonaCounts, enterPersonaInTab, getPersonaErrorMessage, savePersonaFromTab } from '../shared/persona-actions';
import { getPersonaStateFromTab } from '../shared/persona-browser';
import {
  type SitePersona, buildPersonasExport, convertImportedDataToPersonas, getPersonaOrigin, getPersonas, removePersona, updatePersonas,
} from '../shared/personas';
import { STORAGE_KEYS } from '../shared/storage';
import { renderPermissionNotice } from './permission-notice';

let container: HTMLElement | undefined;
let personas: SitePersona[] = [];
let webTabs: chrome.tabs.Tab[] = [];
let selectedTabId: number | undefined;

async function refreshWebTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  webTabs = tabs.filter((tab) => tab.id !== undefined && getPersonaOrigin(tab.url))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  if (!webTabs.some((tab) => tab.id === selectedTabId)) selectedTabId = webTabs[0]?.id;
}

/** Aba aberta no site da persona: a escolhida (ex.: a que veio do popup) ou a usada por último. */
function findTabForOrigin(origin: string): chrome.tabs.Tab | undefined {
  const selectedTab = webTabs.find((tab) => tab.id === selectedTabId);
  if (selectedTab && getPersonaOrigin(selectedTab.url) === origin) return selectedTab;
  return webTabs.find((tab) => getPersonaOrigin(tab.url) === origin);
}

async function renamePersona(persona: SitePersona): Promise<void> {
  const name = await showPromptDialog({
    title: t('personas.renameTitle'), label: t('personas.nameLabel'), defaultValue: persona.name, confirmLabel: t('personas.rename'),
    validate: (value) => (value ? undefined : t('personas.nameRequired')),
  });
  if (!name || name === persona.name) return;
  await updatePersonas((list) => list.map((item) => (item.id === persona.id ? { ...item, name, updatedAt: Date.now() } : item)));
}

async function updatePersonaFromTab(persona: SitePersona, tab: chrome.tabs.Tab): Promise<void> {
  const isConfirmed = await showConfirmDialog({
    title: t('personas.updateTitle', { name: persona.name }), message: t('personas.updateMessage', { title: tab.title || tab.url || '' }),
    confirmLabel: t('personas.update'), tone: 'primary',
  });
  if (!isConfirmed || tab.id === undefined) return;
  try {
    const state = await getPersonaStateFromTab(tab.id);
    await updatePersonas((list) => list.map((item) => (item.id === persona.id ? { ...item, ...state, updatedAt: Date.now() } : item)));
    showToast(t('personas.updatedToast', { name: persona.name }));
  } catch (error) {
    showToast(getPersonaErrorMessage(error), 'error');
  }
}

async function deletePersona(persona: SitePersona): Promise<void> {
  const isConfirmed = await showConfirmDialog({
    title: t('personas.deleteTitle'), message: t('personas.deleteMessage', { name: persona.name }), confirmLabel: t('personas.delete'), tone: 'danger',
  });
  if (!isConfirmed) return;
  await removePersona(persona.id);
  showToast(t('personas.deletedToast', { name: persona.name }));
}

async function exportPersonas(): Promise<void> {
  if (personas.length === 0) {
    showToast(t('personas.exportEmpty'), 'error');
    return;
  }
  const isConfirmed = await showConfirmDialog({
    title: t('personas.exportTitle'), message: t('personas.exportWarning', { count: personas.length }), confirmLabel: t('personas.exportConfirm'), tone: 'danger',
  });
  if (!isConfirmed) return;
  const stamp = new Date().toISOString().slice(0, 10);
  downloadJsonFile(buildPersonasExport(personas), `webhuttbr-personas-${stamp}.json`);
  showToast(t('personas.exportDone', { count: personas.length }));
}

async function importPersonasFromFile(file: File): Promise<void> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    showToast(t('personas.importInvalid'), 'error');
    return;
  }
  const imported = convertImportedDataToPersonas(data);
  if (!imported || imported.personas.length === 0) {
    showToast(t('personas.importInvalid'), 'error');
    return;
  }
  await updatePersonas((list) => [...list, ...imported.personas]);
  showToast(t(imported.skipped ? 'personas.importDoneSkipped' : 'personas.importDone', { count: imported.personas.length, skipped: imported.skipped }));
}

function renderPersonaItem(persona: SitePersona): HTMLElement {
  const tab = findTabForOrigin(persona.origin);
  const noTabTitle = t('personas.noTabForOrigin', { origin: persona.origin });
  const actionButton = (icon: Parameters<typeof createIcon>[0], label: string, action: string, onclick: () => void, isDisabled = false) =>
    createElement('button', {
      type: 'button', class: 'btn', 'data-action': action, 'data-focus-key': `${action}:${persona.id}`, 'aria-label': `${label}: ${persona.name}`, title: isDisabled ? noTabTitle : label,
      disabled: isDisabled, onclick,
    }, createIcon(icon), ` ${label}`);
  return createElement('li', { class: 'persona-item', 'data-persona-id': persona.id },
    createElement('div', { class: 'persona-item-text' },
      createElement('strong', { class: 'persona-item-name' }, persona.name),
      createElement('span', { class: 'small muted' }, describePersonaCounts(persona)),
      createElement('span', { class: 'small muted' }, t('personas.updatedAt', { time: new Date(persona.updatedAt).toLocaleString(getCurrentLanguage()) })),
    ),
    createElement('div', { class: 'row wrap persona-item-actions' },
      createElement('button', {
        type: 'button', class: 'btn btn-primary', 'data-action': 'enter', 'data-focus-key': `enter:${persona.id}`, 'aria-label': t('personas.enterAria', { name: persona.name }),
        title: tab ? t('personas.enterInTab', { title: tab.title || tab.url || '' }) : noTabTitle, disabled: !tab,
        onclick: () => { if (tab?.id !== undefined) void enterPersonaInTab(persona, tab.id); },
      }, createIcon('send'), ` ${t('personas.enter')}`),
      actionButton('pencil', t('personas.rename'), 'rename', () => void renamePersona(persona)),
      actionButton('reload', t('personas.update'), 'update', () => { if (tab) void updatePersonaFromTab(persona, tab); }, !tab),
      actionButton('trash', t('personas.delete'), 'delete', () => void deletePersona(persona)),
    ),
  );
}

function renderPersonaList(): HTMLElement {
  if (personas.length === 0) return createElement('div', { class: 'empty persona-empty' }, t('personas.empty'));
  // O site da aba escolhida vem primeiro (quem abre pelo popup quer as personas daquele site).
  const selectedOrigin = getPersonaOrigin(webTabs.find((tab) => tab.id === selectedTabId)?.url);
  const origins = [...new Set(personas.map((persona) => persona.origin))].sort()
    .sort((a, b) => Number(b === selectedOrigin) - Number(a === selectedOrigin));
  return createElement('div', { class: 'stack persona-origins' },
    ...origins.map((origin) => createElement('section', { class: 'card stack persona-origin', 'aria-label': origin },
      createElement('h3', { class: 'persona-origin-title mono' }, createIcon('globe', { tone: 'ref' }), ` ${origin}`),
      createElement('ul', { class: 'persona-list' }, ...personas.filter((persona) => persona.origin === origin).map(renderPersonaItem)),
    )),
  );
}

function renderSaveCard(): HTMLElement {
  const select = createElement('select', { id: 'persona-tab-select', 'data-focus-key': 'tab-select', 'aria-label': t('personas.tabLabel'), class: 'grow' },
    ...webTabs.map((tab) => createElement('option', { value: String(tab.id), selected: tab.id === selectedTabId },
      `${tab.title || tab.url} — ${getPersonaOrigin(tab.url)}`)));
  select.addEventListener('change', () => {
    selectedTabId = Number(select.value);
    renderPersonasView();
  });
  const isPermissionMissing = getCachedOptionalPermission('cookies') === false;
  return createElement('section', { class: 'card stack persona-save-card' },
    createElement('h3', { class: 'persona-card-title' }, t('personas.saveCardTitle')),
    createElement('p', { class: 'help' }, t('personas.saveCardHelp')),
    webTabs.length === 0
      ? createElement('div', { class: 'muted small' }, t('personas.noWebTabs'))
      : createElement('div', { class: 'row persona-save-row' },
        select,
        createElement('button', {
          type: 'button', class: 'btn btn-primary', id: 'persona-save', 'data-focus-key': 'save', disabled: isPermissionMissing,
          onclick: () => { if (selectedTabId !== undefined) void savePersonaFromTab(selectedTabId); },
        }, createIcon('plus'), ` ${t('personas.saveCurrent')}`),
      ),
  );
}

function renderPersonasView(): void {
  if (!container) return;
  const fileInput = createElement('input', { type: 'file', accept: 'application/json,.json', class: 'hidden', id: 'persona-import-file' });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) void importPersonasFromFile(file);
  });
  const isPermissionMissing = getCachedOptionalPermission('cookies') === false;
  const focusKey = getFocusedElementKey(container);
  container.replaceChildren(createElement('div', { class: 'stack personas-content' },
    createElement('div', { class: 'log-head personas-head' },
      createElement('div', { class: 'grow' },
        createElement('h2', {}, t('personas.title')),
        createElement('p', { class: 'log-subtitle' }, t('personas.subtitle')),
      ),
      createElement('button', { type: 'button', class: 'btn', id: 'persona-export', 'data-focus-key': 'export', onclick: () => void exportPersonas() },
        createIcon('upload', { tone: 'outgoing' }), ` ${t('personas.export')}`),
      createElement('button', { type: 'button', class: 'btn', id: 'persona-import', 'data-focus-key': 'import', onclick: () => fileInput.click() },
        createIcon('download', { tone: 'shelf' }), ` ${t('personas.import')}`),
      fileInput,
    ),
    createElement('div', { class: 'card persona-privacy', role: 'note' },
      createIcon('lock', { tone: 'guard' }),
      createElement('p', { class: 'small' }, t('personas.privacyNote')),
    ),
    isPermissionMissing
      ? renderPermissionNotice({ permission: 'cookies', titleKey: 'personas.permissionTitle', textKey: 'personas.permissionText', onGranted: renderPersonasView })
      : null,
    renderSaveCard(),
    renderPersonaList(),
    createElement('p', { class: 'help' }, t('personas.limitations')),
  ));
  focusElementByKey(container, focusKey);
}

/** Redesenha no idioma atual (ou depois de mudanças). */
export function redrawPersonasView(): void {
  renderPersonasView();
}

/** A aba ficou visível: atualiza as abas abertas (para "Entrar" e "Salvar"). */
export function setPersonasViewVisible(isVisible: boolean): void {
  if (isVisible) void refreshWebTabs().then(renderPersonasView);
}

/**
 * Destino vindo do popup (`panel.html?view=personas&tab=<id>`): escolhe essa aba para "Salvar" e
 * "Entrar" e põe o site dela no topo da lista. Aba que não existe mais cai na usada por último.
 */
export async function selectPersonasTab(tabId: number): Promise<void> {
  selectedTabId = tabId;
  await refreshWebTabs();
  renderPersonasView();
}

export async function initPersonasView(target: HTMLElement): Promise<void> {
  container = target;
  [personas] = await Promise.all([getPersonas(), refreshWebTabs(), hasOptionalPermission('cookies')]);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.personas in changes)) return;
    personas = (changes[STORAGE_KEYS.personas].newValue as SitePersona[] | undefined) ?? [];
    renderPersonasView();
  });
  watchOptionalPermissionChanges(({ permission }) => { if (permission === 'cookies') renderPersonasView(); });
  const refreshTabsAndRender = () => void refreshWebTabs().then(renderPersonasView);
  chrome.tabs.onCreated.addListener(refreshTabsAndRender);
  chrome.tabs.onRemoved.addListener(refreshTabsAndRender);
  chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url || info.title) refreshTabsAndRender(); });
  renderPersonasView();
}
