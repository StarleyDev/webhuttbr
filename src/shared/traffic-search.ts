/**
 * Busca no conteúdo de todo o tráfego gravado pela Escuta: texto (ou regex) em URL, headers e
 * bodies de requisição e resposta, e nas mensagens de WebSocket/SSE. Só as contas: quem lê o
 * IndexedDB em lotes é o worker (src/traffic-search/), e quem mostra é o painel.
 */
import type { CapturedExchange, CapturedExchangeBodies } from './types';

export interface TrafficSearchQuery {
  text: string;
  isRegex: boolean;
  isCaseSensitive: boolean;
}

/** Limites para a busca não travar com muitas capturas grandes. */
export interface TrafficSearchLimits {
  /** Requisições no resultado; passou, a busca para e avisa. */
  maxResults: number;
  /** Ocorrências contadas por campo (a contagem mostra "99+"). */
  maxMatchesPerField: number;
  /** Caracteres lidos de cada campo (bodies enormes são lidos só até aqui). */
  maxFieldLength: number;
  /** Tempo total da busca; passou, o painel encerra e mostra o que achou. */
  timeLimitMs: number;
}

export const DEFAULT_TRAFFIC_SEARCH_LIMITS: TrafficSearchLimits = {
  maxResults: 300,
  maxMatchesPerField: 99,
  maxFieldLength: 2 * 1024 * 1024,
  timeLimitMs: 15_000,
};

/** Menos que isso casa com quase tudo: a busca espera mais letras. */
export const TRAFFIC_SEARCH_MIN_LENGTH = 2;
/** Caracteres de contexto antes e depois do trecho encontrado. */
export const TRAFFIC_SEARCH_SNIPPET_CONTEXT = 40;

export type TrafficSearchLocation =
  | { kind: 'url' }
  | { kind: 'requestHeader'; name: string }
  | { kind: 'responseHeader'; name: string }
  | { kind: 'requestBody' }
  | { kind: 'responseBody' }
  | { kind: 'streamMessage'; index: number };

export interface TrafficSearchSnippet {
  before: string;
  match: string;
  after: string;
}

export interface TrafficSearchHit {
  location: TrafficSearchLocation;
  snippet: TrafficSearchSnippet;
  /** Ocorrências no campo (até `maxMatchesPerField`). */
  count: number;
}

export interface TrafficSearchResult {
  exchangeId: string;
  tabId: number;
  method: string;
  url: string;
  status?: number;
  hasError: boolean;
  startedAt: number;
  hits: TrafficSearchHit[];
}

export interface TextMatchRange {
  start: number;
  end: number;
}

/** Acha as ocorrências no texto (no máximo `maxMatches`). */
export type TrafficSearchMatcher = (text: string, maxMatches: number) => TextMatchRange[];

export function escapeRegexText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Casador da busca. Texto comum vira regex escapada (o mesmo caminho do modo regex, com os mesmos
 * índices). Regex inválida devolve `error` com a mensagem do navegador. Casamento vazio é pulado.
 */
