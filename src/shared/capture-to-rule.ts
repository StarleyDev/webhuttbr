import type { CapturedExchange, CapturedExchangeBodies, CurlRequest, HeaderEntry, Rule, RuleMode, RuleScope } from './types';

/** Tamanho máximo de body de resposta gravado (texto). */
export const CAPTURE_BODY_LIMIT = 1024 * 1024;

/** Headers da resposta que não fazem sentido copiar para um mock. */
const RESPONSE_HEADERS_SKIPPED_IN_MOCK = new Set([
  'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'date',
  'set-cookie', 'alt-svc', 'server-timing', 'report-to', 'nel', 'age', 'via', 'x-cache',
]);

/** Headers de requisição que o cURL não deve levar (pseudo-headers do HTTP/2 e afins). */
function isCopyableRequestHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return !lower.startsWith(':') && lower !== 'content-length' && lower !== 'host' && lower !== 'connection';
}

export function isTextMimeType(mimeType: string): boolean {
  const type = mimeType.toLowerCase();
  return type === ''
    || type.startsWith('text/')
    || /^application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|x-javascript)/.test(type)
    || /\+(json|xml)\b/.test(type)
    || type.includes('svg');
}

export function getUrlWithoutQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return url;
  }
}

function getUrlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function convertExchangeToCurlRequest(exchange: CapturedExchange, bodies?: CapturedExchangeBodies): CurlRequest {
  return {
    url: exchange.request.url,
    method: exchange.request.method,
    headers: exchange.request.headers.filter((h) => isCopyableRequestHeader(h.name)),
    body: bodies?.requestBody,
  };
}

/** Só fetch/XHR dá para alterar pelo motor página; o resto precisa do CDP. */
export function isPageEngineResourceType(resourceType: string): boolean {
  return ['fetch', 'xhr'].includes(resourceType.toLowerCase());
}

/**
 * Monta uma regra nova a partir de uma requisição gravada: URL (sem query), método,
 * body real da resposta já no editor, cURL para reexecutar e, no mock, status e content-type.
 */
export function buildRulePartialFromExchange(
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
  options: { mode: RuleMode; scope: RuleScope },
): Partial<Rule> {
  const response = exchange.response;
  const responseBody = bodies?.responseBody;
  const canUseBody = !!response && !response.isBinary && !response.bodyTruncated && responseBody !== undefined;

  const headers: HeaderEntry[] = [];
  if (options.mode === 'mock' && response) {
    // Pseudo-headers do HTTP/2 (`:status`, vindos de HAR) não são headers válidos de resposta.
    headers.push(...response.headers.filter((h) => !h.name.startsWith(':') && !RESPONSE_HEADERS_SKIPPED_IN_MOCK.has(h.name.toLowerCase())));
  }

  return {
    name: `${exchange.request.method} ${getUrlPath(exchange.request.url)}`,
    scope: options.scope,
    engine: exchange.source === 'cdp' && !isPageEngineResourceType(exchange.resourceType) ? 'cdp' : exchange.source,
    match: { url: getUrlWithoutQuery(exchange.request.url), matchType: 'contains', methods: [exchange.request.method] },
    mode: options.mode,
    response: {
      status: options.mode === 'mock' ? response?.status : undefined,
      headers,
      body: canUseBody ? { type: 'replace', content: tryFormatJson(responseBody!) } : { type: 'none' },
    },
    curl: convertExchangeToCurlRequest(exchange, bodies),
  };
}

/** Headers da resposta gravada que um mock pode devolver (sem pseudo-headers e sem os de transporte). */
export function getMockableResponseHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.filter((h) => !h.name.startsWith(':') && !RESPONSE_HEADERS_SKIPPED_IN_MOCK.has(h.name.toLowerCase()));
}

/** CDP manda headers como objeto; o resto do código usa lista. */
export function convertHeaderObjectToEntries(headers: Record<string, string> | undefined): HeaderEntry[] {
  if (!headers) return [];
  // Header repetido chega como valores separados por \n.
  return Object.entries(headers).flatMap(([name, value]) =>
    String(value).split('\n').map((v) => ({ name, value: v })),
  );
}
