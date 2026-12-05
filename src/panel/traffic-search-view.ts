/**
 * "Buscar no conteúdo" da Escuta: procura um texto (ou regex) em URL, headers e bodies de TODAS as
 * requisições gravadas (IndexedDB), não só nas que a lista mostra — "onde aparece esse id?". A busca
 * roda num worker (traffic-search-worker.js), em lotes, com limite de tempo e de resultados; digitar
 * de novo cancela a anterior. Clicar num resultado abre a requisição no inspetor com o trecho marcado.
 * Atalho: Ctrl/⌘+Shift+F.
 */
import { createElement, getElementById, formatTime, moveFocusBetweenItems, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { maskSensitiveText } from '../shared/sensitive-data';
import {
  DEFAULT_TRAFFIC_SEARCH_LIMITS, TRAFFIC_SEARCH_MIN_LENGTH, createTrafficSearchMatcher, isTrafficSearchQueryReady,
  type TrafficSearchHit, type TrafficSearchQuery, type TrafficSearchRequestMessage, type TrafficSearchResult,
  type TrafficSearchWorkerMessage,
} from '../shared/traffic-search';
import { showExchangeInInspector } from './listen-view';
import { createMaskedDataNotice, isSensitiveDataMaskEnabled, watchSensitiveDataMaskChanges } from './privacy-mask';

export interface TrafficSearchViewOptions {
  /** Mostra a aba Escuta (o atalho funciona de qualquer aba do painel). */
  showListenView: () => void;
}

const SEARCH_DEBOUNCE_MS = 250;
/** Nome do realce (CSS Custom Highlight API) do trecho no inspetor. */
const INSPECTOR_HIGHLIGHT_NAME = 'webhuttbr-traffic-search';
const INSPECTOR_HIGHLIGHT_LIMIT = 500;

type SearchStatus =
  | { kind: 'idle' }
  | { kind: 'tooShort' }
  | { kind: 'invalid'; message: string }
  | { kind: 'running'; scanned: number; total: number }
  | { kind: 'done'; scanned: number; total: number }
  | { kind: 'limit'; scanned: number; total: number }
  | { kind: 'timeout'; scanned: number; total: number }
  | { kind: 'stopped'; scanned: number; total: number }
  | { kind: 'error'; message: string };

let options: TrafficSearchViewOptions;
let isOpen = false;
let worker: Worker | undefined;
let searchId = 0;
let debounceTimer: number | undefined;
let timeLimitTimer: number | undefined;
let results: TrafficSearchResult[] = [];
let status: SearchStatus = { kind: 'idle' };
/** Busca dos resultados mostrados (o realce no inspetor usa a mesma). */
let shownQuery: TrafficSearchQuery | undefined;

function getSearchInput(): HTMLInputElement | null {
  return document.getElementById('traffic-search-input') as HTMLInputElement | null;
}

function readSearchQuery(): TrafficSearchQuery {
  return {
    text: getSearchInput()?.value ?? '',
    isRegex: (document.getElementById('traffic-search-regex') as HTMLInputElement | null)?.checked ?? false,
    isCaseSensitive: (document.getElementById('traffic-search-case') as HTMLInputElement | null)?.checked ?? false,
  };
}

function getDisplayText(text: string): string {
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(text) : text;
}

// ───────────────────────────── busca (worker) ─────────────────────────────

function stopSearchWorker(): void {
  worker?.terminate();
  worker = undefined;
  if (timeLimitTimer !== undefined) clearTimeout(timeLimitTimer);
  timeLimitTimer = undefined;
}

function getStatusCounts(): { scanned: number; total: number } {
  return 'scanned' in status ? { scanned: status.scanned, total: status.total } : { scanned: 0, total: 0 };
}

/** Botão "Parar": encerra o worker e fica com o que já achou. */
function stopTrafficSearch(): void {
  if (!worker) return;
  stopSearchWorker();
  status = { kind: 'stopped', ...getStatusCounts() };
  renderSearchStatus();
}

function handleWorkerMessage(message: TrafficSearchWorkerMessage): void {
  if (message.searchId !== searchId) return;
  switch (message.type) {
    case 'results':
      results.push(...message.results);
      appendResultItems(message.results);
      break;
    case 'progress':
      status = { kind: 'running', scanned: message.scanned, total: message.total };
      break;
    case 'done':
      stopSearchWorker();
      status = { kind: message.isLimitReached ? 'limit' : 'done', scanned: message.scanned, total: message.total };
      break;
    case 'error':
      stopSearchWorker();
      status = { kind: 'error', message: message.message };
      break;
  }
  renderSearchStatus();
}

/** Começa a busca do zero (a anterior, se ainda rodava, é encerrada). */
function startTrafficSearch(): void {
  if (debounceTimer !== undefined) clearTimeout(debounceTimer);
  debounceTimer = undefined;
  stopSearchWorker();
  searchId++;
  results = [];
  const query = readSearchQuery();
  shownQuery = query;
  getElementById('traffic-search-results').replaceChildren();
  if (!query.text.trim()) {
    status = { kind: 'idle' };
  } else if (!isTrafficSearchQueryReady(query)) {
    status = { kind: 'tooShort' };
  } else {
    const created = createTrafficSearchMatcher(query);
    if ('error' in created) {
      status = { kind: 'invalid', message: created.error };
    } else {
      const limits = DEFAULT_TRAFFIC_SEARCH_LIMITS;
      const currentId = searchId;
      worker = new Worker('traffic-search-worker.js');
      worker.onmessage = (event: MessageEvent<TrafficSearchWorkerMessage>) => handleWorkerMessage(event.data);
      worker.onerror = (event) => {
        if (currentId !== searchId) return;
        stopSearchWorker();
        status = { kind: 'error', message: event.message };
        renderSearchStatus();
      };
      const request: TrafficSearchRequestMessage = { type: 'search', searchId: currentId, query, limits };
      worker.postMessage(request);
      // Muitas capturas grandes (ou uma regex lenta): passou do tempo, encerra e mostra o que achou.
      timeLimitTimer = window.setTimeout(() => {
        if (currentId !== searchId) return;
        stopSearchWorker();
        status = { kind: 'timeout', ...getStatusCounts() };
        renderSearchStatus();
      }, limits.timeLimitMs);
      status = { kind: 'running', scanned: 0, total: 0 };
    }
  }
  renderSearchStatus();
}

/** Digitação: espera uma pausa curta; a busca anterior é cancelada na hora. */
function scheduleTrafficSearch(): void {
  stopSearchWorker();
  if (debounceTimer !== undefined) clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(startTrafficSearch, SEARCH_DEBOUNCE_MS);
}

// ───────────────────────────── resultados ─────────────────────────────

function getStatusText(): string {
  const count = results.length;
  switch (status.kind) {
    case 'idle': return t('trafficSearch.idle');
    case 'tooShort': return t('trafficSearch.tooShort', { count: TRAFFIC_SEARCH_MIN_LENGTH });
    case 'invalid': return t('trafficSearch.invalidRegex', { error: status.message });
    case 'running': return t('trafficSearch.running', { count, scanned: status.scanned, total: status.total || '…' });
    case 'done': return count ? t('trafficSearch.done', { count, total: status.total }) : t('trafficSearch.noResults', { total: status.total });
    case 'limit': return t('trafficSearch.limitReached', { count });
    case 'timeout':
      return t('trafficSearch.timeout', { seconds: DEFAULT_TRAFFIC_SEARCH_LIMITS.timeLimitMs / 1000, count, scanned: status.scanned, total: status.total });
    case 'stopped': return t('trafficSearch.stopped', { count, scanned: status.scanned, total: status.total });
    case 'error': return t('trafficSearch.error', { error: status.message });
  }
}

function renderSearchStatus(): void {
  const statusElement = document.getElementById('traffic-search-status');
  if (!statusElement) return;
  statusElement.textContent = getStatusText();
  statusElement.classList.toggle('status-error', status.kind === 'invalid' || status.kind === 'error');
  statusElement.classList.toggle('status-warn', status.kind === 'limit' || status.kind === 'timeout');
  const stopButton = document.getElementById('traffic-search-stop') as HTMLButtonElement | null;
  if (stopButton) stopButton.disabled = !worker;
  const input = getSearchInput();
  input?.setAttribute('aria-invalid', String(status.kind === 'invalid'));
  document.getElementById('traffic-search-results')?.setAttribute('aria-busy', String(status.kind === 'running'));
}

function getHitLocationLabel(hit: TrafficSearchHit): string {
  switch (hit.location.kind) {
    case 'url': return 'URL';
    case 'requestHeader': return t('trafficSearch.inRequestHeader', { name: hit.location.name });
    case 'responseHeader': return t('trafficSearch.inResponseHeader', { name: hit.location.name });
    case 'requestBody': return t('trafficSearch.inRequestBody');
    case 'responseBody': return t('trafficSearch.inResponseBody');
    case 'streamMessage': return t('trafficSearch.inStreamMessage', { index: hit.location.index + 1 });
  }
}

function getResultStatusTone(result: TrafficSearchResult): 'ok' | 'warn' | 'error' {
  if (result.hasError || result.status === undefined) return 'error';
  return result.status >= 400 ? 'error' : result.status >= 300 ? 'warn' : 'ok';
}

function createHitLine(hit: TrafficSearchHit): HTMLElement {
  const count = hit.count >= DEFAULT_TRAFFIC_SEARCH_LIMITS.maxMatchesPerField ? `${hit.count}+` : String(hit.count);
  return createElement('li', { class: 'traffic-search-hit', 'data-location': hit.location.kind },
    createElement('span', { class: 'traffic-search-where' }, `${getHitLocationLabel(hit)}${hit.count > 1 ? ` (${count})` : ''}`),
    createElement('code', { class: 'traffic-search-snippet' },
      getDisplayText(hit.snippet.before), createElement('mark', {}, getDisplayText(hit.snippet.match)), getDisplayText(hit.snippet.after)),
  );
}

function createResultItem(result: TrafficSearchResult): HTMLElement {
  const url = getDisplayText(result.url);
  const open = () => void openTrafficSearchResult(result);
  return createElement('div', {
    class: 'traffic-search-result', role: 'listitem', tabindex: 0, 'data-exchange-id': result.exchangeId,
    'aria-label': t('trafficSearch.resultLabel', { method: result.method, url }),
    onclick: open,
    onkeydown: (e: Event) => {
      if (!(e instanceof KeyboardEvent)) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      } else {
        moveFocusBetweenItems(getElementById('traffic-search-results'), '.traffic-search-result', e);
      }
    },
  },
    createElement('div', { class: 'traffic-search-result-head' },
      createElement('span', { class: `listen-method method-${result.method.toLowerCase()}` }, result.method),
      createElement('span', { class: `listen-status-pill is-${getResultStatusTone(result)}` },
        result.hasError ? t('listen.error') : String(result.status ?? '…')),
      createElement('span', { class: 'traffic-search-result-url mono', title: url }, url),
      createElement('span', { class: 'listen-item-meta' }, `${formatTime(result.startedAt)} · #${result.tabId}`),
    ),
    createElement('ul', { class: 'traffic-search-hits' }, ...result.hits.map(createHitLine)),
  );
}