export function createTrafficSearchMatcher(query: TrafficSearchQuery): { matcher: TrafficSearchMatcher } | { error: string } {
  const source = query.isRegex ? query.text : escapeRegexText(query.text);
  let regex: RegExp;
  try {
    regex = new RegExp(source, query.isCaseSensitive ? 'g' : 'gi');
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const matcher: TrafficSearchMatcher = (text, maxMatches) => {
    const ranges: TextMatchRange[] = [];
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while (ranges.length < maxMatches && (match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex++; // casamento vazio (ex.: `a*`): anda um caractere para não ficar parado
        if (regex.lastIndex > text.length) break;
        continue;
      }
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
    return ranges;
  };
  return { matcher };
}

/** Busca que vale a pena rodar: tamanho mínimo (regex conta como escrita). */
export function isTrafficSearchQueryReady(query: TrafficSearchQuery): boolean {
  return query.text.trim().length >= TRAFFIC_SEARCH_MIN_LENGTH;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** Trecho em volta do que casou, com reticências quando corta, em uma linha. */
export function getTrafficSearchSnippet(
  text: string, range: TextMatchRange, context = TRAFFIC_SEARCH_SNIPPET_CONTEXT,
): TrafficSearchSnippet {
  const beforeStart = Math.max(0, range.start - context);
  const afterEnd = Math.min(text.length, range.end + context);
  return {
    before: (beforeStart > 0 ? '…' : '') + collapseWhitespace(text.slice(beforeStart, range.start)),
    match: collapseWhitespace(text.slice(range.start, range.end)),
    after: collapseWhitespace(text.slice(range.end, afterEnd)) + (afterEnd < text.length ? '…' : ''),
  };
}

function findHitInText(
  text: string | undefined, location: TrafficSearchLocation, matcher: TrafficSearchMatcher, limits: TrafficSearchLimits,
): TrafficSearchHit | undefined {
  if (!text) return undefined;
  const limited = text.length > limits.maxFieldLength ? text.slice(0, limits.maxFieldLength) : text;
  const ranges = matcher(limited, limits.maxMatchesPerField);
  if (ranges.length === 0) return undefined;
  return { location, snippet: getTrafficSearchSnippet(limited, ranges[0]), count: ranges.length };
}

/**
 * Onde a busca casou numa requisição gravada: URL, cada header (nome ou valor), bodies e mensagens
 * de conexão. Ordem: URL, requisição, resposta (a de quem lê o inspetor).
 */
export function findTrafficSearchHits(
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
  matcher: TrafficSearchMatcher,
  limits: TrafficSearchLimits = DEFAULT_TRAFFIC_SEARCH_LIMITS,
): TrafficSearchHit[] {
  const hits: TrafficSearchHit[] = [];
  const add = (hit: TrafficSearchHit | undefined) => { if (hit) hits.push(hit); };
  add(findHitInText(exchange.request.url, { kind: 'url' }, matcher, limits));
  for (const header of exchange.request.headers) {
    add(findHitInText(`${header.name}: ${header.value}`, { kind: 'requestHeader', name: header.name }, matcher, limits));
  }
  add(findHitInText(bodies?.requestBody, { kind: 'requestBody' }, matcher, limits));
  for (const header of exchange.response?.headers ?? []) {
    add(findHitInText(`${header.name}: ${header.value}`, { kind: 'responseHeader', name: header.name }, matcher, limits));
  }
  add(findHitInText(bodies?.responseBody, { kind: 'responseBody' }, matcher, limits));
  bodies?.streamMessages?.forEach((message, index) => {
    if (!message.isBinary) add(findHitInText(message.data, { kind: 'streamMessage', index }, matcher, limits));
  });
  return hits;
}

/** Resultado de uma requisição (ou undefined se nada casou). */
export function searchCapturedExchange(
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
  matcher: TrafficSearchMatcher,
  limits: TrafficSearchLimits = DEFAULT_TRAFFIC_SEARCH_LIMITS,
): TrafficSearchResult | undefined {
  const hits = findTrafficSearchHits(exchange, bodies, matcher, limits);
  if (hits.length === 0) return undefined;
  return {
    exchangeId: exchange.id,
    tabId: exchange.tabId,
    method: exchange.stream ? (exchange.stream.protocol === 'websocket' ? 'WS' : 'SSE') : exchange.request.method,
    url: exchange.request.url,
    status: exchange.response?.status,
    hasError: !!exchange.error,
    startedAt: exchange.startedAt,
    hits,
  };
}

/** A requisição tem body ou mensagens gravadas (vale ler a store de bodies)? */
export function hasCapturedBodies(exchange: CapturedExchange): boolean {
  return exchange.request.hasBody || !!exchange.response?.hasBody || !!exchange.stream;
}

// ───────────────────────────── mensagens com o worker ─────────────────────────────

export interface TrafficSearchRequestMessage {
  type: 'search';
  searchId: number;
  query: TrafficSearchQuery;
  limits: TrafficSearchLimits;
}

export type TrafficSearchWorkerMessage =
  | { type: 'results'; searchId: number; results: TrafficSearchResult[] }
  | { type: 'progress'; searchId: number; scanned: number; total: number }
  | { type: 'done'; searchId: number; scanned: number; total: number; isLimitReached: boolean }
  | { type: 'error'; searchId: number; message: string };

/**
 * Roda a busca sobre as gravações, das mais novas para as mais antigas, em lotes: `getBodies`
 * lê os bodies de um lote; `onResults`/`onProgress` recebem o que foi achado a cada lote;
 * `isCancelled` é conferido entre lotes. Devolve quantas foram lidas e se parou no limite.
 */
export async function runTrafficSearch(options: {
  exchanges: CapturedExchange[];
  query: TrafficSearchQuery;
  limits?: TrafficSearchLimits;
  batchSize?: number;
  getBodies: (ids: string[]) => Promise<Map<string, CapturedExchangeBodies>>;
  onResults: (results: TrafficSearchResult[]) => void;
  onProgress?: (scanned: number, total: number) => void;
  isCancelled?: () => boolean;
}): Promise<{ scanned: number; isLimitReached: boolean }> {
  const limits = options.limits ?? DEFAULT_TRAFFIC_SEARCH_LIMITS;
  const created = createTrafficSearchMatcher(options.query);
  if ('error' in created) throw new SyntaxError(created.error);
  const ordered = [...options.exchanges].sort((a, b) => b.startedAt - a.startedAt);
  const batchSize = options.batchSize ?? 40;
  let found = 0;
  let scanned = 0;
  for (let start = 0; start < ordered.length; start += batchSize) {
    if (options.isCancelled?.()) break;
    const batch = ordered.slice(start, start + batchSize);
    const bodiesById = await options.getBodies(batch.filter(hasCapturedBodies).map((exchange) => exchange.id));
    const results: TrafficSearchResult[] = [];
    for (const exchange of batch) {
      scanned++;
      const result = searchCapturedExchange(exchange, bodiesById.get(exchange.id), created.matcher, limits);
      if (!result) continue;
      results.push(result);
      if (++found >= limits.maxResults) break;
    }
    if (results.length) options.onResults(results);
    options.onProgress?.(scanned, ordered.length);
    if (found >= limits.maxResults) return { scanned, isLimitReached: true };
  }
  return { scanned, isLimitReached: false };
}
