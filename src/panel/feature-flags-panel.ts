/**
 * Feature flags na Escuta: lista as flags que o SDK do site buscou (tráfego gravado da aba) com o
 * valor atual e um controle para forçar (switch no booleano, campo nos outros). Forçar grava regras
 * comuns de JSON Patch no grupo "Feature flags" (shared/feature-flags.ts), que os motores aplicam
 * na hora; o SDK pega o valor novo quando buscar as flags de novo (recarregar a aba).
 *
 * Seção recolhível, como as Asserções: só lê o tráfego gravado com ela aberta.
 */
import { CAPTURE_CHANNEL_NAME, type CaptureChannelMessage, getCapturedExchangeBodies, getCapturedExchanges } from '../shared/capture-db';
import { createElement, focusElementByKey, getFocusedElementKey, showToast } from '../shared/dom';
import {
  type CustomFeatureFlagSource, type FeatureFlagReading, type FeatureFlagSource, FEATURE_FLAG_PROVIDER_NAMES, FEATURE_FLAGS_GROUP_ID,
  buildFeatureFlagOperations, buildFeatureFlagRule, buildFeatureFlagStreamOperations, detectFeatureFlagSource, findFeatureFlagRule,
  formatFeatureFlagValue, getFeatureFlagRuleOperations, getForcedFeatureFlags, isFeatureFlagStreamUrl, parseFeatureFlagInput,
  readFeatureFlags, readFeatureFlagsFromStream, removeFeatureFlagOperations,
} from '../shared/feature-flags';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS, getGroups, getRules, updateGroups, updateRules } from '../shared/storage';
import type { CapturedExchange, Rule, RuleEngine, RuleGroup } from '../shared/types';

/** Fonte de flags vista no tráfego: a leitura mais recente. */
interface DetectedSource {
  source: FeatureFlagSource;
  flags: FeatureFlagReading[];
  tabId: number;
  seenAt: number;
}

const ALL_TABS = 'all';
const SCAN_DELAY_MS = 300;
/** Quantas gravações da mesma fonte tentar ler (a mais recente pode não ter body). */
const READS_PER_SOURCE = 3;

let isOpen = false;
let rules: Rule[] = [];
let groups: RuleGroup[] = [];
let customSources: CustomFeatureFlagSource[] = [];
let detected: DetectedSource[] = [];
/** Abas com flags no tráfego (id → título). */
let tabTitles = new Map<number, string>();
let selectedTab: number | typeof ALL_TABS | undefined;
let engine: RuleEngine = 'page';
let scanTimer: number | undefined;
let scanGeneration = 0;

async function getCustomFeatureFlagSources(): Promise<CustomFeatureFlagSource[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.featureFlagSources);
  return (data[STORAGE_KEYS.featureFlagSources] as CustomFeatureFlagSource[] | undefined) ?? [];
}

async function saveCustomFeatureFlagSources(sources: CustomFeatureFlagSource[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.featureFlagSources]: sources });
}

async function readExchangeFlags(source: FeatureFlagSource, exchange: CapturedExchange): Promise<FeatureFlagReading[] | undefined> {
  const bodies = await getCapturedExchangeBodies(exchange.id);
  if (!bodies) return undefined;
  if (exchange.stream) return readFeatureFlagsFromStream(source, bodies.streamMessages ?? []);
  return bodies.responseBody ? readFeatureFlags(source, bodies.responseBody) : undefined;
}

