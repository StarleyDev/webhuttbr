/**
 * Aba "Escuta" do painel: liga/desliga a gravação, lista o tráfego gravado e cria
 * regras a partir de uma requisição com um clique.
 */
import {
  CAPTURE_CHANNEL_NAME,
  type CaptureChannelMessage,
  clearCapturedExchanges,
  getCapturedExchangeBodies,
  getCapturedExchanges,
} from '../shared/capture-db';
import { buildRulePartialFromExchange, convertExchangeToCurlRequest } from '../shared/capture-to-rule';
import { buildCurlCommand } from '../shared/curl-parser';
import { createElement, downloadJsonFile, formatTime, getElementById, showToast } from '../shared/dom';
import { focusElementByKey, getFocusedElementKey, moveFocusBetweenItems } from '../shared/dom';
import { buildHarFromExchanges } from '../shared/har-export';
import { maskCapturedExchange, maskCapturedExchangeBodies, maskCurlRequest, maskSensitiveText } from '../shared/sensitive-data';
import { createIcon } from '../shared/icons';
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { t, type TranslationKey } from '../shared/i18n';
import { isGraphqlUrl } from '../shared/panel-lists';
import { getGraphqlOperationNames } from '../shared/request-transform';
import { STORAGE_KEYS, getListenState, saveListenState } from '../shared/storage';
import { buildStreamMockRulePartial } from '../shared/stream-capture';
import {
  buildTrafficAssertionFromExchange, evaluateTrafficAssertions, getFailedCheckCount, hasBodyCheck, isAssertionMatchingExchange,
} from '../shared/traffic-assertions';
import { NETWORK_FAILURE_ERROR } from '../shared/types';
import type {
  AssertionResult, CapturedExchange, CapturedExchangeBodies, CapturedStreamMessage, ListenState, Rule, RuleGroup, RuleMode, RuleScope,
  TrafficAssertion,
} from '../shared/types';
import {
  createAssertion, describeAssertionCheck, describeAssertionFailure, initAssertionsPanel, redrawAssertionsPanel,
  refreshAssertionFailureCounts,
} from './assertions-panel';
import { createMaskedDataNotice, getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';
import type { OpenTabOption } from './rule-editor';
import { openSaveToCollectionDialog } from './save-to-collection-dialog';
import { createCopyAsButton } from './copy-as-menu';
import { registerCommandProvider, showPanelView } from './command-registry';
import { isProtobufExchange } from '../shared/protobuf-exchange';
import { renderProtobufInspectorCard } from './protobuf-inspector';
import { renderFailureExplainButton } from './failure-explainer';
import { renderContractActionButtons, renderJsonShapeDiffTable } from './json-contract';
import { isAnalyticsUrl } from '../shared/analytics-hits';
import {
  clearAnalyticsPanelCache, getAnalyticsBadgeText, initAnalyticsPanel, openAnalyticsPanel, redrawAnalyticsPanel, renderAnalyticsInspectorCard,
  scheduleAnalyticsPanelRender,
} from './analytics-panel';
import { renderJwtInspectorCards } from './jwt-inspector';
import { openEnvironmentCompareDialog } from './environment-compare-dialog';
import { renderCorsDiagnosisCard } from './cors-diagnosis-card';

export interface ListenViewOptions {
  getOpenTabs: () => OpenTabOption[];
  getGroups: () => RuleGroup[];
  onCreateGroup: (name: string) => Promise<RuleGroup>;
  /** Abre o editor com uma regra nova já preenchida. */
  onCreateRule: (partial: Partial<Rule>) => void;
  /** Total de requisições gravadas mudou (contador da aba Escuta). */
  onExchangeCountChanged: (count: number) => void;
  /** Total de requisições com asserção falhando mudou (✕ no contador da aba Escuta). */
  onAssertionFailureCountChanged: (count: number) => void;
  /** Aba fixa (painel do DevTools): só o tráfego dela, e a gravação começa nela. */
  fixedTabId?: number;
}

/**
 * Filtros de tipo; os tipos vêm do CDP (document, script…) ou do motor página (fetch, xhr).
 * `matchesUrl` filtra pela URL em vez do tipo (GraphQL).
 */
const TYPE_FILTERS: Record<string, {
  labelKey: TranslationKey; types: string[] | null; matchesUrl?: (url: string) => boolean; matchesExchange?: (exchange: CapturedExchange) => boolean;
}> = {
  all: { labelKey: 'listen.typeAll', types: null },
  api: { labelKey: 'listen.typeApi', types: ['fetch', 'xhr'] },
  graphql: { labelKey: 'listen.typeGraphql', types: null, matchesUrl: isGraphqlUrl },
  document: { labelKey: 'listen.typeDocument', types: ['document'] },
  script: { labelKey: 'listen.typeScript', types: ['script'] },
  stylesheet: { labelKey: 'listen.typeStylesheet', types: ['stylesheet'] },
  image: { labelKey: 'listen.typeImage', types: ['image'] },
  stream: { labelKey: 'listen.typeStream', types: ['websocket', 'eventsource'] },
  other: { labelKey: 'listen.typeOther', types: [] },
  grpc: { labelKey: 'listen.typeGrpc', types: null, matchesExchange: isProtobufExchange },
  analytics: { labelKey: 'listen.typeAnalytics', types: null, matchesUrl: isAnalyticsUrl },
};
/** Faixas de status; `failed` = sem resposta (erro de rede, bloqueada, cancelada). */
const STATUS_FILTERS: Record<string, { labelKey: TranslationKey; matches: (exchange: CapturedExchange) => boolean }> = {
  all: { labelKey: 'listen.statusAll', matches: () => true },
  '2xx': { labelKey: 'listen.status2xx', matches: (e) => isStatusInFamily(e, 2) },
  '3xx': { labelKey: 'listen.status3xx', matches: (e) => isStatusInFamily(e, 3) },
  '4xx': { labelKey: 'listen.status4xx', matches: (e) => isStatusInFamily(e, 4) },
  '5xx': { labelKey: 'listen.status5xx', matches: (e) => isStatusInFamily(e, 5) },
  failed: { labelKey: 'listen.statusFailed', matches: (e) => !!e.error && !e.response },
};

function isStatusInFamily(exchange: CapturedExchange, family: number): boolean {
  return !!exchange.response && Math.floor(exchange.response.status / 100) === family;
}

/**
 * Atalhos da barra de filtros (os chips com contagem). Combinam com a busca, o tipo e a faixa de
 * status; `errors` inclui as requisições sem resposta (falha de rede).
 */
type QuickFilterId = 'all' | 'applied' | 'errors' | 'graphql' | 'assertions';
const QUICK_FILTERS: Record<QuickFilterId, { getLabel: (count: number) => string; matches: (exchange: CapturedExchange) => boolean }> = {
  all: { getLabel: (count) => t('listen.filterAll', { count }), matches: () => true },
  applied: { getLabel: (count) => t('listen.filterApplied', { count }), matches: (e) => !!e.appliedRuleId },
  errors: { getLabel: (count) => `4xx / 5xx (${count})`, matches: (e) => !!e.error || (e.response?.status ?? 0) >= 400 },
  graphql: { getLabel: (count) => `GraphQL (${count})`, matches: (e) => isGraphqlUrl(e.request.url) },
  // Só aparece com alguma asserção cadastrada.
  assertions: { getLabel: (count) => t('assertions.filterFailed', { count }), matches: (e) => getExchangeFailedCheckCount(e.id) > 0 },
};

/** Erro gravado, com o código de falha de rede (vindo do mundo da página) traduzido. */
function getExchangeErrorText(error: string): string {
  return error === NETWORK_FAILURE_ERROR ? t('listen.networkFailure') : error;
}

const KNOWN_TYPES = new Set(['fetch', 'xhr', 'document', 'script', 'stylesheet', 'image', 'websocket', 'eventsource']);
const MAX_VISIBLE_ROWS = 600;
const NO_GROUP_VALUE = '';
const NEW_GROUP_VALUE = '__new__';

let options: ListenViewOptions;
let exchanges: CapturedExchange[] = [];
let selectedExchangeId: string | undefined;
let listenState: ListenState;
let targetGroupId = NO_GROUP_VALUE;
let renderScheduled = false;
let quickFilter: QuickFilterId = 'all';
/** Nome da operação GraphQL por requisição (do body, lido uma vez); '' = sem nome. */
const graphqlOperationNames = new Map<string, string>();
const graphqlOperationNamesLoading = new Set<string>();
/** Asserções cadastradas (assertions-panel.ts) e o resultado delas em cada requisição gravada que casam. */
let trafficAssertions: TrafficAssertion[] = [];
let assertionResultsByExchangeId = new Map<string, AssertionResult[]>();
/** Reavaliação completa em andamento: uma mais nova cancela a anterior. */
let assertionEvaluationGeneration = 0;

// ───────────────────────────── asserções ─────────────────────────────

function getExchangeFailedCheckCount(exchangeId: string): number {
  return getFailedCheckCount(assertionResultsByExchangeId.get(exchangeId) ?? []);
}

/** Requisições gravadas em que a asserção falhou (contagem na lista de asserções). */
function getFailedExchangeCountForAssertion(assertionId: string): number {
  let count = 0;
  for (const results of assertionResultsByExchangeId.values()) {
    if (results.some((result) => result.assertionId === assertionId && result.failedCount > 0)) count++;
  }
  return count;
}

/** Roda as asserções que casam com a requisição; o body só é lido quando algum check precisa. */
async function getExchangeAssertionResults(exchange: CapturedExchange): Promise<AssertionResult[]> {
  const matching = trafficAssertions.filter((assertion) => isAssertionMatchingExchange(assertion, exchange));
  if (matching.length === 0) return [];
  const bodies = matching.some(hasBodyCheck) ? await getCapturedExchangeBodies(exchange.id).catch(() => undefined) : undefined;
  return evaluateTrafficAssertions(matching, exchange, bodies);
}

/** Resultados mudaram: contador da aba, selos da lista, contagens da seção e o inspetor. */
function showAssertionResultsChanged(changedExchangeId?: string): void {
  let failedExchangeCount = 0;
  for (const results of assertionResultsByExchangeId.values()) if (getFailedCheckCount(results) > 0) failedExchangeCount++;
  options.onAssertionFailureCountChanged(failedExchangeCount);
  scheduleExchangeListRender();
  refreshAssertionFailureCounts();
  if (selectedExchangeId && (changedExchangeId === undefined || changedExchangeId === selectedExchangeId)) void renderExchangeDetail();
}

async function evaluateExchangeAssertions(exchange: CapturedExchange): Promise<void> {
  if (trafficAssertions.length === 0) return;
  const generation = assertionEvaluationGeneration;
  const results = await getExchangeAssertionResults(exchange);
  if (generation !== assertionEvaluationGeneration) return;
  if (results.length) assertionResultsByExchangeId.set(exchange.id, results);
  else assertionResultsByExchangeId.delete(exchange.id);
  if (results.length) showAssertionResultsChanged(exchange.id);
}

/** Asserções mudaram (ou a lista foi relida): reavalia todo o tráfego gravado. */
async function reevaluateAllExchangeAssertions(): Promise<void> {
  const generation = ++assertionEvaluationGeneration;
  const next = new Map<string, AssertionResult[]>();
  if (trafficAssertions.some((assertion) => assertion.enabled)) {
    for (const exchange of [...exchanges]) {
      const results = await getExchangeAssertionResults(exchange);
      if (generation !== assertionEvaluationGeneration) return;
      if (results.length) next.set(exchange.id, results);
    }
  }
  assertionResultsByExchangeId = next;
  showAssertionResultsChanged();
}

function formatSize(size: number | undefined): string {
  if (size === undefined) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** Requisições que passam pela busca, pelo tipo e pela faixa de status (sem o chip). */
function getExchangesMatchingSearchAndSelects(): CapturedExchange[] {
  const search = getElementById<HTMLInputElement>('listen-search').value.trim().toLowerCase();
  const typeFilter = TYPE_FILTERS[getElementById<HTMLSelectElement>('listen-type-filter').value] ?? TYPE_FILTERS.all;
  const statusFilter = STATUS_FILTERS[getElementById<HTMLSelectElement>('listen-status-filter').value] ?? STATUS_FILTERS.all;
  return exchanges.filter((exchange) => {
    if (search && !exchange.request.url.toLowerCase().includes(search) && !exchange.request.method.toLowerCase().includes(search)) {
      return false;
    }
    if (typeFilter.matchesUrl && !typeFilter.matchesUrl(exchange.request.url)) return false;
    if (typeFilter.matchesExchange && !typeFilter.matchesExchange(exchange)) return false;
    if (typeFilter.types) {
      const type = exchange.resourceType;
      const matchesType = typeFilter.types.length === 0 ? !KNOWN_TYPES.has(type) : typeFilter.types.includes(type);
      if (!matchesType) return false;
    }
    return statusFilter.matches(exchange);
  });
}

function getFilteredExchanges(): CapturedExchange[] {
  return getExchangesMatchingSearchAndSelects().filter(QUICK_FILTERS[quickFilter].matches);
}

/** No DevTools só entra o tráfego da aba inspecionada. */
function isExchangeInFixedTab(exchange: CapturedExchange): boolean {
  return options.fixedTabId === undefined || exchange.tabId === options.fixedTabId;
}

/** Escopo da gravação preso à aba do DevTools (undefined no painel comum). */
function getFixedListenScope(): Extract<ListenState['scope'], { type: 'tab' }> | undefined {
  if (options.fixedTabId === undefined) return undefined;
  const tab = options.getOpenTabs().find((openTab) => openTab.id === options.fixedTabId);
  return { type: 'tab', tabId: options.fixedTabId, tabTitle: tab?.title, tabUrl: tab?.url };
}

// ───────────────────────────── controles ─────────────────────────────

function renderListenControls(): void {
  const container = getElementById('listen-controls');
  const openTabs = options.getOpenTabs();
  const isActive = listenState.active;
  const fixedScope = getFixedListenScope();

  const scopeSelect = fixedScope ? createElement('select', { disabled: true, title: t('devtools.listenScopeTitle') },
    createElement('option', { value: String(fixedScope.tabId), selected: true }, t('devtools.listenScope', { tabId: fixedScope.tabId })),
  ) : createElement('select', {
    disabled: isActive,
    title: t('listen.allTabs'),
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      const tab = openTabs.find((openTab) => String(openTab.id) === value);
      listenState.scope = tab ? { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url } : { type: 'global' };
    },
  },
    createElement('option', { value: 'global', selected: listenState.scope.type === 'global' }, t('listen.allTabs')),
    ...openTabs.map((tab) =>
      createElement('option', {
        value: String(tab.id),
        selected: listenState.scope.type === 'tab' && listenState.scope.tabId === tab.id,
      }, `${tab.title || tab.url} (#${tab.id})`),
    ),
  );

  const engineSelect = createElement('select', {
    disabled: isActive,
    title: t('listen.engineTitle'),
    onchange: (e: Event) => { listenState.engine = (e.target as HTMLSelectElement).value as ListenState['engine']; },
  },
    createElement('option', { value: 'page', selected: listenState.engine === 'page' }, t('editor.enginePage')),
    createElement('option', { value: 'cdp', selected: listenState.engine === 'cdp' }, t('editor.engineCdp')),
  );

  const toggleButton = createElement('button', {
    class: `listen-action-button ${isActive ? 'is-recording' : 'listen-action-button-primary'}`,
    onclick: async () => {
      const next: ListenState = isActive
        ? { ...listenState, active: false }
        : { ...listenState, active: true, startedAt: Date.now(), ...(fixedScope ? { scope: fixedScope } : {}) };
      await saveListenState(next);
    },
  }, createIcon(isActive ? 'square' : 'radio'), ` ${isActive ? t('listen.stop') : t('listen.start')}`);

  const groups = options.getGroups();
  const groupSelect = createElement('select', {
    title: t('listen.targetGroupTitle'),
    onchange: async (e: Event) => {
      const select = e.target as HTMLSelectElement;
      if (select.value === NEW_GROUP_VALUE) {
        const name = await showPromptDialog({
          title: t('dialog.newGroupTitle'), label: t('editor.promptNewGroup'), confirmLabel: t('dialog.createGroup'),
        });
        targetGroupId = name ? (await options.onCreateGroup(name)).id : targetGroupId;
        renderListenControls();
      } else {
        targetGroupId = select.value;
      }
    },
  },
    createElement('option', { value: NO_GROUP_VALUE, selected: targetGroupId === NO_GROUP_VALUE }, t('listen.targetNoGroup')),
    ...groups.map((g) => createElement('option', { value: g.id, selected: g.id === targetGroupId }, t('listen.targetGroup', { name: g.name }))),
    createElement('option', { value: NEW_GROUP_VALUE }, t('editor.newGroupOption')),
  );

  const status = isActive
    ? createElement('span', { class: 'listen-recording-status is-recording' },
        (listenState.scope.type === 'tab'
          ? t('listen.recordingTab', { tabId: listenState.scope.tabId })
          : t('popup.recordingAllTabs'))
        + (listenState.engine === 'cdp' ? ` ${t('listen.fullModeSuffix')}` : ''))
    : createElement('span', { class: 'listen-recording-status' }, t('listen.stopped'));

  container.replaceChildren(
    toggleButton, scopeSelect, engineSelect, status,
    createElement('div', { class: 'grow' }),
    groupSelect,
    createElement('button', {
      class: 'listen-action-button',
      onclick: async () => {
        if (!await showConfirmDialog({
          title: t('dialog.clearCaptureTitle'), message: t('listen.confirmClear'), confirmLabel: t('dialog.erase'), tone: 'danger',
        })) return;
        await clearCapturedExchanges();
        // Avisa o popup e o service worker (badge de asserções) que a escuta foi limpa.
        const message: CaptureChannelMessage = { type: 'exchangesCleared' };
        new BroadcastChannel(CAPTURE_CHANNEL_NAME).postMessage(message);
        exchanges = [];
        graphqlOperationNames.clear();
        clearAnalyticsPanelCache();
        assertionResultsByExchangeId.clear();
        showAssertionResultsChanged();
        options.onExchangeCountChanged(0);
        selectedExchangeId = undefined;
        renderExchangeList();
        void renderExchangeDetail();
      },
    }, createIcon('eraser', { tone: 'guard' }), ` ${t('listen.clear')}`),
  );
}

/** Chips "Todos / Alteradas por regra / 4xx-5xx / GraphQL", com a contagem do que a busca e os seletores deixam. */
function renderQuickFilters(matching: CapturedExchange[]): void {
  getElementById('listen-quick-filters').replaceChildren(
    ...(Object.keys(QUICK_FILTERS) as QuickFilterId[]).filter((id) => id !== 'assertions' || trafficAssertions.length > 0).map((id) => {
      const filter = QUICK_FILTERS[id];
      const isActive = id === quickFilter;
      return createElement('button', {
        type: 'button',
        class: `listen-chip ${isActive ? 'is-active' : ''}`,
        'data-quick-filter': id,
        'aria-pressed': String(isActive),
        onclick: () => {
          quickFilter = id;
          renderExchangeList();
        },
      }, filter.getLabel(matching.filter(filter.matches).length));
    }),
  );
}

/** "Exportar HAR", com "(mascarado)" quando a Máscara LGPD está ligada. */
function renderExportHarButton(): void {
  getElementById('listen-export-har').replaceChildren(
    createIcon('upload', { tone: 'outgoing' }),
    ` ${t(isSensitiveDataMaskEnabled() ? 'listen.exportHarMasked' : 'listen.exportHar')}`,
  );
}

// ───────────────────────────── lista ─────────────────────────────

/** URL como a lista mostra: mascarada com a Máscara LGPD ligada (a busca usa a original). */
function getDisplayedUrl(url: string): string {
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(url) : url;
}

/** Tom da pílula de status: verde (2xx), amarelo (3xx), vermelho (4xx, 5xx e falha). */
function getStatusTone(exchange: CapturedExchange): 'ok' | 'warn' | 'error' {
  if (exchange.error || !exchange.response) return 'error';
  return exchange.response.status >= 400 ? 'error' : exchange.response.status >= 300 ? 'warn' : 'ok';
}

function getStatusLabel(exchange: CapturedExchange): string {
  if (exchange.stream) return getStreamStatusLabel(exchange);
  return exchange.error ? t('listen.error') : String(exchange.response?.status ?? '…');
}

/** Conexão WebSocket/SSE: aberta, fechada (com o código no WebSocket) ou falhou. */
function getStreamStatusLabel(exchange: CapturedExchange): string {
  const stream = exchange.stream!;
  if (exchange.error) return t('listen.error');
  if (stream.isOpen) return t('listen.streamOpen');
  if (stream.openedAt === undefined) return '…';
  return stream.closeCode === undefined ? t('listen.streamClosed') : t('listen.streamClosedCode', { code: stream.closeCode });
}

/** WS/SSE no lugar do método nas conexões. */
function getExchangeMethodLabel(exchange: CapturedExchange): string {
  if (!exchange.stream) return exchange.request.method;
  return exchange.stream.protocol === 'websocket' ? 'WS' : 'SSE';
}

function getMethodClass(method: string): string {
  return `method-${method.toLowerCase()}`;
}

/**
 * Nome da operação GraphQL (GET: da URL; POST: do body, carregado uma vez e guardado). Enquanto o
 * body não chega devolve '' e a lista é redesenhada quando ele chegar.
 */
function getGraphqlOperationName(exchange: CapturedExchange): string {
  const cached = graphqlOperationNames.get(exchange.id);
  if (cached !== undefined) return cached;
  const fromUrl = getGraphqlOperationNames(exchange.request.url, undefined)[0];
  if (fromUrl || !exchange.request.hasBody) {
    graphqlOperationNames.set(exchange.id, fromUrl ?? '');
    return fromUrl ?? '';
  }
  if (!graphqlOperationNamesLoading.has(exchange.id)) {
    graphqlOperationNamesLoading.add(exchange.id);
    void getCapturedExchangeBodies(exchange.id).then((bodies) => {
      graphqlOperationNamesLoading.delete(exchange.id);
      const names = getGraphqlOperationNames(exchange.request.url, bodies?.requestBody);
      graphqlOperationNames.set(exchange.id, names.join(', '));
      if (names.length) scheduleExchangeListRender();
    });
  }
  return '';
}

function selectExchange(exchangeId: string): void {
  selectedExchangeId = exchangeId;
  renderExchangeList();
  void renderExchangeDetail();
}

function renderExchangeItem(exchange: CapturedExchange): HTMLElement {
  const url = getDisplayedUrl(exchange.request.url);
  const isGraphql = isGraphqlUrl(exchange.request.url);
  const operationName = isGraphql ? getGraphqlOperationName(exchange) : '';
  const duration = exchange.stream
    ? ` • ${t('listen.streamMessageCount', { count: exchange.stream.messageCount })}`
    : exchange.durationMs === undefined ? '' : ` • ${exchange.durationMs} ms`;
  const size = formatSize(exchange.response?.size);
  const failedChecks = getExchangeFailedCheckCount(exchange.id);
  const analyticsBadge = getAnalyticsBadgeText(exchange);
  return createElement('div', {
    class: `listen-item ${exchange.id === selectedExchangeId ? 'is-selected' : ''}`,
    role: 'button',
    tabindex: '0',
    'data-exchange-id': exchange.id,
    'data-focus-key': `exchange:${exchange.id}`,
    'aria-current': exchange.id === selectedExchangeId ? 'true' : undefined,
    title: [exchange.resourceType, size].filter(Boolean).join(' · '),
    onclick: () => selectExchange(exchange.id),
    onkeydown: (e: Event) => {
      if (e instanceof KeyboardEvent && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        selectExchange(exchange.id);
      } else if (e instanceof KeyboardEvent) {
        // Setas ↑/↓ andam pela lista (Enter abre o detalhe).
        moveFocusBetweenItems(getElementById('listen-list'), '.listen-item', e);
      }
    },
  },
    createElement('div', { class: 'listen-item-top' },
      createElement('div', { class: 'listen-item-badges' },
        createElement('span', {
          class: `listen-method ${exchange.stream ? 'listen-method-stream' : getMethodClass(exchange.request.method)}`,
        }, getExchangeMethodLabel(exchange)),
        createElement('span', { class: `listen-status-pill is-${getStatusTone(exchange)}` }, getStatusLabel(exchange)),
        failedChecks > 0 && createElement('span', {
          class: 'listen-assertion-badge', title: t('assertions.failedChecksTitle', { count: failedChecks }),
        }, `✕ ${failedChecks}`),
        exchange.appliedRuleName && createElement('span', {
          class: 'listen-intercepted-badge', title: t('listen.appliedRuleLabel') + ' ' + exchange.appliedRuleName,
        }, t('listen.interceptedBadge')),
        isGraphql && createElement('span', { class: 'listen-graphql-badge', title: t('listen.graphqlBadgeTitle') },
          operationName ? `GQL: ${operationName}` : 'GQL'),
        analyticsBadge && createElement('span', { class: 'listen-graphql-badge listen-analytics-badge', title: t('analytics.badgeTitle') }, analyticsBadge),
      ),
      createElement('span', { class: 'listen-item-meta' }, `${formatTime(exchange.startedAt)}${duration}`),
    ),
    createElement('div', { class: 'listen-item-url', title: url }, url),
  );
}

function renderExchangeList(): void {
  const container = getElementById('listen-list');
  const matching = getExchangesMatchingSearchAndSelects();
  const filtered = matching.filter(QUICK_FILTERS[quickFilter].matches);
  renderQuickFilters(matching);
  scheduleAnalyticsPanelRender();
  getElementById('listen-count').textContent = t('listen.count', { shown: filtered.length, total: exchanges.length });

  if (filtered.length === 0) {
    container.replaceChildren(createElement('div', { class: 'empty' },
      exchanges.length
        ? t('listen.nothingInFilter')
        : listenState.active
          ? t('listen.emptyRecording')
          : t('listen.emptyStopped')));
    return;
  }

  const visible = filtered.slice(-MAX_VISIBLE_ROWS).reverse();
  // O redesenho (seleção ou chegada de requisições) não tira o foco do item em que o teclado estava.
  const focusKey = getFocusedElementKey(container);
  container.replaceChildren(
    ...visible.map(renderExchangeItem),
    ...(filtered.length > MAX_VISIBLE_ROWS
      ? [createElement('div', { class: 'muted small', style: 'padding: 8px 12px' }, t('listen.showingRecent', { count: MAX_VISIBLE_ROWS }))]
      : []),
  );
  focusElementByKey(container, focusKey);
}

let detailRenderScheduled = false;

/** Conexão selecionada recebendo mensagens: o inspetor acompanha, sem redesenhar a cada uma. */
function scheduleExchangeDetailRender(): void {
  if (detailRenderScheduled) return;
  detailRenderScheduled = true;
  setTimeout(() => {
    detailRenderScheduled = false;
    void renderExchangeDetail();
  }, 400);
}

function scheduleExchangeListRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  setTimeout(() => {
    renderScheduled = false;
    renderExchangeList();
  }, 250);
}

