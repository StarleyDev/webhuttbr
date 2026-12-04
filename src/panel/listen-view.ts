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
import { buildHarFromExchanges } from '../shared/har-export';
import { createIcon } from '../shared/icons';
import { t, type TranslationKey } from '../shared/i18n';
import { isGraphqlUrl } from '../shared/panel-lists';
import { STORAGE_KEYS, getListenState, saveListenState } from '../shared/storage';
import { NETWORK_FAILURE_ERROR } from '../shared/types';
import type { CapturedExchange, CapturedExchangeBodies, ListenState, Rule, RuleGroup, RuleMode, RuleScope } from '../shared/types';
import type { OpenTabOption } from './rule-editor';

export interface ListenViewOptions {
  getOpenTabs: () => OpenTabOption[];
  getGroups: () => RuleGroup[];
  onCreateGroup: (name: string) => Promise<RuleGroup>;
  /** Abre o editor com uma regra nova já preenchida. */
  onCreateRule: (partial: Partial<Rule>) => void;
  /** Total de requisições gravadas mudou (contador da aba Escuta). */
  onExchangeCountChanged: (count: number) => void;
}

/**
 * Filtros de tipo; os tipos vêm do CDP (document, script…) ou do motor página (fetch, xhr).
 * `matchesUrl` filtra pela URL em vez do tipo (GraphQL).
 */
