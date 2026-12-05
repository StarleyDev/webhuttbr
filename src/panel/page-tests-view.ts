/**
 * Tela "Testes da página" (item próprio na barra lateral): na aba escolhida, pseudo-localização,
 * direção RTL, imagens (quebradas ou placeholder), fontes que não carregam e o atalho para atrasar
 * imagens. Liga e desliga na hora (o service worker aplica: background/page-tests.ts); a lista de
 * abas com teste ligado fica embaixo, como na Viagem no tempo.
 */
import { createElement, showToast } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  DEFAULT_PAGE_TESTS_SETTINGS, IMAGE_DELAY_DEFAULT_MS, type PageImageMode, type PageTestsSettings, type TabPageTests,
  buildImageDelayRuleFields, getActivePageTestLabelKeys,
} from '../shared/page-tests';
import { getPageTestsByTab, savePageTestsForTab } from '../shared/page-tests-store';
import { isExtensionAllowedOnUrl } from '../shared/popup-model';
import { pseudoLocalizeText } from '../shared/pseudo-locale';
import { STORAGE_KEYS, createEmptyRule } from '../shared/storage';
import { registerCommandProvider, showPanelView } from './command-registry';
import { saveQuickFixGroup } from './quick-fix-dialog';

const VIEW_ID = 'page-tests-view';
const IMAGE_MODES: PageImageMode[] = ['normal', 'broken', 'placeholder'];
const IMAGE_DELAY_MAX_MS = 60_000;

let selectedTabId: number | undefined;
let isWatching = false;
let imageDelayMs = IMAGE_DELAY_DEFAULT_MS;
let onActiveTabCountChanged: ((count: number) => void) | undefined;
let onRulesCreated: (firstRuleId: string) => void = () => undefined;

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

function describeSettings(settings: PageTestsSettings): string {
  return getActivePageTestLabelKeys(settings).map((key) => t(key)).join(' · ');
}

/** Grava a mudança de um teste da aba escolhida (o service worker aplica na hora). */
async function updateSelectedTabSettings(change: Partial<PageTestsSettings>): Promise<void> {
  if (selectedTabId === undefined) return;
  const current = (await getPageTestsByTab())[String(selectedTabId)] ?? DEFAULT_PAGE_TESTS_SETTINGS;
  const next: TabPageTests = { ...current, ...change, setAt: Date.now() };
  await savePageTestsForTab(selectedTabId, next);
}

function renderSwitchRow(options: { id: string; label: string; help: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }): HTMLElement {
  const input = createElement('input', {
    type: 'checkbox', role: 'switch', id: options.id, checked: options.checked, disabled: options.disabled,
    'aria-describedby': `${options.id}-help`,
    onchange: (e: Event) => options.onChange((e.target as HTMLInputElement).checked),
  });
  return createElement('div', { class: 'page-tests-row' },
    createElement('label', { class: 'switch' }, input, createElement('span')),
    createElement('div', { class: 'grow' },
      createElement('label', { for: options.id, class: 'page-tests-row-label' }, options.label),
      createElement('div', { class: 'help', id: `${options.id}-help` }, options.help)));
}

/** Imagens: normal / quebradas / placeholder (segmentado; setas trocam). */
function renderImageModeChoice(current: PageImageMode, disabled: boolean): HTMLElement {
  const labels: Record<PageImageMode, string> = {
    normal: t('pageTests.imagesNormal'), broken: t('pageTests.imagesBroken'), placeholder: t('pageTests.imagesPlaceholder'),
  };
  const group = createElement('div', { class: 'segmented page-tests-images', role: 'radiogroup', 'aria-labelledby': 'page-tests-images-label' });
  group.append(...IMAGE_MODES.map((mode) => createElement('button', {
    type: 'button', role: 'radio', 'data-image-mode': mode, 'aria-checked': String(mode === current), class: mode === current ? 'active' : '',
    tabindex: mode === current ? 0 : -1, disabled,
    onclick: () => void updateSelectedTabSettings({ imageMode: mode }),
  }, labels[mode])));
  group.addEventListener('keydown', (e) => {
    const index = IMAGE_MODES.indexOf(current);
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = IMAGE_MODES[(index + step + IMAGE_MODES.length) % IMAGE_MODES.length];
    void updateSelectedTabSettings({ imageMode: next }).then(() => {
      getContainer()?.querySelector<HTMLElement>(`[data-image-mode="${next}"]`)?.focus();
    });
  });
  return group;
}

/** Cria o grupo "Imagens atrasadas" (motor CDP, preso à aba) e abre a regra. */
async function createImageDelayRules(tab: chrome.tabs.Tab | undefined, errorBox: HTMLElement): Promise<void> {
  if (!tab?.id) return;
  if (!Number.isInteger(imageDelayMs) || imageDelayMs < 1 || imageDelayMs > IMAGE_DELAY_MAX_MS) {
    errorBox.textContent = t('pageTests.delayInvalid', { max: IMAGE_DELAY_MAX_MS });
    return;
  }
  errorBox.textContent = '';
  const fields = buildImageDelayRuleFields({ id: tab.id, title: tab.title, url: tab.url }, imageDelayMs);
  const created = await saveQuickFixGroup(t('pageTests.delayGroupName', { tabId: tab.id }), (groupId) => [
    createEmptyRule({ ...fields, groupId, name: t('pageTests.delayRuleName', { ms: imageDelayMs }) }),
  ]);
  showToast(t('pageTests.delayCreated'));
  onRulesCreated(created[0].id);
}

