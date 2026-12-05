/**
 * Inspetor de analytics na Escuta: seção recolhível "Analytics" com os eventos de GA4, Universal
 * Analytics, GTM, Meta Pixel, Segment, TikTok, LinkedIn, Mixpanel e Amplitude vistos no tráfego
 * gravado (nome, parâmetros legíveis, página, ids e falhas), e o cartão "Analytics" no inspetor da
 * requisição. A decodificação está em shared/analytics-hits.ts.
 *
 * Só trabalha com a seção aberta (ou com um disparo aberto no inspetor): cada requisição é
 * decodificada uma vez e guardada.
 */
import {
  ANALYTICS_TOOL_NAMES, type AnalyticsHit, type AnalyticsParam, type AnalyticsToolId, decodeAnalyticsHits, getAnalyticsToolId,
  isAnalyticsHitFailed, maskAnalyticsHit,
} from '../shared/analytics-hits';
import { getCapturedExchangeBodies } from '../shared/capture-db';
import { createElement, focusElementByKey, formatTime, getFocusedElementKey } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { CapturedExchange, CapturedExchangeBodies } from '../shared/types';
import { createMaskedDataNotice, isSensitiveDataMaskEnabled } from './privacy-mask';

export interface AnalyticsPanelOptions {
  /** Requisições da Escuta (já presas à aba no DevTools). */
  getExchanges: () => CapturedExchange[];
  /** Abre a requisição no inspetor. */
  showExchange: (exchangeId: string) => void;
}

const ALL_TOOLS = 'all';
const MAX_LISTED_EVENTS = 300;
const RENDER_DELAY_MS = 300;

let options: AnalyticsPanelOptions | undefined;
let isOpen = false;
let selectedTool: AnalyticsToolId | typeof ALL_TOOLS = ALL_TOOLS;
let isOnlyFailures = false;
/** Eventos decodificados por requisição (o body é lido uma vez). */
const hitsByExchangeId = new Map<string, AnalyticsHit[]>();
let renderTimer: number | undefined;
let renderGeneration = 0;

/** Nome curto da ferramenta para o selo da lista da Escuta; undefined = não é analytics. */
export function getAnalyticsBadgeText(exchange: CapturedExchange): string | undefined {
  const tool = getAnalyticsToolId(exchange.request.url);
  return tool ? ANALYTICS_TOOL_NAMES[tool] : undefined;
}

async function getExchangeAnalyticsHits(exchange: CapturedExchange): Promise<AnalyticsHit[]> {
  const cached = hitsByExchangeId.get(exchange.id);
  if (cached) return cached;
  const body = exchange.request.hasBody ? (await getCapturedExchangeBodies(exchange.id).catch(() => undefined))?.requestBody : undefined;
  const hits = decodeAnalyticsHits({ url: exchange.request.url, method: exchange.request.method, body });
  hitsByExchangeId.set(exchange.id, hits);
  return hits;
}

/** Evento como a tela mostra (Máscara LGPD). */
function getDisplayedHit(hit: AnalyticsHit): AnalyticsHit {
  return isSensitiveDataMaskEnabled() ? maskAnalyticsHit(hit) : hit;
}

function getExchangeStatusText(exchange: CapturedExchange): string {
  if (exchange.error) return t('analytics.failedNoResponse');
  return exchange.response ? String(exchange.response.status) : '…';
}

// ───────────────────────────── parâmetros ─────────────────────────────

const PARAM_GROUP_LABEL_KEYS = { event: 'analytics.groupEvent', user: 'analytics.groupUser', context: 'analytics.groupContext' } as const;

function renderParamTable(params: AnalyticsParam[], caption: string): HTMLElement | null {
  if (params.length === 0) return null;
  return createElement('table', { class: 'analytics-param-table' },
    createElement('caption', {}, caption),
    createElement('tbody', {}, ...params.map((param) => createElement('tr', { 'data-param': param.key },
      createElement('th', { scope: 'row', title: param.key !== param.name ? param.key : undefined }, param.name),
      createElement('td', {}, param.value),
    ))),
  );
}

/** Detalhe de um evento: parâmetros por grupo e ids do visitante. */
function renderHitDetail(hit: AnalyticsHit): HTMLElement {
  const groups = (['event', 'user', 'context'] as const).map((group) =>
    renderParamTable(hit.params.filter((param) => param.group === group), t(PARAM_GROUP_LABEL_KEYS[group])));
  return createElement('div', { class: 'analytics-hit-detail' },
    hit.page ? createElement('div', { class: 'analytics-hit-page small' }, createElement('strong', {}, `${t('analytics.page')}: `), hit.page) : null,
    hit.trackingId ? createElement('div', { class: 'small muted' }, `${t('analytics.trackingId')}: ${hit.trackingId}`) : null,
    ...groups,
    renderParamTable(hit.ids, t('analytics.ids')),
  );
}