/** Lê o tráfego gravado e acha as fontes de flags (a leitura mais recente de cada uma). */
async function scanCapturedFeatureFlags(): Promise<void> {
  const generation = ++scanGeneration;
  const exchanges = (await getCapturedExchanges()).filter((exchange) => exchange.response?.hasBody || exchange.stream)
    .sort((a, b) => b.startedAt - a.startedAt);
  const candidates = new Map<string, { source: FeatureFlagSource; exchanges: CapturedExchange[] }>();
  for (const exchange of exchanges) {
    const source = detectFeatureFlagSource(exchange.request.url, customSources);
    if (!source) continue;
    // Streaming do LaunchDarkly e a busca são a mesma fonte; cada aba é lida à parte.
    const key = `${source.id}|${exchange.tabId}`;
    const entry = candidates.get(key) ?? { source, exchanges: [] };
    if (entry.exchanges.length < READS_PER_SOURCE) entry.exchanges.push(exchange);
    candidates.set(key, entry);
  }
  const found: DetectedSource[] = [];
  for (const { source, exchanges: list } of candidates.values()) {
    for (const exchange of list) {
      if (exchange.stream && !isFeatureFlagStreamUrl(source, exchange.request.url)) continue;
      const flags = await readExchangeFlags(source, exchange);
      if (flags) {
        found.push({ source, flags, tabId: exchange.tabId, seenAt: exchange.startedAt });
        break;
      }
    }
  }
  if (generation !== scanGeneration) return;
  detected = found.sort((a, b) => b.seenAt - a.seenAt);
  const titles = new Map<number, string>();
  for (const item of detected) {
    if (titles.has(item.tabId)) continue;
    const tab = await chrome.tabs.get(item.tabId).catch(() => undefined);
    titles.set(item.tabId, tab?.title || tab?.url || t('featureFlags.closedTab', { tabId: item.tabId }));
  }
  tabTitles = titles;
  if (selectedTab === undefined || (selectedTab !== ALL_TABS && !tabTitles.has(selectedTab))) selectedTab = detected[0]?.tabId ?? ALL_TABS;
  renderFeatureFlagsPanel();
}

function scheduleFeatureFlagsScan(): void {
  if (!isOpen) return;
  clearTimeout(scanTimer);
  scanTimer = window.setTimeout(() => void scanCapturedFeatureFlags(), SCAN_DELAY_MS);
}

/** Fontes da aba escolhida (uma por fonte, a leitura mais recente). */
function getVisibleSources(): DetectedSource[] {
  const visible = detected.filter((item) => selectedTab === ALL_TABS || item.tabId === selectedTab);
  const seen = new Set<string>();
  return visible.filter((item) => !seen.has(item.source.id) && seen.add(item.source.id));
}

function getRuleName(source: FeatureFlagSource, isStream: boolean): string {
  const provider = FEATURE_FLAG_PROVIDER_NAMES[source.provider];
  return isStream ? t('featureFlags.streamRuleName', { provider, label: source.label }) : t('featureFlags.ruleName', { provider, label: source.label });
}

/** Garante o grupo "Feature flags" (recriado se a pessoa o excluiu). */
async function ensureFeatureFlagsGroup(): Promise<void> {
  await updateGroups((current) => (current.some((group) => group.id === FEATURE_FLAGS_GROUP_ID)
    ? current
    : [...current, { id: FEATURE_FLAGS_GROUP_ID, name: t('featureFlags.groupName'), enabled: true, collapsed: false, createdAt: Date.now() }]));
}

function replaceRule(list: Rule[], existing: Rule | undefined, next: Rule | undefined): Rule[] {
  if (!existing) return next ? [...list, next] : list;
  return next ? list.map((rule) => (rule.id === existing.id ? next : rule)) : list.filter((rule) => rule.id !== existing.id);
}

/** Força a flag (`value`) ou deixa de forçar (undefined). Grava a regra da fonte (e a do streaming no LaunchDarkly). */
async function setFeatureFlagOverride(source: FeatureFlagSource, key: string, value: unknown, reading: FeatureFlagReading | undefined): Promise<void> {
  if (value !== undefined) await ensureFeatureFlagsGroup();
  await updateRules((current) => {
    let next = current;
    const existing = findFeatureFlagRule(next, source);
    let operations = removeFeatureFlagOperations(source, getFeatureFlagRuleOperations(existing), key);
    if (value !== undefined) operations = [...operations, ...buildFeatureFlagOperations(source, key, value, reading)];
    next = replaceRule(next, existing, buildFeatureFlagRule({ existing, source, operations, engine, name: getRuleName(source, false) }));
    if (source.streamUrlPattern) {
      const existingStream = findFeatureFlagRule(next, source, true);
      let streamOperations = removeFeatureFlagOperations(source, getFeatureFlagRuleOperations(existingStream), key, true);
      if (value !== undefined) streamOperations = [...streamOperations, ...buildFeatureFlagStreamOperations(key, value)];
      next = replaceRule(next, existingStream, buildFeatureFlagRule({
        existing: existingStream, source, operations: streamOperations, engine: 'page', name: getRuleName(source, true), isStream: true,
      }));
    }
    return next;
  });
  showToast(value === undefined ? t('featureFlags.resetToast', { key }) : t('featureFlags.forcedToast', { key }));
}