// ───────────────────────────── detalhe ─────────────────────────────

function getScopeForNewRule(exchange: CapturedExchange): RuleScope {
  const tab = options.getOpenTabs().find((openTab) => openTab.id === exchange.tabId);
  // Gravação de uma aba só: a regra nasce presa a ela. Gravação global: regra global.
  return listenState.scope.type === 'tab' && tab
    ? { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url }
    : { type: 'global' };
}

function renderHeadersBlock(title: string, headers: { name: string; value: string }[]): HTMLElement {
  return createElement('details', { class: 'listen-headers' },
    createElement('summary', {}, `${title} (${headers.length})`),
    createElement('pre', { class: 'code listen-code' }, headers.map((h) => `${h.name}: ${h.value}`).join('\n') || t('listen.noHeaders')),
  );
}

/**
 * O que o detalhe mostra e copia: com a Máscara LGPD ligada, URL, headers e bodies mascarados.
 * `isMasked` diz se a máscara trocou algo (para o aviso). A regra criada daqui usa o original.
 */
function getDisplayedExchange(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): {
  exchange: CapturedExchange; bodies: CapturedExchangeBodies | undefined; isMasked: boolean;
} {
  if (!isSensitiveDataMaskEnabled()) return { exchange, bodies, isMasked: false };
  const masked = { exchange: maskCapturedExchange(exchange), bodies: bodies && maskCapturedExchangeBodies(bodies) };
  const isMasked = JSON.stringify(masked.exchange) !== JSON.stringify(exchange)
    || masked.bodies?.requestBody !== bodies?.requestBody || masked.bodies?.responseBody !== bodies?.responseBody;
  return { ...masked, isMasked };
}

