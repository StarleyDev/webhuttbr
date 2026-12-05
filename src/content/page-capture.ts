/**
 * Gravação do modo escuta pelo motor página (mundo MAIN): monta a troca de cada
 * fetch/XHR e manda ao content script ISOLATED, que repassa ao service worker.
 */
import { encodeBytesToBase64 } from '../shared/base64';
import { CAPTURE_BODY_LIMIT, isTextMimeType } from '../shared/capture-to-rule';
import { getContentTypeHeader, isProtobufContentType } from '../shared/protobuf-content-type';
import { NETWORK_FAILURE_ERROR } from '../shared/types';
import type { HeaderEntry, PageCapturePayload, PageEngineRule } from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent } from './bridge-events';

export interface CapturedRequestInfo {
  url: string;
  method: string;
  headers: HeaderEntry[];
  /** Body da requisição já em texto (ou promessa, quando vem de um Request). */
  body?: string | Promise<string | undefined>;
  /** Só em gRPC-web/Protobuf: bytes do body em base64 (veja `readProtobufRequestBodyBase64`). */
  bodyBase64?: Promise<string | undefined>;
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

/** Bytes até o limite da escuta, em base64. */
function encodeCapturedBytes(bytes: Uint8Array): { base64: string; truncated: boolean } {
  const truncated = bytes.byteLength > CAPTURE_BODY_LIMIT;
  return { base64: encodeBytesToBase64(truncated ? bytes.subarray(0, CAPTURE_BODY_LIMIT) : bytes), truncated };
}

/**
 * Body enviado em gRPC-web/Protobuf, em base64 (o texto de `describeRequestBody` vira só `[N B]`).
 * Sem Content-Type de Protobuf devolve undefined na hora: nenhum custo nas outras requisições.
 * `body` pode ser o Request do fetch (lido de um clone, antes do fetch consumir o original).
 */
export function readProtobufRequestBodyBase64(headers: HeaderEntry[], body: unknown): Promise<string | undefined> | undefined {
  if (!isProtobufContentType(getContentTypeHeader(headers))) return undefined;
  const readBytes = async (): Promise<Uint8Array | undefined> => {
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    if (body instanceof Request) return new Uint8Array(await body.clone().arrayBuffer());
    return undefined;
  };
  try {
    const pending = readBytes();
    return pending.then((bytes) => (bytes ? encodeCapturedBytes(bytes).base64 : undefined)).catch(() => undefined);
  } catch {
    return undefined;
  }
}

/** Lê os bytes até o limite e cancela o resto. */
async function readBytesUpToLimit(response: Response): Promise<{ bytes: Uint8Array; truncated: boolean; size: number }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false, size: 0 };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > CAPTURE_BODY_LIMIT) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated: size > CAPTURE_BODY_LIMIT, size };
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
    let responseBodyBase64: string | undefined;
    let truncated = false;
    let size: number | undefined = Number(response.headers.get('content-length')) || undefined;

    if (isProtobufContentType(mimeType)) {
      // gRPC-web/Protobuf: guarda os bytes (o inspetor da escuta decodifica as mensagens).
      const result = await readBytesUpToLimit(response);
      responseBodyBase64 = encodeCapturedBytes(result.bytes).base64;
      truncated = result.truncated;
      size = result.size;
    } else if (isStream) {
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
    const requestBodyBase64 = await info.bodyBase64;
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
          hasBody: responseBody !== undefined || responseBodyBase64 !== undefined,
          isBinary,
          bodyTruncated: truncated,
        },
        appliedRuleId: rule?.id,
        appliedRuleName: rule?.name,
      },
      bodies: { requestBody, responseBody, requestBodyBase64, responseBodyBase64 },
    });
  } catch {
    // Gravação é melhor-esforço: nunca pode quebrar a página.
  }
}

/** `rule` = regra do modo falha que derrubou a requisição. */
export async function captureFailedExchange(info: CapturedRequestInfo, error: unknown, rule?: PageEngineRule): Promise<void> {
  const requestBody = await Promise.resolve(info.body).catch(() => undefined);
  const requestBodyBase64 = await info.bodyBase64;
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
    bodies: { requestBody, requestBodyBase64 },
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
    // gRPC-web/Protobuf: bytes da resposta (lidos agora; o objeto pode ser reaberto pela página).
    const protobufResponse = isProtobufContentType(mimeType) ? readXhrResponseBytes(xhr) : undefined;
    if (protobufResponse) {
      // O texto não serve para binário: só os bytes, em base64.
    } else if (xhr.responseType === '' || xhr.responseType === 'text') {
      responseBody = xhr.responseText;
      isBinary = false;
    } else if (xhr.responseType === 'json') {
      responseBody = xhr.response === null ? undefined : JSON.stringify(xhr.response);
      isBinary = false;
    } else if (xhr.responseType === 'document' && xhr.responseXML) {
      responseBody = new XMLSerializer().serializeToString(xhr.responseXML);
      isBinary = false;
    }
    const truncatedText = (responseBody?.length ?? 0) > CAPTURE_BODY_LIMIT;
    const payload: PageCapturePayload = {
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
          bodyTruncated: truncatedText,
        },
        appliedRuleId: rule?.id,
        appliedRuleName: rule?.name,
      },
      bodies: {
        requestBody: typeof info.body === 'string' ? info.body : undefined,
        responseBody: truncatedText ? responseBody!.slice(0, CAPTURE_BODY_LIMIT) : responseBody,
      },
    };
    if (!protobufResponse && !info.bodyBase64) {
      sendCaptureToExtension(payload);
      return;
    }
    void Promise.all([protobufResponse, info.bodyBase64]).then(([bytes, requestBodyBase64]) => {
      payload.bodies.requestBodyBase64 = requestBodyBase64;
      if (bytes && payload.exchange.response) {
        const encoded = encodeCapturedBytes(bytes);
        payload.bodies.responseBodyBase64 = encoded.base64;
        Object.assign(payload.exchange.response, { size: bytes.byteLength, hasBody: true, isBinary: true, bodyTruncated: encoded.truncated });
      }
      sendCaptureToExtension(payload);
    }).catch(() => undefined);
  } catch {
    // Gravação é melhor-esforço.
  }
}

/**
 * Bytes da resposta de um XHR de gRPC-web/Protobuf, conforme o `responseType`. Texto com
 * `overrideMimeType('…; charset=x-user-defined')` (truque antigo para ler binário) volta a bytes
 * pelo código de cada caractere; texto comum (grpc-web-text, base64) vira UTF-8.
 */
function readXhrResponseBytes(xhr: XMLHttpRequest): Promise<Uint8Array | undefined> {
  const value: unknown = xhr.response;
  if (value instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(value.slice(0)));
  if (value instanceof Blob) return value.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  if (typeof value === 'string') {
    // x-user-defined: bytes 0x80–0xFF chegam como U+F780–U+F7FF.
    const isUserDefined = /[\uf780-\uf7ff]/.test(value);
    if (isUserDefined) return Promise.resolve(Uint8Array.from(value, (char) => char.charCodeAt(0) & 0xff));
    return Promise.resolve(new TextEncoder().encode(value));
  }
  return Promise.resolve(undefined);
}