function renderActiveTabRow(tabId: number, settings: TabPageTests, tabs: chrome.tabs.Tab[]): HTMLElement {
  const tab = tabs.find((item) => item.id === tabId);
  return createElement('li', { class: 'time-travel-preset' },
    createElement('div', { class: 'grow' },
      createElement('div', { class: 'time-travel-preset-name' }, tab ? describeTab(tab) : `#${tabId}`),
      createElement('div', { class: 'help mono' }, describeSettings(settings))),
    createElement('button', {
      type: 'button', class: 'btn btn-sm', 'aria-label': t('pageTests.turnOffLabel', { tabId }),
      onclick: () => void savePageTestsForTab(tabId, undefined),
    }, t('pageTests.turnOff')));
}

export async function renderPageTestsView(): Promise<void> {
  const container = getContainer();
  if (!container) return;
  const [tabs, byTab] = await Promise.all([getAllowedTabs(), getPageTestsByTab()]);
  if (selectedTabId === undefined || !tabs.some((tab) => tab.id === selectedTabId)) selectedTabId = tabs[0]?.id;
  const selectedTab = tabs.find((tab) => tab.id === selectedTabId);
  const selected = selectedTabId === undefined ? undefined : byTab[String(selectedTabId)];
  const settings: PageTestsSettings = selected ?? DEFAULT_PAGE_TESTS_SETTINGS;
  const hasTab = selectedTabId !== undefined;
  const activeEntries = Object.entries(byTab);
  onActiveTabCountChanged?.(activeEntries.length);

  const tabSelect = createElement('select', { id: 'page-tests-tab', 'aria-describedby': 'page-tests-tab-status' },
    ...tabs.map((tab) => createElement('option', { value: String(tab.id) }, describeTab(tab))));
  if (selectedTabId !== undefined) tabSelect.value = String(selectedTabId);
  tabSelect.addEventListener('change', () => {
    selectedTabId = Number(tabSelect.value);
    void renderPageTestsView().then(() => getContainer()?.querySelector<HTMLElement>('#page-tests-tab')?.focus());
  });
  const status = createElement('span', { id: 'page-tests-tab-status', class: selected ? 'time-travel-active-badge' : 'help' },
    selected ? t('pageTests.activeBadge') : t('pageTests.inactiveBadge'));

  const errorBox = createElement('p', { class: 'small status-error', role: 'alert' });
  const delayInput = createElement('input', {
    id: 'page-tests-delay', type: 'number', min: 1, max: IMAGE_DELAY_MAX_MS, step: 100, value: String(imageDelayMs),
    class: 'page-tests-delay-input', 'aria-describedby': 'page-tests-delay-help',
    oninput: (e: Event) => { imageDelayMs = Number((e.target as HTMLInputElement).value); },
  });

  const focused = document.activeElement instanceof HTMLElement && container.contains(document.activeElement) ? document.activeElement : undefined;
  const focusedId = focused?.id || focused?.dataset.imageMode;
  container.replaceChildren(createElement('div', { class: 'time-travel-view page-tests-view stack' },
    createElement('div', {},
      createElement('h2', {}, t('pageTests.title')),
      createElement('p', { class: 'help' }, t('pageTests.subtitle'))),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'page-tests-tab-label' },
      createElement('div', { class: 'row' },
        createElement('label', { for: 'page-tests-tab', id: 'page-tests-tab-label', class: 'time-travel-label' }, t('pageTests.tabLabel')),
        status),
      tabs.length ? tabSelect : createElement('p', { class: 'help' }, t('pageTests.noTabs')),
      createElement('div', { class: 'row wrap' },
        createElement('button', {
          type: 'button', class: 'btn', id: 'page-tests-off', disabled: !selected,
          onclick: () => selectedTabId !== undefined && void savePageTestsForTab(selectedTabId, undefined),
        }, t('pageTests.turnOffAll')),
        createElement('button', {
          type: 'button', class: 'btn', id: 'page-tests-reload', disabled: !hasTab, title: t('pageTests.reloadTitle'),
          onclick: () => selectedTabId !== undefined && void chrome.tabs.reload(selectedTabId),
        }, createIcon('reload'), ` ${t('pageTests.reload')}`))),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'page-tests-text-title' },
      createElement('h3', { id: 'page-tests-text-title', class: 'time-travel-label' }, t('pageTests.textTitle')),
      renderSwitchRow({
        id: 'page-tests-pseudo', label: t('pageTests.pseudo'), checked: settings.pseudoLocale, disabled: !hasTab,
        help: t('pageTests.pseudoHelp', { example: pseudoLocalizeText(t('pageTests.pseudoSample')), sample: t('pageTests.pseudoSample') }),
        onChange: (checked) => void updateSelectedTabSettings({ pseudoLocale: checked }),
      }),
      renderSwitchRow({
        id: 'page-tests-rtl', label: t('pageTests.rtl'), help: t('pageTests.rtlHelp'), checked: settings.isRtl, disabled: !hasTab,
        onChange: (checked) => void updateSelectedTabSettings({ isRtl: checked }),
      })),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'page-tests-media-title' },
      createElement('h3', { id: 'page-tests-media-title', class: 'time-travel-label' }, t('pageTests.mediaTitle')),
      createElement('div', { class: 'page-tests-field' },
        createElement('span', { id: 'page-tests-images-label', class: 'page-tests-row-label' }, t('pageTests.imagesLabel')),
        renderImageModeChoice(settings.imageMode, !hasTab),
        createElement('div', { class: 'help' }, t(`pageTests.imagesHelp.${settings.imageMode}` as TranslationKey))),
      renderSwitchRow({
        id: 'page-tests-fonts', label: t('pageTests.fonts'), help: t('pageTests.fontsHelp'), checked: settings.areFontsBlocked, disabled: !hasTab,
        onChange: (checked) => void updateSelectedTabSettings({ areFontsBlocked: checked }),
      }),
      createElement('div', { class: 'page-tests-field' },
        createElement('label', { for: 'page-tests-delay', class: 'page-tests-row-label' }, t('pageTests.delayLabel')),
        createElement('div', { class: 'row wrap' },
          delayInput,
          createElement('span', { class: 'help' }, 'ms'),
          createElement('button', {
            type: 'button', class: 'btn', id: 'page-tests-delay-create', disabled: !hasTab,
            onclick: () => void createImageDelayRules(selectedTab, errorBox),
          }, t('pageTests.delayCreate'))),
        createElement('div', { class: 'help', id: 'page-tests-delay-help' }, t('pageTests.delayHelp'))),
      errorBox,
      createElement('p', { class: 'help page-tests-limits' }, t('pageTests.enginesNote'))),
    createElement('section', { class: 'card time-travel-panel-card', 'aria-labelledby': 'page-tests-active-title' },
      createElement('h3', { id: 'page-tests-active-title', class: 'time-travel-label' }, t('pageTests.activeTabsTitle')),
      activeEntries.length
        ? createElement('ul', { class: 'time-travel-list' }, ...activeEntries.map(([tabId, value]) => renderActiveTabRow(Number(tabId), value, tabs)))
        : createElement('p', { class: 'help' }, t('pageTests.noActiveTabs'))),
  ));
  // Redesenho com o foco num controle (o storage mudou): devolve o foco ao controle novo equivalente.
  if (focusedId) {
    const target = container.querySelector<HTMLElement>(`#${CSS.escape(focusedId)}`)
      ?? container.querySelector<HTMLElement>(`[data-image-mode="${CSS.escape(focusedId)}"]`);
    target?.focus();
  }
}