/** JSON formatado antes de mascarar: um CPF numérico mascarado deixaria de ser JSON válido. */
function formatBodyForDisplay(text: string): string {
  const formatted = tryFormatJson(text);
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(formatted) : formatted;
}

function renderResponseBodyView(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): HTMLElement {
  const response = exchange.response;
  if (!response) {
    return createElement('div', { class: 'status-error small' }, exchange.error ? getExchangeErrorText(exchange.error) : t('listen.noResponse'));
  }
  if (response.isBinary && bodies?.responseBodyBase64 !== undefined) {
    return createElement('div', { class: 'muted small' }, t('protobuf.binaryBodyInCard', { type: response.mimeType }));
  }
  if (response.isBinary) {
    return createElement('div', { class: 'muted small' }, t('listen.binaryBody', { type: response.mimeType || t('listen.noContentType') }));
  }
  if (bodies?.responseBody === undefined) return createElement('div', { class: 'muted small' }, t('listen.noBody'));
  return createElement('pre', {
    class: `code listen-code listen-response-body ${exchange.appliedRuleName ? 'is-modified' : ''}`,
  }, formatBodyForDisplay(bodies.responseBody));
}

async function renderExchangeDetail(): Promise<void> {
  const container = getElementById('listen-detail');
  const exchange = exchanges.find((e) => e.id === selectedExchangeId);
  if (!exchange) {
    container.replaceChildren(createElement('div', { class: 'empty' }, t('listen.selectRequest')));
    return;
  }
  const bodies = await getCapturedExchangeBodies(exchange.id);
  if (exchange.id !== selectedExchangeId) return; // trocou de seleção enquanto carregava
  if (exchange.stream) {
    container.replaceChildren(...renderStreamExchangeCards(exchange, bodies?.streamMessages ?? []));
    return;
  }
  const displayed = getDisplayedExchange(exchange, bodies);

  const createRule = (mode: RuleMode) => {
    const partial = buildRulePartialFromExchange(exchange, bodies, { mode, scope: getScopeForNewRule(exchange) });
    options.onCreateRule({ ...partial, groupId: targetGroupId || undefined });
  };

  const response = exchange.response;
  const engineHint = exchange.source === 'cdp' && !['fetch', 'xhr'].includes(exchange.resourceType)
    ? createElement('div', { class: 'help' }, t('listen.cdpTypeHint', { type: exchange.resourceType }))
    : null;
  const statusText = exchange.error ? getExchangeErrorText(exchange.error) : `${response?.status} ${response?.statusText ?? ''}`.trim();

  const summaryCard = createElement('section', { class: 'listen-card' },
    createElement('div', { class: 'listen-card-head' },
      createElement('div', { class: 'listen-request-line' },
        createElement('span', { class: 'listen-detail-method' }, exchange.request.method),
        createElement('span', { class: 'listen-detail-url' }, displayed.exchange.request.url),
      ),
      exchange.appliedRuleName
        ? createElement('p', { class: 'listen-rule-line' },
            `${t('listen.appliedRuleLabel')} `, createElement('strong', {}, exchange.appliedRuleName))
        : createElement('p', { class: 'listen-rule-line' }, t('listen.passThrough')),
      createElement('div', { class: 'listen-detail-meta' },
        createElement('span', { class: `listen-status-pill is-${getStatusTone(exchange)}` }, statusText),
        createElement('span', {},
          t('listen.detailMeta', { duration: exchange.durationMs ?? '?', tabId: exchange.tabId, engine: exchange.source === 'cdp' ? t('listen.engineFull') : t('listen.enginePage') })),
        displayed.isMasked && createMaskedDataNotice(),
      ),
    ),
    createElement('div', { class: 'listen-actions' },
      createElement('button', {
        class: 'listen-action-button listen-action-button-primary', title: t('listen.createRuleFromRequestTitle'),
        onclick: () => createRule('modify'), disabled: !response,
      }, t('listen.createRuleFromRequest')),
      createElement('button', {
        class: 'listen-action-button', title: t('listen.createMockFromRequestTitle'),
        onclick: () => createRule('mock'), disabled: !response,
      }, createIcon('file-json', { tone: 'outgoing' }), ` ${t('listen.createMockFromRequest')}`),
      createElement('button', {
        class: 'listen-action-button',
        onclick: async () => {
          const curlRequest = convertExchangeToCurlRequest(exchange, bodies);
          const isMaskEnabled = isSensitiveDataMaskEnabled();
          await navigator.clipboard.writeText(buildCurlCommand(isMaskEnabled ? maskCurlRequest(curlRequest) : curlRequest));
          showToast(t('request.curlCopied') + (isMaskEnabled ? getMaskedToastSuffix() : ''));
        },
      }, createIcon('copy'), ` ${t('listen.copyCurl')}`),
      createCopyAsButton(() => convertExchangeToCurlRequest(exchange, bodies), { buttonClass: 'listen-action-button' }),
      createElement('button', {
        class: 'listen-action-button', title: t('collections.saveToCollectionTitle'), 'data-action': 'save-to-collection',
        onclick: () => void openSaveToCollectionDialog(convertExchangeToCurlRequest(exchange, bodies)),
      }, createIcon('folder-plus', { tone: 'ref' }), ` ${t('collections.saveToCollection')}`),
      createElement('button', {
        class: 'listen-action-button', title: t('envCompare.buttonTitle'), 'data-action': 'compare-environments',
        onclick: () => void openEnvironmentCompareDialog(convertExchangeToCurlRequest(exchange, bodies)),
      }, createIcon('columns', { tone: 'incoming' }), ` ${t('envCompare.button')}`),
      bodies?.responseBody !== undefined && createElement('button', {
        class: 'listen-action-button',
        onclick: async () => {
          const isMaskEnabled = isSensitiveDataMaskEnabled();
          await navigator.clipboard.writeText(isMaskEnabled ? maskSensitiveText(bodies.responseBody!) : bodies.responseBody!);
          showToast(t('listen.responseCopied') + (isMaskEnabled ? getMaskedToastSuffix() : ''));
        },
      }, createIcon('copy'), ` ${t('listen.copyResponse')}`),
      createElement('button', {
        class: 'listen-action-button', title: t('assertions.createFromRequestTitle'), 'data-action': 'create-assertion',
        onclick: () => void createAssertion(buildTrafficAssertionFromExchange(exchange, bodies)), disabled: !response,
      }, createIcon('shield-check', { tone: 'guard' }), ` ${t('assertions.createFromRequest')}`),
      ...renderContractActionButtons(exchange, bodies, { getAssertions: () => trafficAssertions, onReferenceCreated: (assertion) => void createAssertion(assertion) }),
      renderFailureExplainButton(exchange, bodies, { onCreateMock: () => createRule('mock') }),
    ),
    engineHint,
  );

  // A captura guarda só a resposta final: com regra aplicada, o body já é o alterado.
  const responseCard = createElement('section', { class: 'listen-card' },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, t('listen.responseBodyTitle')),
      createElement('span', { class: 'listen-card-aside' }, formatSize(response?.size)),
    ),
    exchange.appliedRuleName && createElement('div', { class: 'listen-applied-note' },
      t('listen.appliedRuleNote', { name: exchange.appliedRuleName })),
    displayed.exchange.response && renderHeadersBlock(t('listen.responseHeaders'), displayed.exchange.response.headers),
    response?.bodyTruncated && createElement('div', { class: 'status-warn small' }, t('listen.truncated')),
    renderResponseBodyView(exchange, bodies),
  );

  const requestCard = createElement('section', { class: 'listen-card' },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, t('request.title')),
      createElement('span', { class: 'listen-card-aside' }, exchange.resourceType),
    ),
    renderHeadersBlock(t('listen.requestHeaders'), displayed.exchange.request.headers),
    bodies?.requestBody !== undefined && createElement('pre', { class: 'code listen-code' }, formatBodyForDisplay(bodies.requestBody)),
  );

  const protobufCards = renderProtobufInspectorCard(exchange, bodies, {
    getScopeForNewRule: () => getScopeForNewRule(exchange),
    onCreateRule: (partial) => options.onCreateRule({ ...partial, groupId: targetGroupId || undefined }),
  });
  const jwtCards = renderJwtInspectorCards(exchange, bodies, {
    getScopeForNewRule: () => getScopeForNewRule(exchange),
    onCreateRule: (partial) => options.onCreateRule({ ...partial, groupId: targetGroupId || undefined }),
  });
  container.replaceChildren(summaryCard, ...renderAssertionResultsCard(exchange), ...renderAnalyticsInspectorCard(exchange, bodies), ...jwtCards,
    ...protobufCards, responseCard, requestCard);
  container.replaceChildren(summaryCard, ...renderCorsDiagnosisCard(exchange), ...renderAssertionResultsCard(exchange), ...protobufCards, responseCard, requestCard);
}

