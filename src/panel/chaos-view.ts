/**
 * Tela "Modo caos" do painel: falhas aleatórias (rede, 5xx, 429, truncadas, atraso) nas chamadas
 * que nenhuma regra pega, numa aba ou em domínios escolhidos, com semente para reproduzir,
 * exceções, "ligar por X min" e o contador do que o caos fez. O sorteio roda nos motores
 * (chaos-roll.ts); aqui só se edita a configuração (`STORAGE_KEYS.chaosConfig`).
 */
import { createAutoDisableBadge } from '../shared/auto-disable-badge';
import { setAutoDisableExpiry, updateAutoDisableTimers } from '../shared/auto-disable';
import {
  type ChaosConfig, type ChaosConfigError, type ChaosStats, createDefaultChaosConfig, createEmptyChaosStats, getChaosConfig, getChaosConfigError,
  getChaosStats, parseChaosDomains, parseChaosList, saveChaosStats, updateChaosConfig,
} from '../shared/chaos';
import { CHAOS_OUTCOME_KINDS, type ChaosOutcomeKind } from '../shared/chaos-roll';
import { createElement, showToast } from '../shared/dom';
import { type TranslationKey, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { isExtensionAllowedOnUrl } from '../shared/popup-model';
import { STORAGE_KEYS } from '../shared/storage';
import { createAutoDisableMenuButton } from './auto-disable-menu';
import { registerCommandProvider, showPanelView } from './command-registry';

const VIEW_ID = 'chaos-view';

export const CHAOS_KIND_LABEL_KEYS: Record<ChaosOutcomeKind, TranslationKey> = {
  failure: 'chaos.kindFailure',
  serverError: 'chaos.kindServerError',
  tooManyRequests: 'chaos.kindTooManyRequests',
  truncate: 'chaos.kindTruncate',
  delay: 'chaos.kindDelay',
};

const ERROR_KEYS: Record<ChaosConfigError, TranslationKey> = {
  percentSum: 'chaos.errorPercentSum',
  percentRange: 'chaos.errorPercentRange',
  delayRange: 'chaos.errorDelayRange',
  noDomains: 'chaos.errorNoDomains',
  invalidDomain: 'chaos.errorInvalidDomain',
  noTab: 'chaos.errorNoTab',
};

export interface ChaosViewOptions {
  /** Estado para a barra de status e o item da barra lateral (undefined = desligado). */
  onStatusChanged: (status: { total: number } | undefined) => void;
}

let options: ChaosViewOptions = { onStatusChanged: () => undefined };
let savedConfig: ChaosConfig = createDefaultChaosConfig();
/** Formulário em edição (só vai para o storage em "Ligar"/"Aplicar"). */
let form: ChaosConfig = createDefaultChaosConfig();
let isFormDirty = false;
let stats: ChaosStats | undefined;
let isWatching = false;

function getContainer(): HTMLElement | null {
  return document.getElementById(VIEW_ID);
}

async function getAllowedTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => tab.id !== undefined && isExtensionAllowedOnUrl(tab.url))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
}

function describeTarget(config: ChaosConfig, tabs: chrome.tabs.Tab[]): string {
  if (config.target.type === 'domains') return t('chaos.targetDomainsSummary', { domains: config.target.patterns.join(', ') });
  const tabId = config.target.tabId;
  const tab = tabs.find((item) => item.id === tabId);
  return t('chaos.targetTabSummary', { tab: tab ? `#${tabId} — ${tab.title || tab.url || ''}` : `#${tabId}` });
}

function reportStatus(): void {
  options.onStatusChanged(savedConfig.enabled ? { total: stats?.total ?? 0 } : undefined);
  document.querySelector('.app-rail .rail-item[data-view="chaos"]')?.classList.toggle('is-chaos-active', savedConfig.enabled);
}

/** Valida o formulário; com erro, mostra e devolve undefined. */
function readValidForm(errorBox: HTMLElement): ChaosConfig | undefined {
  const error = getChaosConfigError(form);
  if (error) {
    errorBox.textContent = t(ERROR_KEYS[error]);
    errorBox.classList.remove('hidden');
    return undefined;
  }
  errorBox.textContent = '';
  errorBox.classList.add('hidden');
  return form;
}

/** Liga (ou aplica a configuração nova ao caos já ligado). Ligar de novo zera o contador. */
async function turnOnChaosFromForm(errorBox: HTMLElement): Promise<boolean> {
  const valid = readValidForm(errorBox);
  if (!valid) return false;
  const wasEnabled = savedConfig.enabled;
  if (!wasEnabled) await saveChaosStats(createEmptyChaosStats(Date.now()));
  await updateChaosConfig(() => ({ ...valid, enabled: true }));
  isFormDirty = false;
  showToast(t(wasEnabled ? 'chaos.appliedToast' : 'chaos.turnedOnToast'));
  return true;
}