function appendResultItems(newResults: TrafficSearchResult[]): void {
  document.getElementById('traffic-search-results')?.append(...newResults.map(createResultItem));
}

// ───────────────────────────── inspetor ─────────────────────────────

/**
 * Marca no inspetor da Escuta (#listen-detail) todas as ocorrências da busca, abre os blocos de
 * headers onde houver e rola até a primeira. Usa a CSS Custom Highlight API: não mexe no DOM do
 * inspetor. Devolve quantas marcou (o texto mostrado pode diferir do gravado: JSON formatado, LGPD).
 */
export function highlightTrafficSearchInInspector(query: TrafficSearchQuery): number {
  const detail = document.getElementById('listen-detail');
  const created = createTrafficSearchMatcher(query);
  if (!detail || 'error' in created || typeof Highlight === 'undefined') return 0;
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(detail, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && ranges.length < INSPECTOR_HIGHLIGHT_LIMIT; node = walker.nextNode()) {
    const text = node as Text;
    for (const match of created.matcher(text.data, INSPECTOR_HIGHLIGHT_LIMIT - ranges.length)) {
      const range = document.createRange();
      range.setStart(text, match.start);
      range.setEnd(text, match.end);
      ranges.push(range);
    }
  }
  for (const range of ranges) range.startContainer.parentElement?.closest('details')?.setAttribute('open', '');
  CSS.highlights.set(INSPECTOR_HIGHLIGHT_NAME, new Highlight(...ranges));
  const first = ranges[0];
  const container = first?.startContainer.parentElement;
  if (first && container) {
    container.scrollIntoView({ block: 'nearest' });
    // Body longo com rolagem própria: leva a primeira ocorrência para o meio dele.
    if (container.scrollHeight > container.clientHeight) {
      const offset = first.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTop += offset - container.clientHeight / 2;
    }
  }
  return ranges.length;
}