/** Cartão "Asserções" do inspetor: cada check com ✓/✕ e o motivo da falha. */
function renderAssertionResultsCard(exchange: CapturedExchange): HTMLElement[] {
  const results = assertionResultsByExchangeId.get(exchange.id);
  if (!results?.length) return [];
  const failedChecks = getFailedCheckCount(results);
  return [createElement('section', { class: `listen-card listen-assertions-card ${failedChecks ? 'has-failures' : ''}` },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, t('assertions.title')),
      createElement('span', { class: `listen-card-aside ${failedChecks ? 'status-error' : 'status-ok'}` },
        failedChecks ? t('assertions.failedSummary', { count: failedChecks }) : t('assertions.passedSummary')),
    ),
    ...results.map((result) => {
      const assertion = trafficAssertions.find((item) => item.id === result.assertionId);
      return createElement('div', { class: 'stack listen-assertion-result' },
        createElement('strong', { class: 'small' }, result.assertionName || t('assertions.unnamed')),
        ...result.checks.flatMap((checkResult, index) => {
          const check = assertion?.checks[index];
          const reason = check ? describeAssertionFailure(check, checkResult) : '';
          return [createElement('div', { class: `listen-assertion-check-result ${checkResult.passed ? 'is-pass' : 'is-fail'}` },
            createIcon(checkResult.passed ? 'circle-check' : 'circle-x'),
            createElement('span', {}, check ? describeAssertionCheck(check) : '?'),
            reason ? createElement('span', { class: 'listen-assertion-reason' }, `— ${reason}`) : null,
          ), checkResult.diffs?.length ? renderJsonShapeDiffTable(checkResult.diffs) : null];
        }),
      );
    }),
  )];
}