// ───────────────────────────── cartão do inspetor ─────────────────────────────

/** Cartão "Analytics" no inspetor da requisição (só para disparos de analytics). */
export function renderAnalyticsInspectorCard(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): HTMLElement[] {
  const tool = getAnalyticsToolId(exchange.request.url);
  if (!tool) return [];
  const decoded = hitsByExchangeId.get(exchange.id)
    ?? decodeAnalyticsHits({ url: exchange.request.url, method: exchange.request.method, body: bodies?.requestBody });
  hitsByExchangeId.set(exchange.id, decoded);
  const hits = decoded.map(getDisplayedHit);
  const isFailed = isAnalyticsHitFailed(exchange);
  return [createElement('section', { class: `listen-card analytics-card ${isFailed ? 'has-failures' : ''}`, 'data-analytics-tool': tool },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, createIcon('activity', { tone: 'incoming' }), ` ${ANALYTICS_TOOL_NAMES[tool]}`),
      createElement('span', { class: `listen-card-aside ${isFailed ? 'status-error' : ''}` },
        isFailed ? t('analytics.failedStatus', { status: getExchangeStatusText(exchange) }) : t('analytics.eventCount', { count: hits.length })),
    ),
    isSensitiveDataMaskEnabled() && hits.some((hit) => hit.ids.length) ? createMaskedDataNotice() : null,
    hits.length === 0
      ? createElement('div', { class: 'small muted' }, t('analytics.noEventsDecoded'))
      : createElement('div', { class: 'stack analytics-card-events' }, ...hits.map((hit) => createElement('details', { class: 'analytics-hit', open: hits.length <= 2 },
          createElement('summary', {}, createElement('strong', { class: 'analytics-hit-name' }, hit.name)),
          renderHitDetail(hit),
        ))),
  )];
}

// ───────────────────────────── seção "Analytics" ─────────────────────────────

interface ListedHit {
  exchange: CapturedExchange;
  hit: AnalyticsHit;
  isFailed: boolean;
}

async function getListedHits(): Promise<ListedHit[]> {
  const exchanges = (options?.getExchanges() ?? []).filter((exchange) => getAnalyticsToolId(exchange.request.url));
  const listed: ListedHit[] = [];
  for (const exchange of exchanges) {
    const isFailed = isAnalyticsHitFailed(exchange);
    for (const hit of await getExchangeAnalyticsHits(exchange)) listed.push({ exchange, hit, isFailed });
  }
  return listed;
}

function renderAnalyticsToggle(): void {
  const toggle = document.getElementById('listen-analytics-toggle');
  if (!toggle) return;
  toggle.classList.toggle('is-active', isOpen);
  toggle.setAttribute('aria-expanded', String(isOpen));
  toggle.replaceChildren(createIcon('activity', { tone: 'incoming' }), ` ${t('analytics.toggle')}`);
}

function renderToolSummary(listed: ListedHit[]): HTMLElement {
  const tools = [...new Set(listed.map((item) => item.hit.tool))];
  const chip = (value: AnalyticsToolId | typeof ALL_TOOLS, label: string, count: number, failures: number) => createElement('button', {
    type: 'button', class: `listen-chip ${selectedTool === value ? 'is-active' : ''}`, 'aria-pressed': String(selectedTool === value),
    'data-focus-key': `tool|${value}`, 'data-analytics-tool': value,
    onclick: () => { selectedTool = value; void renderAnalyticsPanel(); },
  }, `${label} (${count})`, failures ? createElement('span', { class: 'analytics-failure-count', title: t('analytics.failuresTitle', { count: failures }) }, ` ✕ ${failures}`) : null);
  return createElement('div', { class: 'listen-chips analytics-tools', role: 'group', 'aria-label': t('analytics.toolsLabel') },
    chip(ALL_TOOLS, t('analytics.allTools'), listed.length, listed.filter((item) => item.isFailed).length),
    ...tools.map((tool) => {
      const ofTool = listed.filter((item) => item.hit.tool === tool);
      return chip(tool, ANALYTICS_TOOL_NAMES[tool], ofTool.length, ofTool.filter((item) => item.isFailed).length);
    }),
  );
}