function clearInspectorHighlight(): void {
  if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete(INSPECTOR_HIGHLIGHT_NAME);
}

async function openTrafficSearchResult(result: TrafficSearchResult): Promise<void> {
  options.showListenView();
  if (!await showExchangeInInspector(result.exchangeId)) {
    showToast(t('trafficSearch.resultGone'), 'error');
    return;
  }
  if (shownQuery) highlightTrafficSearchInInspector(shownQuery);
  document.querySelectorAll('.traffic-search-result.is-selected').forEach((item) => item.classList.remove('is-selected'));
  document.querySelector(`.traffic-search-result[data-exchange-id="${CSS.escape(result.exchangeId)}"]`)?.classList.add('is-selected');
}

// ───────────────────────────── seção ─────────────────────────────

/** Estado do botão "Buscar no conteúdo" (texto e ícone vêm do HTML, traduzidos pelo i18n). */
function renderTrafficSearchToggle(): void {
  const toggle = document.getElementById('listen-content-search-toggle');
  toggle?.classList.toggle('is-active', isOpen);
  toggle?.setAttribute('aria-expanded', String(isOpen));
}

/** Monta a seção (campo, opções, status e resultados). Os resultados já achados são mantidos. */
function renderTrafficSearchSection(): void {
  const container = document.getElementById('listen-content-search');
  if (!container) return;
  container.classList.toggle('hidden', !isOpen);
  renderTrafficSearchToggle();
  if (!isOpen) return;
  const previous = readSearchQuery();
  const input = createElement('input', {
    type: 'search', id: 'traffic-search-input', value: previous.text, placeholder: t('trafficSearch.placeholder'),
    'aria-label': t('trafficSearch.inputLabel'), 'aria-describedby': 'traffic-search-status', 'aria-controls': 'traffic-search-results',
    autocomplete: 'off', spellcheck: 'false',
    oninput: scheduleTrafficSearch,
    onkeydown: (e: Event) => {
      if (!(e instanceof KeyboardEvent)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        startTrafficSearch();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        document.querySelector<HTMLElement>('#traffic-search-results .traffic-search-result')?.focus();
      } else if (e.key === 'Escape' && !input.value) {
        e.preventDefault();
        closeTrafficSearch();
      }
    },
  });
  container.replaceChildren(
    createElement('div', { class: 'listen-assertions-head' },
      createElement('div', { class: 'stack listen-assertions-heading' },
        createElement('h3', { class: 'listen-card-title', id: 'traffic-search-title' }, t('trafficSearch.title')),
        createElement('p', { class: 'help' }, t('trafficSearch.subtitle')),
      ),
      isSensitiveDataMaskEnabled() && createMaskedDataNotice(),
    ),
    createElement('div', { class: 'traffic-search-bar' },
      input,
      createElement('label', { class: 'check', title: t('trafficSearch.regexTitle') },
        createElement('input', { type: 'checkbox', id: 'traffic-search-regex', checked: previous.isRegex, onchange: startTrafficSearch }), 'Regex'),
      createElement('label', { class: 'check', title: t('trafficSearch.caseTitle') },
        createElement('input', { type: 'checkbox', id: 'traffic-search-case', checked: previous.isCaseSensitive, onchange: startTrafficSearch }),
        t('trafficSearch.caseSensitive')),
      createElement('button', { type: 'button', class: 'listen-action-button', id: 'traffic-search-stop', disabled: !worker, onclick: stopTrafficSearch },
        createIcon('square', { size: 12 }), ` ${t('trafficSearch.stop')}`),
    ),
    createElement('div', { class: 'help traffic-search-status', id: 'traffic-search-status', role: 'status', 'aria-live': 'polite' }),
    createElement('div', {
      class: 'traffic-search-results', id: 'traffic-search-results', role: 'list', 'aria-labelledby': 'traffic-search-title',
    }, ...results.map(createResultItem)),
  );
  renderSearchStatus();
}