async function reloadSelectedTab(): Promise<void> {
  const tabId = selectedTab === ALL_TABS ? detected[0]?.tabId : selectedTab;
  if (tabId === undefined) return;
  await chrome.tabs.reload(tabId).catch(() => showToast(t('featureFlags.reloadFailed'), 'error'));
}

// ───────────────────────────── desenho ─────────────────────────────

function renderFlagControl(item: DetectedSource, key: string, reading: FeatureFlagReading | undefined, forced: Map<string, unknown>): HTMLElement {
  const isForced = forced.has(key);
  const value = isForced ? forced.get(key) : reading?.value;
  const focusBase = `${item.source.id}|${key}`;
  const isBoolean = typeof value === 'boolean' || item.source.provider === 'unleashFrontend' || item.source.provider === 'unleashClient'
    || reading?.settingType === 0;
  if (isBoolean) {
    const input = createElement('input', {
      type: 'checkbox', role: 'switch', checked: value === true, 'data-focus-key': `${focusBase}|switch`,
      'aria-label': t('featureFlags.switchAria', { key }),
    });
    input.addEventListener('change', () => void setFeatureFlagOverride(item.source, key, input.checked, reading));
    return createElement('label', { class: 'switch' }, input, createElement('span'));
  }
  const field = createElement('input', {
    type: 'text', class: 'feature-flag-value-input mono', value: formatFeatureFlagValue(value), 'data-focus-key': `${focusBase}|input`,
    'aria-label': t('featureFlags.valueAria', { key }), title: t('featureFlags.valueTitle'),
  });
  field.addEventListener('change', () => void setFeatureFlagOverride(item.source, key, parseFeatureFlagInput(field.value), reading));
  return field;
}

function renderFlagRow(item: DetectedSource, key: string, forced: Map<string, unknown>): HTMLElement {
  const reading = item.flags.find((flag) => flag.key === key);
  const isForced = forced.has(key);
  return createElement('tr', { class: isForced ? 'is-forced' : '', 'data-flag-key': key },
    createElement('td', { class: 'mono feature-flag-key' }, key),
    createElement('td', { class: 'mono feature-flag-seen' }, reading ? formatFeatureFlagValue(reading.value) : t('featureFlags.notSeen')),
    createElement('td', { class: 'feature-flag-control' },
      createElement('div', { class: 'row' },
        renderFlagControl(item, key, reading, forced),
        isForced ? createElement('span', { class: 'badge feature-flag-forced-badge' }, t('featureFlags.forced')) : null,
        isForced
          ? createElement('button', {
            type: 'button', class: 'icon-button feature-flag-reset', 'data-focus-key': `${item.source.id}|${key}|reset`,
            'aria-label': t('featureFlags.resetAria', { key }), title: t('featureFlags.reset'),
            onclick: () => void setFeatureFlagOverride(item.source, key, undefined, reading),
          }, createIcon('undo'))
          : null,
      ),
    ),
  );
}

function renderAddFlagForm(item: DetectedSource): HTMLElement {
  const keyInput = createElement('input', { type: 'text', class: 'mono', placeholder: t('featureFlags.addKeyPlaceholder'), 'aria-label': t('featureFlags.addKeyAria') });
  const valueInput = createElement('input', { type: 'text', class: 'mono', placeholder: 'true', 'aria-label': t('featureFlags.addValueAria') });
  const form = createElement('form', { class: 'row feature-flag-add' },
    keyInput, valueInput,
    createElement('button', { type: 'submit', class: 'btn' }, createIcon('plus'), ` ${t('featureFlags.addFlag')}`),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const key = keyInput.value.trim();
    if (!key) return;
    void setFeatureFlagOverride(item.source, key, parseFeatureFlagInput(valueInput.value || 'true'), item.flags.find((flag) => flag.key === key));
  });
  return form;
}