// ───────────────────────────── conexões WebSocket/SSE ─────────────────────────────

/** Texto da mensagem como o inspetor mostra: JSON formatado e Máscara LGPD. */
function formatStreamMessageForDisplay(message: CapturedStreamMessage): string {
  return message.isBinary ? t('listen.streamBinaryMessage', { size: message.data }) : formatBodyForDisplay(message.data);
}

function renderStreamMessage(message: CapturedStreamMessage, startedAt: number): HTMLElement {
  const isIncoming = message.direction === 'in';
  return createElement('div', { class: `listen-stream-message ${isIncoming ? 'is-in' : 'is-out'}` },
    createElement('div', { class: 'listen-stream-message-head' },
      createIcon(isIncoming ? 'chevron-down' : 'chevron-up', { tone: isIncoming ? 'incoming' : 'outgoing' }),
      createElement('span', {}, t(isIncoming ? 'listen.streamIncoming' : 'listen.streamOutgoing')),
      message.event ? createElement('span', { class: 'listen-graphql-badge' }, message.event) : null,
      createElement('span', { class: 'grow' }),
      createElement('span', { class: 'listen-item-meta', title: formatTime(message.at) }, `+${Math.max(0, message.at - startedAt)} ms`),
    ),
    createElement('pre', { class: 'code listen-code listen-stream-data' }, formatStreamMessageForDisplay(message)),
  );
}