function openTrafficSearch(): void {
  isOpen = true;
  renderTrafficSearchSection();
  const input = getSearchInput();
  input?.focus();
  input?.select();
}

function closeTrafficSearch(): void {
  isOpen = false;
  stopSearchWorker();
  if (status.kind === 'running') status = { kind: 'stopped', ...getStatusCounts() };
  clearInspectorHighlight();
  renderTrafficSearchSection();
  document.getElementById('listen-content-search-toggle')?.focus();
}

/** Idioma mudou: redesenha textos e resultados (a Máscara LGPD é acompanhada aqui mesmo). */
export function redrawTrafficSearchView(): void {
  renderTrafficSearchSection();
}

export function initTrafficSearchView(viewOptions: TrafficSearchViewOptions): void {
  options = viewOptions;
  const toggle = document.getElementById('listen-content-search-toggle');
  if (!toggle) return;
  toggle.addEventListener('click', () => (isOpen ? closeTrafficSearch() : openTrafficSearch()));
  watchSensitiveDataMaskChanges(redrawTrafficSearchView);
  // Ctrl/⌘+Shift+F de qualquer aba do painel: vai para a Escuta e foca a busca no conteúdo.
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.code !== 'KeyF') return;
    e.preventDefault();
    options.showListenView();
    if (isOpen) {
      getSearchInput()?.focus();
      getSearchInput()?.select();
    } else {
      openTrafficSearch();
    }
  });
}
