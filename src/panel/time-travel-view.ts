/**
 * Aba "Viagem no tempo" do painel: a mesma configuração do popup para qualquer aba aberta, as abas
 * com viagem ligada e os presets salvos (configurações com nome para reaplicar).
 */
import { runInDialogQueue, showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { isExtensionAllowedOnUrl } from '../shared/popup-model';
import { STORAGE_KEYS } from '../shared/storage';
import { type TabTimeTravel, type TimeTravelByTab, type TimeTravelPreset, describeTimeTravel } from '../shared/time-travel';
import { type TimeTravelForm, type TimeTravelFormValue, createTimeTravelForm } from '../shared/time-travel-form';
import {
  getTimeTravelByTab, getTimeTravelPresets, saveTimeTravelForTab, saveTimeTravelPresets,
} from '../shared/time-travel-store';

const VIEW_ID = 'time-travel-view';

let form: TimeTravelForm | undefined;
let selectedTabId: number | undefined;
let isWatching = false;
/** Avisa o painel (barra de status) quantas abas estão com a viagem ligada. */
let onActiveTabCountChanged: ((count: number) => void) | undefined;

function getContainer(): HTMLElement | null {
  return document.getElementById(VIEW_ID);
}

/** Abas onde a extensão age (http, https, file), a usada por último primeiro. */
async function getAllowedTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => tab.id !== undefined && isExtensionAllowedOnUrl(tab.url))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
}

function describeTab(tab: chrome.tabs.Tab): string {
  return `#${tab.id} — ${tab.title || tab.url || ''}`;
}

/** Lê o formulário; com erro, mostra e foca o campo. */
function readFormOrShowError(errorBox: HTMLElement): TimeTravelFormValue | undefined {
  const result = form?.readValue();
  if (!result) return undefined;
  if ('error' in result) {
    errorBox.textContent = result.error;
    errorBox.classList.remove('hidden');
    result.field.focus();
    return undefined;
  }
  errorBox.textContent = '';
  errorBox.classList.add('hidden');
  return result.value;
}

async function applyFormToSelectedTab(errorBox: HTMLElement): Promise<void> {
  const value = readFormOrShowError(errorBox);
  if (!value || selectedTabId === undefined) return;
  const travel: TabTimeTravel = { ...value, setAt: Date.now() };
  await saveTimeTravelForTab(selectedTabId, travel);
  showToast(t('timeTravel.appliedToast', { tabId: selectedTabId }));
}

async function savePresetFromForm(errorBox: HTMLElement): Promise<void> {
  const value = readFormOrShowError(errorBox);
  if (!value) return;
  const name = await showPromptDialog({
    title: t('timeTravel.presetSaveTitle'), label: t('timeTravel.presetNameLabel'),
    placeholder: t('timeTravel.presetNamePlaceholder'), confirmLabel: t('timeTravel.presetSave'),
  });
  if (!name) return;
  const { engine: _engine, ...settings } = value;
  const presets = await getTimeTravelPresets();
  await saveTimeTravelPresets([...presets, { id: crypto.randomUUID(), name, ...settings }]);
  showToast(t('timeTravel.presetSavedToast', { name }));
}

async function removePreset(preset: TimeTravelPreset, trigger: HTMLElement): Promise<void> {
  const isConfirmed = await runInDialogQueue(() => showConfirmDialog({
    title: t('timeTravel.presetDeleteTitle'), message: t('timeTravel.presetDeleteMessage', { name: preset.name }),
    confirmLabel: t('timeTravel.presetDelete'), tone: 'danger',
  }));
  if (!isConfirmed) {
    trigger.focus();
    return;
  }
  await saveTimeTravelPresets((await getTimeTravelPresets()).filter((item) => item.id !== preset.id));
  getContainer()?.querySelector<HTMLElement>('#time-travel-save-preset')?.focus();
}

function getFormEngine(): TimeTravelFormValue['engine'] {
  const result = form?.readValue();
  return result && 'value' in result ? result.value.engine : 'page';
}