function renderSourceCard(item: DetectedSource): HTMLElement {
  const rule = findFeatureFlagRule(rules, item.source);
  const forced = getForcedFeatureFlags(item.source, getFeatureFlagRuleOperations(rule));
  const keys = [...new Set([...item.flags.map((flag) => flag.key), ...forced.keys()])];
  const isGroupOff = groups.some((group) => group.id === FEATURE_FLAGS_GROUP_ID && !group.enabled);
  return createElement('section', { class: 'card stack feature-flag-source', 'data-source-id': item.source.id, 'aria-label': FEATURE_FLAG_PROVIDER_NAMES[item.source.provider] },
    createElement('div', { class: 'row feature-flag-source-head' },
      createElement('strong', {}, FEATURE_FLAG_PROVIDER_NAMES[item.source.provider]),
      createElement('span', { class: 'small muted mono grow feature-flag-source-label' }, item.source.label),
      forced.size ? createElement('span', { class: 'badge' }, t('featureFlags.forcedCount', { count: forced.size })) : null,
    ),
    isGroupOff ? createElement('p', { class: 'small status-warn' }, t('featureFlags.groupOff')) : null,
    keys.length === 0
      ? createElement('p', { class: 'small muted' }, t('featureFlags.noFlags'))
      : createElement('table', { class: 'feature-flag-table' },
        createElement('thead', {}, createElement('tr', {},
          createElement('th', { scope: 'col' }, t('featureFlags.columnKey')),
          createElement('th', { scope: 'col' }, t('featureFlags.columnSeen')),
          createElement('th', { scope: 'col' }, t('featureFlags.columnValue')),
        )),
        createElement('tbody', {}, ...keys.sort().map((key) => renderFlagRow(item, key, forced))),
      ),
    renderAddFlagForm(item),
  );
}

function renderCustomSourcesCard(): HTMLElement {
  const urlInput = createElement('input', { type: 'text', class: 'mono grow', placeholder: '/api/flags', 'aria-label': t('featureFlags.customUrlAria') });
  const pathInput = createElement('input', { type: 'text', class: 'mono', placeholder: 'data.flags', 'aria-label': t('featureFlags.customPathAria') });
  const form = createElement('form', { class: 'row feature-flag-custom-form' },
    urlInput, pathInput,
    createElement('button', { type: 'submit', class: 'btn' }, createIcon('plus'), ` ${t('featureFlags.customAdd')}`),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const urlContains = urlInput.value.trim();
    if (!urlContains) return;
    void saveCustomFeatureFlagSources([...customSources, { id: crypto.randomUUID(), urlContains, flagsPath: pathInput.value.trim() }]);
  });
  return createElement('details', { class: 'feature-flag-custom', open: customSources.length > 0 },
    createElement('summary', {}, t('featureFlags.customTitle')),
    createElement('p', { class: 'help' }, t('featureFlags.customHelp')),
    ...customSources.map((custom) => createElement('div', { class: 'row feature-flag-custom-item' },
      createElement('span', { class: 'mono grow' }, `${custom.urlContains} → ${custom.flagsPath || '$'}`),
      createElement('button', {
        type: 'button', class: 'icon-button', 'aria-label': t('featureFlags.customRemoveAria', { url: custom.urlContains }),
        onclick: () => void saveCustomFeatureFlagSources(customSources.filter((item) => item.id !== custom.id)),
      }, createIcon('trash', { tone: 'guard' })),
    )),
    form,
  );
}

function renderEngineSwitch(): HTMLElement {
  const buttons = (['page', 'cdp'] as const).map((value) => createElement('button', {
    type: 'button', class: engine === value ? 'active' : '', 'aria-pressed': String(engine === value), 'data-focus-key': `engine|${value}`,
    onclick: () => { engine = value; renderFeatureFlagsPanel(); },
  }, value === 'page' ? t('featureFlags.enginePage') : 'CDP'));
  return createElement('div', { class: 'segmented feature-flag-engine', role: 'group', 'aria-label': t('featureFlags.engineLabel'), title: t('featureFlags.engineHelp') }, ...buttons);
}