async function turnOffChaosFromView(): Promise<void> {
  await updateChaosConfig((config) => ({ ...config, enabled: false }));
  await updateAutoDisableTimers((timers) => setAutoDisableExpiry(timers, { kind: 'chaos' }, undefined));
  showToast(t('chaos.turnedOffToast'));
}

function markFormChanged(): void {
  isFormDirty = true;
}

function renderPercentField(id: string, labelKey: TranslationKey, value: number, onValue: (value: number) => void): HTMLElement {
  return createElement('label', { class: 'chaos-field', for: id },
    createElement('span', {}, t(labelKey)),
    createElement('span', { class: 'chaos-input-unit' },
      createElement('input', {
        type: 'number', id, min: 0, max: 100, step: 1, value: String(value), class: 'mono',
        oninput: (event: Event) => { onValue(Number((event.target as HTMLInputElement).value)); markFormChanged(); },
      }),
      createElement('span', { class: 'help' }, '%')),
  );
}

function renderSegmentedChoice<T extends string>(labelId: string, choices: Array<{ value: T; label: string }>, current: T, onChoose: (value: T) => void): HTMLElement {
  return createElement('div', { class: 'segmented', role: 'group', 'aria-labelledby': labelId },
    ...choices.map((choice) => createElement('button', {
      type: 'button', class: choice.value === current ? 'active' : '', 'aria-pressed': String(choice.value === current), 'data-value': choice.value,
      onclick: () => {
        onChoose(choice.value);
        markFormChanged();
        void renderChaosView().then(() => getContainer()?.querySelector<HTMLElement>(`[aria-labelledby="${labelId}"] [data-value="${choice.value}"]`)?.focus());
      },
    }, choice.label)));
}

function renderTargetFields(tabs: chrome.tabs.Tab[]): HTMLElement {
  const target = form.target;
  const tabSelect = createElement('select', { id: 'chaos-tab', 'aria-label': t('chaos.tabLabel') },
    ...tabs.map((tab) => createElement('option', { value: String(tab.id) }, `#${tab.id} — ${tab.title || tab.url || ''}`)));
  if (target.type === 'tab' && tabs.some((tab) => tab.id === target.tabId)) tabSelect.value = String(target.tabId);
  else if (target.type === 'tab' && tabs[0]?.id !== undefined) form.target = { type: 'tab', tabId: tabs[0].id, tabTitle: tabs[0].title };
  tabSelect.addEventListener('change', () => {
    const tab = tabs.find((item) => String(item.id) === tabSelect.value);
    if (tab?.id !== undefined) form.target = { type: 'tab', tabId: tab.id, tabTitle: tab.title };
    markFormChanged();
  });
  const domains = createElement('textarea', {
    id: 'chaos-domains', rows: 2, class: 'mono', placeholder: 'api.meusite.com, *.staging.dev', 'aria-describedby': 'chaos-domains-help',
    oninput: (event: Event) => { form.target = { type: 'domains', patterns: parseChaosDomains((event.target as HTMLTextAreaElement).value) }; markFormChanged(); },
  });
  domains.value = target.type === 'domains' ? target.patterns.join('\n') : '';
  return createElement('div', { class: 'stack chaos-target' },
    createElement('span', { id: 'chaos-target-label', class: 'chaos-label' }, t('chaos.targetLabel')),
    renderSegmentedChoice('chaos-target-label', [
      { value: 'tab', label: t('chaos.targetTab') },
      { value: 'domains', label: t('chaos.targetDomains') },
    ], target.type, (value) => {
      form.target = value === 'tab' ? { type: 'tab', tabId: tabs[0]?.id ?? -1, tabTitle: tabs[0]?.title } : { type: 'domains', patterns: [] };
    }),
    target.type === 'tab'
      ? (tabs.length ? tabSelect : createElement('p', { class: 'help' }, t('chaos.noTabs')))
      : createElement('div', { class: 'stack' }, domains, createElement('span', { id: 'chaos-domains-help', class: 'help' }, t('chaos.domainsHelp'))),
    createElement('span', { class: 'help' }, t('chaos.targetHelp')),
  );
}

