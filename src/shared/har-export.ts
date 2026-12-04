/**
 * Exporta a gravação da Escuta como HAR 1.2 — o mesmo formato do "Save all as HAR" do DevTools.
 * Abre no DevTools e em outras ferramentas, e volta para cá pelo Importar (vira mocks).
 */
import { maskCapturedExchange, maskCapturedExchangeBodies } from './sensitive-data';
import type { CapturedExchange, CapturedExchangeBodies, HeaderEntry } from './types';

export interface HarExportOptions {
  /** Máscara LGPD: URL, headers e bodies saem com CPF, tokens e credenciais escondidos. */
  maskSensitiveData?: boolean;
}

interface HarQueryParam {
  name: string;
  value: string;
}

function getQueryString(url: string): HarQueryParam[] {
  try {
    return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function getHeaderValue(headers: HeaderEntry[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name)?.value;
}

function convertExchangeToHarEntry(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): Record<string, unknown> {
  const { request, response } = exchange;
  const requestMimeType = getHeaderValue(request.headers, 'content-type') ?? '';
  const responseText = bodies?.responseBody;
  return {
    startedDateTime: new Date(exchange.startedAt).toISOString(),
    time: exchange.durationMs ?? 0,
    // O importador (e o DevTools) usam o tipo do recurso para separar fetch/XHR do resto.
    _resourceType: exchange.resourceType,
    ...(exchange.appliedRuleName ? { _webhuttbrRule: exchange.appliedRuleName } : {}),
    request: {
      method: request.method,
      url: request.url,
      httpVersion: 'HTTP/1.1',
      headers: request.headers,
      queryString: getQueryString(request.url),
      cookies: [],
      headersSize: -1,
      bodySize: bodies?.requestBody?.length ?? 0,
      ...(bodies?.requestBody !== undefined ? { postData: { mimeType: requestMimeType, text: bodies.requestBody } } : {}),
    },
    response: {
      status: response?.status ?? 0,
      statusText: response?.statusText ?? '',
      httpVersion: 'HTTP/1.1',
      headers: response?.headers ?? [],
      cookies: [],
      content: {
        size: response?.size ?? responseText?.length ?? 0,
        mimeType: response?.mimeType ?? '',
        ...(responseText !== undefined ? { text: responseText } : {}),
      },
      redirectURL: response ? (getHeaderValue(response.headers, 'location') ?? '') : '',
      headersSize: -1,
      bodySize: response?.size ?? -1,
      ...(exchange.error ? { _error: exchange.error } : {}),
    },
    cache: {},
    timings: { send: 0, wait: exchange.durationMs ?? 0, receive: 0 },
  };
}

export function buildHarFromExchanges(
  exchanges: CapturedExchange[],
  bodiesById: Map<string, CapturedExchangeBodies>,
  creatorVersion: string,
  { maskSensitiveData = false }: HarExportOptions = {},
): Record<string, unknown> {
  const toHarEntry = (exchange: CapturedExchange): Record<string, unknown> => {
    const bodies = bodiesById.get(exchange.id);
    return maskSensitiveData
      ? convertExchangeToHarEntry(maskCapturedExchange(exchange), bodies && maskCapturedExchangeBodies(bodies))
      : convertExchangeToHarEntry(exchange, bodies);
  };
  return {
    log: {
      version: '1.2',
      creator: { name: 'WebHuttBr', version: creatorVersion },
      pages: [],
      entries: exchanges.map(toHarEntry),
    },
  };
}