/** Inspetor de uma conexão: resumo, "Criar mock desta conexão" e a linha do tempo das mensagens. */
function renderStreamExchangeCards(exchange: CapturedExchange, messages: CapturedStreamMessage[]): HTMLElement[] {
  const stream = exchange.stream!;
  const url = getDisplayedUrl(exchange.request.url);
  const incomingCount = messages.filter((message) => message.direction === 'in' && !message.isBinary).length;
  const summaryCard = createElement('section', { class: 'listen-card' },
    createElement('div', { class: 'listen-card-head' },
      createElement('div', { class: 'listen-request-line' },
        createElement('span', { class: 'listen-detail-method' }, getExchangeMethodLabel(exchange)),
        createElement('span', { class: 'listen-detail-url' }, url),
      ),
      exchange.appliedRuleName
        ? createElement('p', { class: 'listen-rule-line' }, `${t('listen.appliedRuleLabel')} `, createElement('strong', {}, exchange.appliedRuleName))
        : createElement('p', { class: 'listen-rule-line' }, t('listen.passThrough')),
      createElement('div', { class: 'listen-detail-meta' },
        createElement('span', { class: `listen-status-pill is-${getStatusTone(exchange)}` },
          exchange.error ? getExchangeErrorText(exchange.error) : getStreamStatusLabel(exchange)),
        createElement('span', {}, t('listen.streamMeta', { count: stream.messageCount, tabId: exchange.tabId })),
      ),
    ),
    createElement('div', { class: 'listen-actions' },
      createElement('button', {
        class: 'listen-action-button listen-action-button-primary', 'data-action': 'create-stream-mock',
        title: t('listen.createStreamMockTitle'), disabled: incomingCount === 0,
        onclick: () => {
          const partial = buildStreamMockRulePartial(exchange, messages, getScopeForNewRule(exchange));
          if (partial) options.onCreateRule({ ...partial, groupId: targetGroupId || undefined });
        },
      }, createIcon('file-json'), ` ${t('listen.createStreamMock')}`),
    ),
  );
  const messagesCard = createElement('section', { class: 'listen-card' },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, t('listen.streamMessagesTitle')),
      createElement('span', { class: 'listen-card-aside' }, String(stream.messageCount)),
    ),
    stream.isTruncated ? createElement('div', { class: 'status-warn small' }, t('listen.streamTruncated', { count: messages.length })) : null,
    messages.length
      ? createElement('div', { class: 'listen-stream-messages' }, ...messages.map((message) => renderStreamMessage(message, stream.openedAt ?? exchange.startedAt)))
      : createElement('div', { class: 'muted small' }, t('listen.streamNoMessages')),
  );
  return [summaryCard, messagesCard];
}