function renderStatsCard(): HTMLElement {
  const current = stats;
  return createElement('section', { class: 'card chaos-card', 'aria-labelledby': 'chaos-stats-title' },
    createElement('div', { class: 'row' },
      createElement('h3', { id: 'chaos-stats-title', class: 'chaos-label grow' }, t('chaos.statsTitle')),
      createElement('button', {
        type: 'button', class: 'btn btn-sm', id: 'chaos-open-log', onclick: () => showPanelView('log'),
      }, t('chaos.openLog')),
      createElement('button', {
        type: 'button', class: 'btn btn-sm', id: 'chaos-reset-stats',
        onclick: () => void saveChaosStats(createEmptyChaosStats(Date.now())).then(() => showToast(t('chaos.statsResetToast'))),
      }, t('chaos.resetStats'))),
    createElement('p', { class: 'chaos-stats-total', id: 'chaos-stats-total' }, t('chaos.statsTotal', { count: current?.total ?? 0 })),
    createElement('ul', { class: 'chaos-stats-list' },
      ...CHAOS_OUTCOME_KINDS.map((kind) => createElement('li', { 'data-kind': kind },
        createElement('span', { class: 'grow' }, t(CHAOS_KIND_LABEL_KEYS[kind])),
        createElement('strong', { class: 'mono' }, String(current?.byKind[kind] ?? 0))))),
    createElement('p', { class: 'help' }, t('chaos.statsHelp')),
  );
}

/** Desenha a tela inteira. */
export async function renderChaosView(): Promise<void> {
  const container = getContainer();
  if (!container) return;
  const tabs = await getAllowedTabs();
  const errorBox = createElement('p', { class: 'small status-error hidden', role: 'alert', id: 'chaos-error' });
  const isOn = savedConfig.enabled;

  const statusBanner = createElement('div', { class: `chaos-status ${isOn ? 'is-on' : ''}`, role: 'status', id: 'chaos-status' },
    createIcon('zap', { size: 16 }),
    createElement('span', { class: 'grow' },
      createElement('strong', {}, isOn ? t('chaos.statusOn') : t('chaos.statusOff')),
      isOn ? ` · ${describeTarget(savedConfig, tabs)} · ${t(savedConfig.engine === 'cdp' ? 'timeTravel.engineCdp' : 'timeTravel.enginePage')}` : ''),
    createAutoDisableBadge({ kind: 'chaos' }),
    isOn ? createElement('button', { type: 'button', class: 'btn btn-danger', id: 'chaos-turn-off', onclick: () => void turnOffChaosFromView() },
      createIcon('square'), ` ${t('chaos.turnOff')}`) : null,
  );

  const engineField = createElement('div', { class: 'stack' },
    createElement('span', { id: 'chaos-engine-label', class: 'chaos-label' }, t('chaos.engineLabel')),
    renderSegmentedChoice('chaos-engine-label', [
      { value: 'page', label: t('timeTravel.enginePage') },
      { value: 'cdp', label: t('timeTravel.engineCdp') },
    ], form.engine, (value) => { form.engine = value; }),
    createElement('span', { class: 'help' }, t(form.engine === 'cdp' ? 'chaos.engineCdpHelp' : 'chaos.enginePageHelp')),
  );

  const percentGrid = createElement('div', { class: 'chaos-grid' },
    renderPercentField('chaos-failure', 'chaos.failurePercent', form.failurePercent, (value) => { form.failurePercent = value; }),
    renderPercentField('chaos-server-error', 'chaos.serverErrorPercent', form.serverErrorPercent, (value) => { form.serverErrorPercent = value; }),
    renderPercentField('chaos-too-many', 'chaos.tooManyRequestsPercent', form.tooManyRequestsPercent, (value) => { form.tooManyRequestsPercent = value; }),
    renderPercentField('chaos-truncate', 'chaos.truncatePercent', form.truncatePercent, (value) => { form.truncatePercent = value; }),
    renderPercentField('chaos-delay', 'chaos.delayPercent', form.delayPercent, (value) => { form.delayPercent = value; }),
    createElement('div', { class: 'chaos-field' },
      createElement('span', { id: 'chaos-delay-range-label' }, t('chaos.delayRange')),
      createElement('span', { class: 'chaos-input-unit', role: 'group', 'aria-labelledby': 'chaos-delay-range-label' },
        createElement('input', {
          type: 'number', id: 'chaos-delay-min', min: 0, step: 50, value: String(form.delayMinMs), class: 'mono', 'aria-label': t('chaos.delayMin'),
          oninput: (event: Event) => { form.delayMinMs = Number((event.target as HTMLInputElement).value); markFormChanged(); },
        }),
        createElement('span', { class: 'help' }, '–'),
        createElement('input', {
          type: 'number', id: 'chaos-delay-max', min: 0, step: 50, value: String(form.delayMaxMs), class: 'mono', 'aria-label': t('chaos.delayMax'),
          oninput: (event: Event) => { form.delayMaxMs = Number((event.target as HTMLInputElement).value); markFormChanged(); },
        }),
        createElement('span', { class: 'help' }, 'ms'))),
  );

  const seedInput = createElement('input', {
    type: 'text', id: 'chaos-seed', class: 'mono', value: form.seed, placeholder: t('chaos.seedPlaceholder'), 'aria-describedby': 'chaos-seed-help',
    oninput: (event: Event) => { form.seed = (event.target as HTMLInputElement).value; markFormChanged(); },
  });
  const exceptionsInput = createElement('textarea', {
    id: 'chaos-exceptions', rows: 3, class: 'mono', 'aria-describedby': 'chaos-exceptions-help',
    oninput: (event: Event) => { form.exceptions = parseChaosList((event.target as HTMLTextAreaElement).value); markFormChanged(); },
  });
  exceptionsInput.value = form.exceptions.join('\n');

  const actions = createElement('div', { class: 'row wrap chaos-actions' },
    createElement('button', {
      type: 'button', class: 'btn btn-primary', id: 'chaos-turn-on', onclick: () => void turnOnChaosFromForm(errorBox),
    }, createIcon('zap'), ` ${isOn ? t('chaos.apply') : t('chaos.turnOn')}`),
    createAutoDisableMenuButton({ kind: 'chaos' }, { beforeStart: () => turnOnChaosFromForm(errorBox) }),
    createElement('button', {
      type: 'button', class: 'btn', id: 'chaos-reset-form',
      onclick: () => {
        form = { ...createDefaultChaosConfig(), target: form.target, engine: form.engine };
        markFormChanged();
        void renderChaosView().then(() => getContainer()?.querySelector<HTMLElement>('#chaos-reset-form')?.focus());
      },
    }, t('chaos.resetForm')),
  );

  const focused = document.activeElement instanceof HTMLElement && container.contains(document.activeElement) ? document.activeElement.id : '';
  container.replaceChildren(createElement('div', { class: 'chaos-view stack' },
    createElement('div', {},
      createElement('h2', {}, t('chaos.title')),
      createElement('p', { class: 'help' }, t('chaos.viewSubtitle'))),
    statusBanner,
    createElement('section', { class: 'card chaos-card', 'aria-labelledby': 'chaos-config-title' },
      createElement('h3', { id: 'chaos-config-title', class: 'chaos-label' }, t('chaos.configTitle')),
      createElement('div', { class: 'chaos-two-columns' }, renderTargetFields(tabs), engineField),
      createElement('span', { class: 'chaos-label' }, t('chaos.failuresLabel')),
      percentGrid,
      createElement('span', { class: 'help' }, t('chaos.percentHelp')),
      createElement('div', { class: 'chaos-two-columns' },
        createElement('label', { class: 'chaos-field', for: 'chaos-seed' },
          createElement('span', {}, t('chaos.seedLabel')), seedInput,
          createElement('span', { id: 'chaos-seed-help', class: 'help' }, t('chaos.seedHelp'))),
        createElement('label', { class: 'chaos-field', for: 'chaos-exceptions' },
          createElement('span', {}, t('chaos.exceptionsLabel')), exceptionsInput,
          createElement('span', { id: 'chaos-exceptions-help', class: 'help' }, t('chaos.exceptionsHelp')))),
      errorBox,
      actions),
    renderStatsCard(),
  ));
  if (focused) container.querySelector<HTMLElement>(`#${CSS.escape(focused)}`)?.focus();
  reportStatus();
}