function renderPresetRow(preset: TimeTravelPreset, errorBox: HTMLElement): HTMLElement {
  const loadButton = createElement('button', {
    type: 'button', class: 'btn btn-sm', 'aria-label': t('timeTravel.presetLoadLabel', { name: preset.name }),
    onclick: () => form?.setValue({ ...preset, engine: getFormEngine() }),
  }, t('timeTravel.presetLoad'));
  const applyButton = createElement('button', {
    type: 'button', class: 'btn btn-sm btn-primary', 'aria-label': t('timeTravel.presetApplyLabel', { name: preset.name }),
    onclick: () => {
      form?.setValue({ ...preset, engine: getFormEngine() });
      void applyFormToSelectedTab(errorBox);
    },
  }, t('timeTravel.presetApply'));
  const deleteButton = createElement('button', {
    type: 'button', class: 'icon-button', title: t('timeTravel.presetDelete'), 'aria-label': t('timeTravel.presetDeleteLabel', { name: preset.name }),
  }, createIcon('trash', { size: 14, tone: 'guard' }));
  deleteButton.addEventListener('click', () => void removePreset(preset, deleteButton));
  return createElement('li', { class: 'time-travel-preset' },
    createElement('div', { class: 'grow' },
      createElement('div', { class: 'time-travel-preset-name' }, preset.name),
      createElement('div', { class: 'help mono' }, describeTimeTravel(preset, getCurrentLanguage()) || t('timeTravel.activeNoChanges'))),
    loadButton, applyButton, deleteButton);
}

function renderActiveTabRow(tabId: number, travel: TabTimeTravel, tabs: chrome.tabs.Tab[]): HTMLElement {
  const tab = tabs.find((item) => item.id === tabId);
  return createElement('li', { class: 'time-travel-preset' },
    createElement('div', { class: 'grow' },
      createElement('div', { class: 'time-travel-preset-name' }, tab ? describeTab(tab) : `#${tabId}`),
      createElement('div', { class: 'help mono' },
        `${describeTimeTravel(travel, getCurrentLanguage()) || t('timeTravel.activeNoChanges')} · ${t(travel.engine === 'cdp' ? 'timeTravel.engineCdp' : 'timeTravel.enginePage')}`)),
    createElement('button', {
      type: 'button', class: 'btn btn-sm', 'aria-label': t('timeTravel.turnOffLabel', { tabId }),
      onclick: () => void saveTimeTravelForTab(tabId, undefined),
    }, t('timeTravel.turnOff')));
}