/** Liga a pseudo-localização (ou desliga) na aba usada por último: comando da paleta. */
async function togglePseudoLocaleOnRecentTab(): Promise<void> {
  const tab = (await getAllowedTabs())[0];
  if (tab?.id === undefined) return;
  selectedTabId = tab.id;
  const current = (await getPageTestsByTab())[String(tab.id)];
  await updateSelectedTabSettings({ pseudoLocale: !current?.pseudoLocale });
  showPanelView('pageTests');
}

export function initPageTestsView(options: { onActiveTabCountChanged?: (count: number) => void; onRulesCreated?: (firstRuleId: string) => void } = {}): void {
  onActiveTabCountChanged = options.onActiveTabCountChanged;
  if (options.onRulesCreated) onRulesCreated = options.onRulesCreated;
  void renderPageTestsView();
  registerCommandProvider('page-tests', () => [
    {
      id: 'navigate:pageTests', category: 'navigate', icon: 'scan-eye', iconTone: 'ref',
      title: t('commandPalette.goTo', { view: t('tab.pageTests') }),
      keywords: ['page', 'página', 'pseudo', 'rtl', 'images', 'imagens', 'fonts', 'fontes', 'i18n'],
      run: () => showPanelView('pageTests'),
    },
    {
      id: 'pageTests.togglePseudo', category: 'navigate', icon: 'languages', iconTone: 'ref', title: t('pageTests.commandPseudo'),
      keywords: ['pseudo', 'localization', 'localização', 'i18n', 'tradução', 'translation'],
      run: () => togglePseudoLocaleOnRecentTab(),
    },
  ]);
  if (isWatching) return;
  isWatching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && STORAGE_KEYS.pageTestsByTab in changes) void renderPageTestsView();
  });
  chrome.tabs.onRemoved.addListener(() => void renderPageTestsView());
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.title || info.url) void renderPageTestsView();
  });
}

/** Destino vindo de outro lugar (`panel.html?view=pageTests&tab=<id>`): seleciona a aba. */
export async function selectPageTestsTab(tabId: number): Promise<void> {
  selectedTabId = tabId;
  await renderPageTestsView();
}

/** Idioma trocado: redesenha com os textos novos. */
export function redrawPageTestsView(): void {
  void renderPageTestsView();
}