// ───────────────────────────── inicialização ─────────────────────────────

export function refreshListenControls(): void {
  if (listenState) renderListenControls();
}

export async function refreshListenView(): Promise<void> {
  exchanges = (await getCapturedExchanges()).filter(isExchangeInFixedTab);
  options.onExchangeCountChanged(exchanges.length);
  renderListenControls();
  renderExchangeList();
  await renderExchangeDetail();
  await reevaluateAllExchangeAssertions();
}

/** Opções dos filtros de tipo e status, mantendo as escolhidas (redesenhadas quando o idioma muda). */
function renderTypeFilterOptions(): void {
  const typeSelect = getElementById<HTMLSelectElement>('listen-type-filter');
  const selected = typeSelect.value || 'all';
  typeSelect.replaceChildren(...Object.entries(TYPE_FILTERS).map(([value, filter]) =>
    createElement('option', { value, selected: value === selected }, t(filter.labelKey))));
  const statusSelect = getElementById<HTMLSelectElement>('listen-status-filter');
  const selectedStatus = statusSelect.value || 'all';
  statusSelect.replaceChildren(...Object.entries(STATUS_FILTERS).map(([value, filter]) =>
    createElement('option', { value, selected: value === selectedStatus }, t(filter.labelKey))));
}

/** Baixa as requisições que o filtro mostra como HAR (com os bodies gravados). */
async function exportVisibleExchangesAsHar(): Promise<void> {
  // Conexões WebSocket/SSE ficam de fora: o HAR importado viraria mock HTTP.
  const visible = getFilteredExchanges().filter((exchange) => !exchange.stream);
  if (visible.length === 0) {
    showToast(t('listen.exportHarEmpty'), 'error');
    return;
  }
  const bodies = await Promise.all(visible.map((exchange) => getCapturedExchangeBodies(exchange.id)));
  const bodiesById = new Map<string, CapturedExchangeBodies>();
  bodies.forEach((body, index) => { if (body) bodiesById.set(visible[index].id, body); });
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  const har = buildHarFromExchanges(visible, bodiesById, chrome.runtime.getManifest().version, { maskSensitiveData: isMaskEnabled });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  downloadJsonFile(har, `webhuttbr-escuta-${stamp}.har`);
  showToast(t('listen.exportHarDone', { count: visible.length }) + (isMaskEnabled ? getMaskedToastSuffix() : ''));
}

