/**
 * Gravação do modo escuta pelo motor página (mundo MAIN): monta a troca de cada
 * fetch/XHR e manda ao content script ISOLATED, que repassa ao service worker.
 */
import { CAPTURE_BODY_LIMIT, isTextMimeType } from '../shared/capture-to-rule';
import { NETWORK_FAILURE_ERROR } from '../shared/types';
import type { HeaderEntry, PageCapturePayload, PageEngineRule } from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent } from './bridge-events';

export interface CapturedRequestInfo {
  url: string;
  method: string;
  headers: HeaderEntry[];
  /** Body da requisição já em texto (ou promessa, quando vem de um Request). */
  body?: string | Promise<string | undefined>;
  resourceType: 'fetch' | 'xhr';
  startedAt: number;
}

function sendCaptureToExtension(payload: PageCapturePayload): void {
  dispatchBridgeEvent(BRIDGE_EVENTS.exchangeCaptured, payload);
}

/**
 * Texto do body enviado, para a escuta. Arquivos e binários viram só `[nome, N B]` / `[N B]`:
 * o mundo da página não sabe o idioma escolhido, então o marcador não tem palavras.
 */
export function describeRequestBody(body: unknown): string | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof FormData) {
    const parts: string[] = [];
    body.forEach((value, key) => {
      parts.push(`${key}=${typeof value === 'string' ? value : `[${value.name}, ${value.size} B]`}`);
    });
    return parts.join('&');
  }
  if (body instanceof Blob) return `[${body.size} B]`;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[${(body as ArrayBuffer).byteLength} B]`;
  if (body instanceof Document) return new XMLSerializer().serializeToString(body);
  return String(body);
}

export function convertHeadersToEntries(headers: HeadersInit | undefined): HeaderEntry[] {
  if (!headers) return [];
  const entries: HeaderEntry[] = [];
  new Headers(headers).forEach((value, name) => entries.push({ name, value }));
  return entries;
}

/** Lê o body até o limite e cancela o resto (não trava em stream infinito, ex.: SSE). */
async function readTextUpToLimit(response: Response): Promise<{ text: string; truncated: boolean; size: number }> {
  if (!response.body) return { text: '', truncated: false, size: 0 };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (size > CAPTURE_BODY_LIMIT) {
      await reader.cancel().catch(() => undefined);
      return { text: text.slice(0, CAPTURE_BODY_LIMIT), truncated: true, size };
    }
  }
  text += decoder.decode();
  return { text, truncated: false, size };
}

/** Grava uma troca de fetch. `response` deve ser um clone: o original é da página. */
export async function captureFetchExchange(info: CapturedRequestInfo, response: Response, rule?: PageEngineRule): Promise<void> {
  try {
    const mimeType = response.headers.get('content-type') ?? '';
    const isStream = /text\/event-stream/i.test(mimeType);
    const isBinary = !isTextMimeType(mimeType);
    let responseBody: string | undefined;
    let truncated = false;
    let size: number | undefined = Number(response.headers.get('content-length')) || undefined;

    if (isStream) {
      void response.body?.cancel().catch(() => undefined);
      truncated = true;
    } else if (!isBinary) {
      const result = await readTextUpToLimit(response);
      responseBody = result.text;
      truncated = result.truncated;
      size = result.size;
    } else {
      void response.body?.cancel().catch(() => undefined);
    }

    const requestBody = await info.body;
    sendCaptureToExtension({
      exchange: {
        source: 'page',
        resourceType: info.resourceType,
        startedAt: info.startedAt,
        durationMs: Date.now() - info.startedAt,
        request: { url: info.url, method: info.method, headers: info.headers, hasBody: requestBody !== undefined },
        response: {
          status: response.status,
          statusText: response.statusText,
          headers: convertHeadersToEntries(response.headers),
          mimeType,
          size,
          hasBody: responseBody !== undefined,
          isBinary,
          bodyTruncated: truncated,
        },
        appliedRuleId: rule?.id,
        appliedRuleName: rule?.name,
      },
      bodies: { requestBody, responseBody },
    });
  } catch {
    // Gravação é melhor-esforço: nunca pode quebrar a página.
  }
}

/** `rule` = regra do modo falha que derrubou a requisição. */
export async function captureFailedExchange(info: CapturedRequestInfo, error: unknown, rule?: PageEngineRule): Promise<void> {
  const requestBody = await Promise.resolve(info.body).catch(() => undefined);
  sendCaptureToExtension({
    exchange: {
      source: 'page',
      resourceType: info.resourceType,
      startedAt: info.startedAt,
      durationMs: Date.now() - info.startedAt,
      request: { url: info.url, method: info.method, headers: info.headers, hasBody: requestBody !== undefined },
      error: error instanceof Error ? error.message : String(error),
      ...(rule ? { appliedRuleId: rule.id, appliedRuleName: rule.name } : {}),
    },
    bodies: { requestBody },
  });
}

function parseRawHeaders(raw: string): HeaderEntry[] {
  return raw
    .trim()
    .split(/[\r\n]+/)
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf(':');
      return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() };
    });
}

/** Grava uma troca de XHR ao terminar (lê do próprio objeto, já com o que a página viu). */
export function captureXhrExchange(xhr: XMLHttpRequest, info: CapturedRequestInfo, rule?: PageEngineRule): void {
  try {
    if (xhr.status === 0) {
      void captureFailedExchange(info, NETWORK_FAILURE_ERROR);
      return;
    }
    const mimeType = xhr.getResponseHeader('content-type') ?? '';
    let responseBody: string | undefined;
    let isBinary = !isTextMimeType(mimeType);
    if (xhr.responseType === '' || xhr.responseType === 'text') {
      responseBody = xhr.responseText;
      isBinary = false;
    } else if (xhr.responseType === 'json') {
      responseBody = xhr.response === null ? undefined : JSON.stringify(xhr.response);
      isBinary = false;
    } else if (xhr.responseType === 'document' && xhr.responseXML) {
      responseBody = new XMLSerializer().serializeToString(xhr.responseXML);
      isBinary = false;
    }
    const truncated = (responseBody?.length ?? 0) > CAPTURE_BODY_LIMIT;

    sendCaptureToExtension({
      exchange: {
        source: 'page',
        resourceType: info.resourceType,
        startedAt: info.startedAt,
        durationMs: Date.now() - info.startedAt,
        request: { url: info.url, method: info.method, headers: info.headers, hasBody: info.body !== undefined },
        response: {
          status: xhr.status,
          statusText: xhr.statusText,
          headers: parseRawHeaders(xhr.getAllResponseHeaders()),
          mimeType,
          size: responseBody?.length,
          hasBody: responseBody !== undefined,
          isBinary,
          bodyTruncated: truncated,
        },
        appliedRuleId: rule?.id,
        appliedRuleName: rule?.name,
      },
      bodies: {
        requestBody: typeof info.body === 'string' ? info.body : undefined,
        responseBody: truncated ? responseBody!.slice(0, CAPTURE_BODY_LIMIT) : responseBody,
      },
    });
  } catch {
    // Gravação é melhor-esforço.
  }
}