const TYPE_FILTERS: Record<string, { labelKey: TranslationKey; types: string[] | null; matchesUrl?: (url: string) => boolean }> = {
  all: { labelKey: 'listen.typeAll', types: null },
  api: { labelKey: 'listen.typeApi', types: ['fetch', 'xhr'] },
  graphql: { labelKey: 'listen.typeGraphql', types: null, matchesUrl: isGraphqlUrl },
  document: { labelKey: 'listen.typeDocument', types: ['document'] },
  script: { labelKey: 'listen.typeScript', types: ['script'] },
  stylesheet: { labelKey: 'listen.typeStylesheet', types: ['stylesheet'] },
  image: { labelKey: 'listen.typeImage', types: ['image'] },
  other: { labelKey: 'listen.typeOther', types: [] },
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

/** Colunas da lista (chaves: o idioma pode mudar com o painel aberto). */
const LIST_COLUMN_KEYS: TranslationKey[] = [
  'log.time', 'log.method', 'log.status', 'listen.columnType', 'log.url', 'listen.columnSize',
];

/** Erro gravado, com o código de falha de rede (vindo do mundo da página) traduzido. */
function getExchangeErrorText(error: string): string {
  return error === NETWORK_FAILURE_ERROR ? t('listen.networkFailure') : error;
}

const KNOWN_TYPES = new Set(['fetch', 'xhr', 'document', 'script', 'stylesheet', 'image']);
const MAX_VISIBLE_ROWS = 600;
const NO_GROUP_VALUE = '';
const NEW_GROUP_VALUE = '__new__';

let options: ListenViewOptions;
let exchanges: CapturedExchange[] = [];
let selectedExchangeId: string | undefined;
let listenState: ListenState;
let targetGroupId = NO_GROUP_VALUE;
let renderScheduled = false;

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

function getStatusClass(exchange: CapturedExchange): string {
  if (exchange.error || !exchange.response) return 'status-error';
  return exchange.response.status >= 400 ? 'status-error' : exchange.response.status >= 300 ? 'status-warn' : 'status-ok';
}

function getFilteredExchanges(): CapturedExchange[] {
  const search = getElementById<HTMLInputElement>('listen-search').value.trim().toLowerCase();
  const typeFilter = TYPE_FILTERS[getElementById<HTMLSelectElement>('listen-type-filter').value];
  const onlyErrors = getElementById<HTMLInputElement>('listen-only-errors').checked;
  const onlyApplied = getElementById<HTMLInputElement>('listen-only-applied').checked;
  const statusFilter = STATUS_FILTERS[getElementById<HTMLSelectElement>('listen-status-filter').value] ?? STATUS_FILTERS.all;
  return exchanges.filter((exchange) => {
    if (search && !exchange.request.url.toLowerCase().includes(search) && !exchange.request.method.toLowerCase().includes(search)) {
      return false;
    }
    if (typeFilter.matchesUrl && !typeFilter.matchesUrl(exchange.request.url)) return false;
    if (typeFilter.types) {
      const type = exchange.resourceType;
      const matchesType = typeFilter.types.length === 0 ? !KNOWN_TYPES.has(type) : typeFilter.types.includes(type);
      if (!matchesType) return false;
    }
    if (onlyErrors && !exchange.error && (exchange.response?.status ?? 0) < 400) return false;
    if (onlyApplied && !exchange.appliedRuleId) return false;
    return statusFilter.matches(exchange);
  });
}

// ───────────────────────────── controles ─────────────────────────────

function renderListenControls(): void {
  const container = getElementById('listen-controls');
  const openTabs = options.getOpenTabs();
  const isActive = listenState.active;

  const scopeSelect = createElement('select', {
    disabled: isActive,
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
    class: `btn ${isActive ? 'btn-danger' : 'btn-primary'}`,
    onclick: async () => {
      const next: ListenState = isActive
        ? { ...listenState, active: false }
        : { ...listenState, active: true, startedAt: Date.now() };
      await saveListenState(next);
    },
  }, createIcon(isActive ? 'square' : 'radio'), ` ${isActive ? t('listen.stop') : t('listen.start')}`);

  const groups = options.getGroups();
  const groupSelect = createElement('select', {
    title: t('listen.targetGroupTitle'),
    onchange: async (e: Event) => {
      const select = e.target as HTMLSelectElement;
      if (select.value === NEW_GROUP_VALUE) {
        const name = prompt(t('editor.promptNewGroup'))?.trim();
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
    ? createElement('span', { class: 'status-error small' },
        (listenState.scope.type === 'tab'
          ? t('listen.recordingTab', { tabId: listenState.scope.tabId })
          : t('popup.recordingAllTabs'))
        + (listenState.engine === 'cdp' ? ` ${t('listen.fullModeSuffix')}` : ''))
    : createElement('span', { class: 'muted small' }, t('listen.stopped'));

  container.replaceChildren(
    createElement('div', { class: 'row wrap' },
      toggleButton, scopeSelect, engineSelect, status,
      createElement('div', { class: 'grow' }),
      groupSelect,
      createElement('button', {
        class: 'btn',
        onclick: async () => {
          if (!confirm(t('listen.confirmClear'))) return;
          await clearCapturedExchanges();
          exchanges = [];
          options.onExchangeCountChanged(0);
          selectedExchangeId = undefined;
          renderExchangeList();
          renderExchangeDetail();
        },
      }, createIcon('eraser', { tone: 'guard' }), ` ${t('listen.clear')}`),
    ),
  );
}

// ───────────────────────────── lista ─────────────────────────────

function renderExchangeList(): void {
  const container = getElementById('listen-list');
  const filtered = getFilteredExchanges();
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
  const rows = visible.map((exchange) =>
    createElement('tr', {
      class: exchange.id === selectedExchangeId ? 'selected' : '',
      onclick: () => {
        selectedExchangeId = exchange.id;
        renderExchangeList();
        void renderExchangeDetail();
      },
    },
      createElement('td', { class: 'muted' }, formatTime(exchange.startedAt)),
      createElement('td', { class: 'mono' }, exchange.request.method),
      createElement('td', { class: `mono ${getStatusClass(exchange)}` },
        exchange.error ? t('listen.error') : String(exchange.response?.status ?? '…')),
      createElement('td', { class: 'muted' }, exchange.resourceType),
      createElement('td', { class: 'url', title: exchange.request.url },
        exchange.request.url,
        isGraphqlUrl(exchange.request.url) && createElement('span', { class: 'badge badge-graphql', style: 'margin-left: 6px', title: t('listen.graphqlBadgeTitle') }, 'GQL'),
        exchange.appliedRuleName && createElement('span', { class: 'badge badge-mock', style: 'margin-left: 6px' }, t('listen.appliedRule', { name: exchange.appliedRuleName })),
      ),
      createElement('td', { class: 'muted' }, formatSize(exchange.response?.size)),
    ),
  );
  container.replaceChildren(
    createElement('table', { class: 'log listen-table' },
      createElement('thead', {}, createElement('tr', {},
        ...LIST_COLUMN_KEYS.map((key) => createElement('th', {}, t(key))),
      )),
      createElement('tbody', {}, ...rows),
    ),
    ...(filtered.length > MAX_VISIBLE_ROWS
      ? [createElement('div', { class: 'muted small', style: 'padding: 8px' }, t('listen.showingRecent', { count: MAX_VISIBLE_ROWS }))]
      : []),
  );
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
  return createElement('details', {},
    createElement('summary', {}, `${title} (${headers.length})`),
    createElement('pre', { class: 'code' }, headers.map((h) => `${h.name}: ${h.value}`).join('\n') || t('listen.noHeaders')),
  );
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

  const createRule = (mode: RuleMode) => {
    const partial = buildRulePartialFromExchange(exchange, bodies, { mode, scope: getScopeForNewRule(exchange) });
    options.onCreateRule({ ...partial, groupId: targetGroupId || undefined });
  };

  const response = exchange.response;
  let responseBodyView: HTMLElement;
  if (!response) {
    responseBodyView = createElement('div', { class: 'status-error' }, exchange.error ? getExchangeErrorText(exchange.error) : t('listen.noResponse'));
  } else if (response.isBinary) {
    responseBodyView = createElement('div', { class: 'muted' }, t('listen.binaryBody', { type: response.mimeType || t('listen.noContentType') }));
  } else if (bodies?.responseBody === undefined) {
    responseBodyView = createElement('div', { class: 'muted' }, t('listen.noBody'));
  } else {
    responseBodyView = createElement('pre', { class: 'code', style: 'max-height: 420px' }, tryFormatJson(bodies.responseBody));
  }

  const ruleHelp = exchange.appliedRuleName
    ? createElement('div', { class: 'status-warn small' },
        t('listen.alreadyChanged', { name: exchange.appliedRuleName }))
    : null;
  const engineHint = exchange.source === 'cdp' && !['fetch', 'xhr'].includes(exchange.resourceType)
    ? createElement('div', { class: 'help' }, t('listen.cdpTypeHint', { type: exchange.resourceType }))
    : null;

  container.replaceChildren(
    createElement('div', { class: 'stack' },
      createElement('div', { class: 'row' },
        createElement('strong', { class: 'mono' }, exchange.request.method),
        createElement('span', { class: `mono ${getStatusClass(exchange)}` },
          exchange.error ? getExchangeErrorText(exchange.error) : `${response?.status} ${response?.statusText ?? ''}`),
        createElement('span', { class: 'muted small' },
          t('listen.detailMeta', { duration: exchange.durationMs ?? '?', tabId: exchange.tabId, engine: exchange.source === 'cdp' ? t('listen.engineFull') : t('listen.enginePage') })),
      ),
      createElement('div', { class: 'mono small', style: 'word-break: break-all' }, exchange.request.url),
      ruleHelp,
      createElement('div', { class: 'row wrap' },
        createElement('button', { class: 'btn btn-primary', onclick: () => createRule('modify'), disabled: !response },
          createIcon('wand'), ` ${t('listen.createModifyRule')}`),
        createElement('button', { class: 'btn', onclick: () => createRule('mock'), disabled: !response },
          createIcon('file-json', { tone: 'outgoing' }), ` ${t('listen.createMockRule')}`),
        createElement('button', {
          class: 'btn',
          onclick: async () => {
            await navigator.clipboard.writeText(buildCurlCommand(convertExchangeToCurlRequest(exchange, bodies)));
            showToast(t('request.curlCopied'));
          },
        }, createIcon('copy'), ` ${t('listen.copyCurl')}`),
        bodies?.responseBody !== undefined && createElement('button', {
          class: 'btn',
          onclick: async () => {
            await navigator.clipboard.writeText(bodies.responseBody!);
            showToast(t('listen.responseCopied'));
          },
        }, createIcon('copy'), ` ${t('listen.copyResponse')}`),
      ),
      engineHint,
      createElement('h3', {}, t('request.title')),
      renderHeadersBlock('Headers', exchange.request.headers),
      bodies?.requestBody !== undefined && createElement('pre', { class: 'code' }, tryFormatJson(bodies.requestBody)),
      createElement('h3', {}, t('request.response')),
      response && renderHeadersBlock('Headers', response.headers),
      response?.bodyTruncated && createElement('div', { class: 'status-warn small' },
        t('listen.truncated')),
      responseBodyView,
    ),
  );
}

// ───────────────────────────── inicialização ─────────────────────────────

export function refreshListenControls(): void {
  if (listenState) renderListenControls();
}

export async function refreshListenView(): Promise<void> {
  exchanges = await getCapturedExchanges();
  options.onExchangeCountChanged(exchanges.length);
  renderListenControls();
  renderExchangeList();
  await renderExchangeDetail();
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
  const visible = getFilteredExchanges();
  if (visible.length === 0) {
    showToast(t('listen.exportHarEmpty'), 'error');
    return;
  }
  const bodies = await Promise.all(visible.map((exchange) => getCapturedExchangeBodies(exchange.id)));
  const bodiesById = new Map<string, CapturedExchangeBodies>();
  bodies.forEach((body, index) => { if (body) bodiesById.set(visible[index].id, body); });
  const har = buildHarFromExchanges(visible, bodiesById, chrome.runtime.getManifest().version);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  downloadJsonFile(har, `webhuttbr-escuta-${stamp}.har`);
  showToast(t('listen.exportHarDone', { count: visible.length }));
}

/** Redesenha a escuta inteira no idioma atual. */
export function redrawListenView(): void {
  renderTypeFilterOptions();
  renderListenControls();
  renderExchangeList();
  void renderExchangeDetail();
}

export async function initListenView(viewOptions: ListenViewOptions): Promise<void> {
  options = viewOptions;
  listenState = await getListenState();

  getElementById('listen-search').addEventListener('input', renderExchangeList);
  getElementById('listen-type-filter').addEventListener('change', renderExchangeList);
  getElementById('listen-only-errors').addEventListener('change', renderExchangeList);
  getElementById('listen-only-applied').addEventListener('change', renderExchangeList);
  getElementById('listen-status-filter').addEventListener('change', renderExchangeList);
  getElementById('listen-export-har').addEventListener('click', () => void exportVisibleExchangesAsHar());
  renderTypeFilterOptions();

  new BroadcastChannel(CAPTURE_CHANNEL_NAME).addEventListener('message', (event: MessageEvent<CaptureChannelMessage>) => {
    if (event.data.type === 'exchangeAdded') {
      exchanges.push(event.data.exchange);
      options.onExchangeCountChanged(exchanges.length);
      scheduleExchangeListRender();
    } else if (event.data.type === 'exchangesCleared') {
      exchanges = [];
      options.onExchangeCountChanged(0);
      scheduleExchangeListRender();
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
}