/**
 * Abre a requisição gravada no inspetor (busca no conteúdo, traffic-search-view.ts) e resolve
 * depois que o detalhe foi desenhado. false = a gravação não existe mais.
 */
export async function showExchangeInInspector(exchangeId: string): Promise<boolean> {
  if (!exchanges.some((exchange) => exchange.id === exchangeId)) return false;
  selectedExchangeId = exchangeId;
  renderExchangeList();
  document.querySelector(`#listen-list [data-exchange-id="${CSS.escape(exchangeId)}"]`)?.scrollIntoView({ block: 'nearest' });
  await renderExchangeDetail();
  return selectedExchangeId === exchangeId;
}

/** Aba do relatório de bug a partir da Escuta: a da requisição aberta, ou a da gravação de uma aba só. */
export function getListenBugReportTabId(): number | undefined {
  const selected = exchanges.find((exchange) => exchange.id === selectedExchangeId);
  if (selected) return selected.tabId;
  return listenState?.scope.type === 'tab' ? listenState.scope.tabId : exchanges[exchanges.length - 1]?.tabId;
}

/** Redesenha a escuta inteira no idioma atual (e com o estado atual da Máscara LGPD). */
export function redrawListenView(): void {
  redrawAssertionsPanel();
  redrawAnalyticsPanel();
  renderTypeFilterOptions();
  renderExportHarButton();
  renderListenControls();
  renderExchangeList();
  void renderExchangeDetail();
}

export async function initListenView(viewOptions: ListenViewOptions): Promise<void> {
  options = viewOptions;
  listenState = await getListenState();

  getElementById('listen-search').addEventListener('input', renderExchangeList);
  getElementById('listen-type-filter').addEventListener('change', renderExchangeList);
  getElementById('listen-status-filter').addEventListener('change', renderExchangeList);
  getElementById('listen-export-har').addEventListener('click', () => void exportVisibleExchangesAsHar());
  await initAssertionsPanel({
    onAssertionsChanged: (assertions) => {
      trafficAssertions = assertions;
      void reevaluateAllExchangeAssertions();
    },
    getFailedExchangeCount: getFailedExchangeCountForAssertion,
  });
  initAnalyticsPanel({ getExchanges: () => exchanges, showExchange: (exchangeId) => void showExchangeInInspector(exchangeId) });
  renderTypeFilterOptions();
  renderExportHarButton();

  new BroadcastChannel(CAPTURE_CHANNEL_NAME).addEventListener('message', (event: MessageEvent<CaptureChannelMessage>) => {
    if (event.data.type !== 'exchangesCleared' && !isExchangeInFixedTab(event.data.exchange)) return;
    if (event.data.type === 'exchangeAdded') {
      exchanges.push(event.data.exchange);
      options.onExchangeCountChanged(exchanges.length);
      scheduleExchangeListRender();
      void evaluateExchangeAssertions(event.data.exchange);
    } else if (event.data.type === 'exchangeUpdated') {
      // Conexão WebSocket/SSE: o mesmo registro chega de novo a cada mensagem.
      const updated = event.data.exchange;
      const index = exchanges.findIndex((exchange) => exchange.id === updated.id);
      if (index >= 0) exchanges[index] = updated;
      else exchanges.push(updated);
      options.onExchangeCountChanged(exchanges.length);
      scheduleExchangeListRender();
      if (updated.id === selectedExchangeId) scheduleExchangeDetailRender();
    } else if (event.data.type === 'exchangesCleared') {
      exchanges = [];
      graphqlOperationNames.clear();
      clearAnalyticsPanelCache();
      options.onExchangeCountChanged(0);
      assertionResultsByExchangeId.clear();
      showAssertionResultsChanged();
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && STORAGE_KEYS.listenState in changes) {
      listenState = changes[STORAGE_KEYS.listenState].newValue as ListenState;
      renderListenControls();
      renderExchangeList();
    }
  });

  await refreshListenView();
  registerCommandProvider('listen', () => [
    {
      id: 'listen.toggle', category: 'listen', icon: listenState.active ? 'square' : 'radio', iconTone: listenState.active ? 'guard' : 'incoming',
      title: t(listenState.active ? 'commandPalette.stopListening' : 'commandPalette.startListening'),
      keywords: ['listen', 'record', 'gravar', 'capturar', 'network'],
      run: async () => {
        await saveListenState(listenState.active ? { ...listenState, active: false } : { ...listenState, active: true, startedAt: Date.now() });
        showPanelView('listen');
      },
    },
    {
      id: 'listen.exportHar', category: 'listen', icon: 'upload', iconTone: 'outgoing', title: t('commandPalette.exportHar'),
      keywords: ['har', 'export', 'devtools'],
      run: () => exportVisibleExchangesAsHar(),
    },
    {
      id: 'listen.analytics', category: 'listen', icon: 'activity', iconTone: 'incoming', title: t('commandPalette.openAnalytics'),
      keywords: ['analytics', 'ga4', 'google analytics', 'pixel', 'segment', 'gtm', 'tag'],
      run: () => {
        showPanelView('listen');
        openAnalyticsPanel();
      },
    },
  ]);
}

/** Requisições que a lista mostra agora (busca, tipo, status e chip), da mais antiga à mais nova ("Salvar gravação"). */
export function getVisibleListenExchanges(): CapturedExchange[] {
  return getFilteredExchanges();
}