/** Só o contador mudou: troca os números sem redesenhar o formulário (o foco fica onde está). */
function renderStatsOnly(): void {
  const card = getContainer()?.querySelector('#chaos-stats-title')?.closest('section');
  if (card) card.replaceWith(renderStatsCard());
  reportStatus();
}

async function loadChaosState(): Promise<void> {
  [savedConfig, stats] = await Promise.all([getChaosConfig(), getChaosStats()]);
  if (!isFormDirty) form = structuredClone(savedConfig);
}

/** Monta a tela e segue as mudanças (configuração, contador, abas). */
export async function initChaosView(viewOptions: ChaosViewOptions): Promise<void> {
  options = viewOptions;
  await loadChaosState();
  await renderChaosView();
  if (isWatching) return;
  isWatching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.chaosConfig in changes) {
      void loadChaosState().then(renderChaosView);
    } else if (area === 'session' && STORAGE_KEYS.chaosStats in changes) {
      stats = changes[STORAGE_KEYS.chaosStats].newValue as ChaosStats | undefined;
      renderStatsOnly();
    }
  });
  chrome.tabs.onRemoved.addListener(() => void renderChaosView());
  registerCommandProvider('chaos', () => [{
    id: 'chaos.toggle', category: 'navigate', icon: 'zap', iconTone: savedConfig.enabled ? 'guard' : 'outgoing',
    title: t(savedConfig.enabled ? 'chaos.commandTurnOff' : 'chaos.commandOpen'),
    keywords: ['chaos', 'caos', 'falha', 'random', 'aleatório', '500', '429'],
    run: async () => {
      if (savedConfig.enabled) await turnOffChaosFromView();
      showPanelView('chaos');
    },
  }]);
}

/** Idioma trocado: redesenha com os textos novos. */
export function redrawChaosView(): void {
  void renderChaosView();
}