/** Desenha a aba inteira (lista de abas, formulário, abas ativas e presets). */
export async function renderTimeTravelView(): Promise<void> {
  const container = getContainer();
  if (!container) return;
  const [tabs, byTab, presets] = await Promise.all([getAllowedTabs(), getTimeTravelByTab(), getTimeTravelPresets()]);
  if (selectedTabId === undefined || !tabs.some((tab) => tab.id === selectedTabId)) selectedTabId = tabs[0]?.id;
  // O formulário sobrevive ao redesenho (o usuário pode estar no meio da edição).
  const isFirstRender = !form;
  form ??= createTimeTravelForm();
  const selectedTravel = selectedTabId === undefined ? undefined : byTab[String(selectedTabId)];
  if (isFirstRender && selectedTravel) form.setValue(selectedTravel);

  const errorBox = createElement('p', { class: 'small status-error hidden', role: 'alert' });
  const tabSelect = createElement('select', { id: 'time-travel-tab', 'aria-describedby': 'time-travel-tab-status' },
    ...tabs.map((tab) => createElement('option', { value: String(tab.id) }, describeTab(tab))));
  if (selectedTabId !== undefined) tabSelect.value = String(selectedTabId);
  tabSelect.addEventListener('change', () => {
    selectedTabId = Number(tabSelect.value);
    const travel = byTab[tabSelect.value];
    if (travel) form?.setValue(travel);
    void renderTimeTravelView().then(() => getContainer()?.querySelector<HTMLElement>('#time-travel-tab')?.focus());
  });
  const status = createElement('span', { id: 'time-travel-tab-status', class: selectedTravel ? 'time-travel-active-badge' : 'help' },
    selectedTravel ? t('timeTravel.activeBadge') : t('timeTravel.inactiveBadge'));

  const hasTab = selectedTabId !== undefined;
  const actions = createElement('div', { class: 'row wrap time-travel-actions' },
    createElement('button', {
      type: 'button', class: 'btn btn-primary', id: 'time-travel-apply-tab', disabled: !hasTab,
      onclick: () => void applyFormToSelectedTab(errorBox),
    }, t('timeTravel.apply')),
    createElement('button', {
      type: 'button', class: 'btn', disabled: !selectedTravel,
      onclick: () => selectedTabId !== undefined && void saveTimeTravelForTab(selectedTabId, undefined),
    }, t('timeTravel.turnOff')),
    createElement('button', {
      type: 'button', class: 'btn', disabled: !hasTab, title: t('timeTravel.reloadTitle'),
      onclick: () => selectedTabId !== undefined && void chrome.tabs.reload(selectedTabId),
    }, t('timeTravel.reload')),
    createElement('button', {
      type: 'button', class: 'btn', id: 'time-travel-save-preset', onclick: () => void savePresetFromForm(errorBox),
    }, t('timeTravel.presetSave')));

  const activeEntries = Object.entries(byTab as TimeTravelByTab);
  onActiveTabCountChanged?.(activeEntries.length);
  // Redesenho com o foco num campo do formulário (que é reaproveitado): devolve o foco depois.
  const focused = document.activeElement instanceof HTMLElement && container.contains(document.activeElement) ? document.activeElement : undefined;
  container.replaceChildren(createElement('div', { class: 'time-travel-view stack' },
    createElement('div', {},
      createElement('h2', {}, t('timeTravel.title')),
      createElement('p', { class: 'help' }, t('timeTravel.viewSubtitle'))),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'time-travel-tab-label' },
      createElement('div', { class: 'row' },
        createElement('label', { for: 'time-travel-tab', id: 'time-travel-tab-label', class: 'time-travel-label' }, t('timeTravel.tabLabel')),
        status),
      tabs.length ? tabSelect : createElement('p', { class: 'help' }, t('timeTravel.noTabs')),
      form.element, errorBox, actions),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'time-travel-active-title' },
      createElement('h3', { id: 'time-travel-active-title', class: 'time-travel-label' }, t('timeTravel.activeTabsTitle')),
      activeEntries.length
        ? createElement('ul', { class: 'time-travel-list' }, ...activeEntries.map(([tabId, travel]) => renderActiveTabRow(Number(tabId), travel, tabs)))
        : createElement('p', { class: 'help' }, t('timeTravel.noActiveTabs'))),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'time-travel-presets-title' },
      createElement('h3', { id: 'time-travel-presets-title', class: 'time-travel-label' }, t('timeTravel.presetsTitle')),
      presets.length
        ? createElement('ul', { class: 'time-travel-list' }, ...presets.map((preset) => renderPresetRow(preset, errorBox)))
        : createElement('p', { class: 'help' }, t('timeTravel.noPresets'))),
  ));
  // Botão recriado no redesenho (ex.: depois de salvar um preset): foca o novo com o mesmo id.
  if (focused?.isConnected) focused.focus();
  else if (focused?.id) container.querySelector<HTMLElement>(`#${CSS.escape(focused.id)}`)?.focus();
}

/** Monta a aba e segue as mudanças (viagens, presets, abas abertas/fechadas). */
export function initTimeTravelView(options: { onActiveTabCountChanged?: (count: number) => void } = {}): void {
  onActiveTabCountChanged = options.onActiveTabCountChanged;
  void renderTimeTravelView();
  if (isWatching) return;
  isWatching = true;
  chrome.storage.onChanged.addListener((changes) => {
    if (STORAGE_KEYS.timeTravelByTab in changes || STORAGE_KEYS.timeTravelPresets in changes) void renderTimeTravelView();
  });
  chrome.tabs.onRemoved.addListener(() => void renderTimeTravelView());
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.title || info.url) void renderTimeTravelView();
  });
}

/**
 * Destino vindo do popup (`panel.html?view=timeTravel&tab=<id>`): seleciona essa aba e carrega a
 * viagem dela no formulário. Aba que não existe mais (ou restrita) cai na usada por último.
 */
export async function selectTimeTravelTab(tabId: number): Promise<void> {
  selectedTabId = tabId;
  const travel = (await getTimeTravelByTab())[String(tabId)];
  if (travel) form?.setValue(travel);
  await renderTimeTravelView();
}

/** Idioma trocado: o formulário é recriado com os textos novos. */
export function redrawTimeTravelView(): void {
  form = undefined;
  void renderTimeTravelView();
}