function renderFeatureFlagsToggle(): void {
  const toggle = document.getElementById('listen-feature-flags-toggle');
  if (!toggle) return;
  toggle.classList.toggle('is-active', isOpen);
  toggle.setAttribute('aria-expanded', String(isOpen));
  toggle.replaceChildren(createIcon('flag', { tone: 'outgoing' }), ` ${t('featureFlags.toggle')}`);
}

function renderFeatureFlagsPanel(): void {
  const container = document.getElementById('listen-feature-flags');
  renderFeatureFlagsToggle();
  if (!container) return;
  container.classList.toggle('hidden', !isOpen);
  if (!isOpen) return;
  const focusKey = getFocusedElementKey(container);
  const tabSelect = createElement('select', { 'aria-label': t('featureFlags.tabLabel'), 'data-focus-key': 'tab', class: 'feature-flag-tab-select' },
    createElement('option', { value: ALL_TABS, selected: selectedTab === ALL_TABS }, t('featureFlags.allTabs')),
    ...[...tabTitles].map(([tabId, title]) => createElement('option', { value: String(tabId), selected: selectedTab === tabId }, `#${tabId} · ${title}`)));
  tabSelect.addEventListener('change', () => {
    selectedTab = tabSelect.value === ALL_TABS ? ALL_TABS : Number(tabSelect.value);
    renderFeatureFlagsPanel();
  });
  const sources = getVisibleSources();
  container.replaceChildren(
    createElement('div', { class: 'listen-assertions-head' },
      createElement('div', { class: 'stack listen-assertions-heading' },
        createElement('h3', { class: 'listen-card-title' }, t('featureFlags.title')),
        createElement('span', { class: 'help' }, t('featureFlags.help')),
      ),
      createElement('div', { class: 'row feature-flag-tools' },
        tabSelect,
        renderEngineSwitch(),
        createElement('button', {
          type: 'button', class: 'listen-action-button', 'data-focus-key': 'reload', id: 'feature-flags-reload',
          onclick: () => void reloadSelectedTab(),
        }, createIcon('reload'), ` ${t('featureFlags.reloadTab')}`),
      ),
    ),
    sources.length === 0
      ? createElement('p', { class: 'small muted feature-flag-empty' }, t('featureFlags.empty'))
      : createElement('div', { class: 'feature-flag-sources' }, ...sources.map(renderSourceCard)),
    renderCustomSourcesCard(),
  );
  focusElementByKey(container, focusKey);
}

/** Redesenha no idioma atual. */
export function redrawFeatureFlagsPanel(): void {
  renderFeatureFlagsPanel();
}

export async function initFeatureFlagsPanel(): Promise<void> {
  [rules, groups, customSources] = await Promise.all([getRules(), getGroups(), getCustomFeatureFlagSources()]);
  document.getElementById('listen-feature-flags-toggle')?.addEventListener('click', () => {
    isOpen = !isOpen;
    renderFeatureFlagsPanel();
    if (isOpen) void scanCapturedFeatureFlags();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (STORAGE_KEYS.rules in changes) rules = (changes[STORAGE_KEYS.rules].newValue as Rule[] | undefined) ?? [];
    if (STORAGE_KEYS.groups in changes) groups = (changes[STORAGE_KEYS.groups].newValue as RuleGroup[] | undefined) ?? [];
    if (STORAGE_KEYS.featureFlagSources in changes) {
      customSources = (changes[STORAGE_KEYS.featureFlagSources].newValue as CustomFeatureFlagSource[] | undefined) ?? [];
      scheduleFeatureFlagsScan();
    }
    if (isOpen && (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes || STORAGE_KEYS.featureFlagSources in changes)) renderFeatureFlagsPanel();
  });
  new BroadcastChannel(CAPTURE_CHANNEL_NAME).addEventListener('message', (event: MessageEvent<CaptureChannelMessage>) => {
    if (event.data.type === 'exchangesCleared') {
      detected = [];
      tabTitles.clear();
      if (isOpen) renderFeatureFlagsPanel();
      return;
    }
    if (detectFeatureFlagSource(event.data.exchange.request.url, customSources)) scheduleFeatureFlagsScan();
  });
  renderFeatureFlagsToggle();
}