function renderListedHit({ exchange, hit, isFailed }: ListedHit, index: number): HTMLElement {
  const displayed = getDisplayedHit(hit);
  return createElement('details', { class: `analytics-hit analytics-row ${isFailed ? 'is-failed' : ''}`, 'data-exchange-id': exchange.id, 'data-event-name': hit.name },
    createElement('summary', { 'data-focus-key': `hit|${exchange.id}|${index}` },
      createElement('span', { class: 'listen-graphql-badge analytics-tool-badge' }, ANALYTICS_TOOL_NAMES[hit.tool]),
      createElement('strong', { class: 'analytics-hit-name' }, hit.name),
      isFailed && createElement('span', { class: 'listen-status-pill is-error' }, t('analytics.failedStatus', { status: getExchangeStatusText(exchange) })),
      createElement('span', { class: 'analytics-hit-page-inline muted', title: displayed.page }, displayed.page ?? ''),
      createElement('span', { class: 'listen-item-meta' }, formatTime(exchange.startedAt)),
    ),
    renderHitDetail(displayed),
    createElement('button', {
      type: 'button', class: 'listen-action-button', 'data-action': 'show-analytics-request',
      onclick: () => options?.showExchange(exchange.id),
    }, createIcon('search'), ` ${t('analytics.showRequest')}`),
  );
}

async function renderAnalyticsPanel(): Promise<void> {
  const container = document.getElementById('listen-analytics');
  renderAnalyticsToggle();
  if (!container) return;
  container.classList.toggle('hidden', !isOpen);
  if (!isOpen) return;
  const generation = ++renderGeneration;
  const listed = await getListedHits();
  if (generation !== renderGeneration) return;
  const focusKey = getFocusedElementKey(container);
  // Abertos continuam abertos depois do redesenho (chegada de requisições).
  const openKeys = new Set([...container.querySelectorAll<HTMLDetailsElement>('details.analytics-row[open] > summary')].map((summary) => summary.dataset.focusKey));
  const visible = listed.filter((item) => (selectedTool === ALL_TOOLS || item.hit.tool === selectedTool) && (!isOnlyFailures || item.isFailed));
  const rows = visible.slice(-MAX_LISTED_EVENTS).reverse().map(renderListedHit);
  rows.forEach((row) => {
    if (openKeys.has(row.querySelector('summary')?.dataset.focusKey)) row.setAttribute('open', '');
  });
  container.replaceChildren(
    createElement('div', { class: 'listen-assertions-head' },
      createElement('div', { class: 'stack listen-assertions-heading' },
        createElement('h3', { class: 'listen-card-title' }, t('analytics.title')),
        createElement('span', { class: 'help' }, t('analytics.help')),
      ),
      createElement('label', { class: 'row analytics-only-failures small' },
        createElement('input', {
          type: 'checkbox', checked: isOnlyFailures, 'data-focus-key': 'only-failures',
          onchange: (e: Event) => { isOnlyFailures = (e.target as HTMLInputElement).checked; void renderAnalyticsPanel(); },
        }),
        t('analytics.onlyFailures'),
      ),
    ),
    ...(listed.length ? [renderToolSummary(listed)] : []),
    ...(isSensitiveDataMaskEnabled() && listed.length ? [createMaskedDataNotice()] : []),
    rows.length
      ? createElement('div', { class: 'analytics-list' }, ...rows)
      : createElement('p', { class: 'small muted analytics-empty' }, listed.length ? t('analytics.nothingInFilter') : t('analytics.empty')),
  );
  focusElementByKey(container, focusKey);
}

/** Tráfego da Escuta mudou: redesenha a seção (aberta) sem pressa. */
export function scheduleAnalyticsPanelRender(): void {
  if (!isOpen || renderTimer !== undefined) return;
  renderTimer = window.setTimeout(() => {
    renderTimer = undefined;
    void renderAnalyticsPanel();
  }, RENDER_DELAY_MS);
}

/** A Escuta foi limpa: esquece os eventos decodificados. */
export function clearAnalyticsPanelCache(): void {
  hitsByExchangeId.clear();
  scheduleAnalyticsPanelRender();
}

/** Idioma ou Máscara LGPD mudou. */
export function redrawAnalyticsPanel(): void {
  void renderAnalyticsPanel();
}

export function initAnalyticsPanel(panelOptions: AnalyticsPanelOptions): void {
  options = panelOptions;
  document.getElementById('listen-analytics-toggle')?.addEventListener('click', () => {
    isOpen = !isOpen;
    void renderAnalyticsPanel();
  });
  renderAnalyticsToggle();
}

/** Abre a seção (paleta de comandos). */
export function openAnalyticsPanel(): void {
  isOpen = true;
  void renderAnalyticsPanel();
}
