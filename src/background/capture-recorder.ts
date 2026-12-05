/**
 * Modo escuta no service worker: grava as trocas vindas do motor página e, no modo
 * completo, as do domínio Network do CDP (todo o tráfego da aba, com body da resposta).
 */
import { CAPTURE_CHANNEL_NAME, type CaptureChannelMessage, saveCapturedExchange } from '../shared/capture-db';
import { CAPTURE_BODY_LIMIT, convertHeaderObjectToEntries, isTextMimeType } from '../shared/capture-to-rule';
import { isListeningOnTab, isListeningOnTabInAnyEngine } from '../shared/page-rules';
import { encodeBytesToBase64, encodeTextToBase64, decodeBase64ToBytes } from '../shared/base64';
import { getContentTypeHeader, isProtobufContentType } from '../shared/protobuf-content-type';
import { STORAGE_KEYS, getListenState, getTrafficAssertions } from '../shared/storage';
import { getStreamExchangeId, isPageStreamCapturePayloadValid } from '../shared/stream-capture';
import { evaluateTrafficAssertions, getFailedCheckCount, hasBodyCheck } from '../shared/traffic-assertions';
import type {
  CapturedExchange, CapturedExchangeBodies, ListenState, PageCapturePayload, PageStreamCapturePayload, TrafficAssertion,
} from '../shared/types';
import { addAssertionFailureForTab, clearAssertionFailuresForAllTabs } from './hit-log';
import { notifyAssertionFailures } from './assertion-notifier';

const captureChannel = new BroadcastChannel(CAPTURE_CHANNEL_NAME);
let cachedListenState: ListenState | undefined;

export async function getCachedListenState(): Promise<ListenState> {
  cachedListenState ??= await getListenState();
  return cachedListenState;
}

export function setCachedListenState(state: ListenState): void {
  cachedListenState = state;
}

type StoredExchangeListener = (exchange: CapturedExchange, bodies: CapturedExchangeBodies) => void;
const storedExchangeListeners: StoredExchangeListener[] = [];

/** Avisa a cada troca gravada pela escuta (a gravação de sessão usa as do CDP). */
export function addStoredExchangeListener(listener: StoredExchangeListener): void {
  storedExchangeListeners.push(listener);
}

// ───────────────────────────── asserções (badge) ─────────────────────────────

let cachedTrafficAssertions: TrafficAssertion[] | undefined;

async function getCachedTrafficAssertions(): Promise<TrafficAssertion[]> {
  cachedTrafficAssertions ??= await getTrafficAssertions();
  return cachedTrafficAssertions;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && STORAGE_KEYS.trafficAssertions in changes) cachedTrafficAssertions = undefined;
});

// O painel limpou a escuta: some o ✕ do badge.
captureChannel.addEventListener('message', (event: MessageEvent<CaptureChannelMessage>) => {
  if (event.data.type === 'exchangesCleared') clearAssertionFailuresForAllTabs();
});

/** Roda as asserções na troca gravada; com falha, conta no badge da aba (o painel recalcula por conta própria). */
async function countAssertionFailures(exchange: CapturedExchange, bodies: CapturedExchangeBodies): Promise<void> {
  try {
    const assertions = (await getCachedTrafficAssertions()).filter((assertion) => assertion.enabled);
    if (assertions.length === 0) return;
    const results = evaluateTrafficAssertions(assertions, exchange, assertions.some(hasBodyCheck) ? bodies : undefined);
    if (getFailedCheckCount(results) > 0) {
      addAssertionFailureForTab(exchange.tabId);
      notifyAssertionFailures(exchange, results, assertions);
    }
  } catch {
    // Asserção é só aviso: nunca impede a gravação.
  }
}

async function storeExchange(exchange: CapturedExchange, bodies: CapturedExchangeBodies): Promise<void> {
  for (const listener of storedExchangeListeners) listener(exchange, bodies);
  try {
    await saveCapturedExchange(exchange, bodies);
    const message: CaptureChannelMessage = { type: 'exchangeAdded', exchange };
    captureChannel.postMessage(message);
  } catch (error) {
    console.warn('[WebHuttBr] Falha ao gravar requisição da escuta:', error);
  }
  await countAssertionFailures(exchange, bodies);
}

/** Troca vinda do content script (motor página). Confere de novo se a escuta vale para a aba. */
export async function savePageCapture(tabId: number, capture: PageCapturePayload, senderOrigin?: string): Promise<void> {
  if (!isListeningOnTab(await getCachedListenState(), tabId, 'page')) return;
  const id = crypto.randomUUID();
  // Origem do frame que chamou (diagnóstico de CORS): vem do navegador, não do payload da página.
  const pageOrigin = getHttpOrigin(senderOrigin);
  await storeExchange({ ...capture.exchange, id, tabId, ...(pageOrigin ? { pageOrigin } : {}) }, { id, ...capture.bodies });
}

/** Origem http(s) de uma URL ou origem; undefined para o resto (about:, null, extensão). */
function getHttpOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Conexão WebSocket/SSE vinda do content script: cada retrato substitui o anterior (mesmo id).
 * Vale com a escuta ativa na aba em qualquer motor (o motor página grava as conexões).
 */
export async function savePageStreamCapture(tabId: number, capture: PageStreamCapturePayload): Promise<void> {
  if (!isPageStreamCapturePayloadValid(capture)) return;
  if (!isListeningOnTabInAnyEngine(await getCachedListenState(), tabId)) return;
  const id = getStreamExchangeId(tabId, capture.connectionKey);
  const exchange: CapturedExchange = { ...capture.exchange, source: 'page', id, tabId };
  try {
    await saveCapturedExchange(exchange, { id, streamMessages: capture.messages });
    const message: CaptureChannelMessage = { type: 'exchangeUpdated', exchange };
    captureChannel.postMessage(message);
  } catch (error) {
    console.warn('[WebHuttBr] Falha ao gravar conexão da escuta:', error);
  }
}

// ───────────────────────────── CDP / Network ─────────────────────────────

interface PendingNetworkRequest {
  exchange: CapturedExchange;
  requestBody?: string;
  /** Partes do body (`postDataEntries`) juntas em base64; só guardado em gRPC-web/Protobuf. */
  postDataEntriesBase64?: string;
  /** Headers completos (com cookies) chegam à parte em requestWillBeSentExtraInfo. */
  extraRequestHeaders?: Record<string, string>;
  createdAt: number;
}

const pendingRequests = new Map<string, PendingNetworkRequest>();
/**
 * Headers completos que chegaram ANTES do requestWillBeSent (o Chrome não garante a ordem).
 * Ficam aqui até a requisição ser criada.
 */
const earlyExtraHeadersByKey = new Map<string, Record<string, string>>();
/** Regras aplicadas pelo motor CDP, por networkId (para marcar a gravação). */
const appliedRuleByNetworkId = new Map<string, { id: string; name: string }>();

function getPendingKey(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

export function markNetworkRequestModified(networkId: string | undefined, rule: { id: string; name: string }): void {
  if (!networkId) return;
  appliedRuleByNetworkId.set(networkId, rule);
  if (appliedRuleByNetworkId.size > 500) {
    appliedRuleByNetworkId.delete(appliedRuleByNetworkId.keys().next().value!);
  }
}

function removeStalePendingRequests(): void {
  const limit = Date.now() - 120_000;
  for (const [key, pending] of pendingRequests) {
    if (pending.createdAt < limit) pendingRequests.delete(key);
  }
}

interface NetworkRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  /** Body enviado em partes, cada uma em base64 (Chrome recente). */
  postDataEntries?: { bytes?: string }[];
}

interface NetworkResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string;
}

/** Partes do body em base64 → um base64 só (undefined se alguma parte não tem bytes). */
function joinPostDataEntries(entries: { bytes?: string }[] | undefined): string | undefined {
  if (!entries?.length || entries.some((entry) => entry.bytes === undefined)) return undefined;
  if (entries.length === 1) return entries[0].bytes;
  const parts = entries.map((entry) => decodeBase64ToBytes(entry.bytes!));
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return encodeBytesToBase64(joined);
}

function createPendingRequest(tabId: number, request: NetworkRequest, type: string | undefined, documentUrl?: string): PendingNetworkRequest {
  const isProtobufRequest = isProtobufContentType(getContentTypeHeader(convertHeaderObjectToEntries(request.headers)));
  return {
    createdAt: Date.now(),
    requestBody: request.postData,
    postDataEntriesBase64: isProtobufRequest ? joinPostDataEntries(request.postDataEntries) : undefined,
    exchange: {
      id: crypto.randomUUID(),
      tabId,
      source: 'cdp',
      resourceType: (type ?? 'other').toLowerCase(),
      startedAt: Date.now(),
      ...(getHttpOrigin(documentUrl) ? { pageOrigin: getHttpOrigin(documentUrl) } : {}),
      request: {
        url: request.url,
        method: request.method,
        headers: convertHeaderObjectToEntries(request.headers),
        hasBody: request.postData !== undefined || request.hasPostData === true,
      },
    },
  };
}

function applyResponseToPendingRequest(pending: PendingNetworkRequest, response: NetworkResponse): void {
  pending.exchange.response = {
    status: response.status,
    statusText: response.statusText,
    headers: convertHeaderObjectToEntries(response.headers),
    mimeType: response.mimeType ?? '',
    hasBody: false,
    isBinary: !isTextMimeType(response.mimeType ?? ''),
    bodyTruncated: false,
  };
}

/** Base64 cortado em `CAPTURE_BODY_LIMIT` bytes. */
function limitBase64Bytes(base64: string): { base64: string; truncated: boolean } {
  const bytes = decodeBase64ToBytes(base64);
  if (bytes.byteLength <= CAPTURE_BODY_LIMIT) return { base64, truncated: false };
  return { base64: encodeBytesToBase64(bytes.subarray(0, CAPTURE_BODY_LIMIT)), truncated: true };
}

/**
 * Body enviado de gRPC-web/Protobuf em base64: das partes do requestWillBeSent ou, sem elas, do
 * Network.getRequestPostData (o texto dele estraga bytes que não são UTF-8, então só com base64Encoded).
 */
async function getProtobufRequestBodyBase64(tabId: number, requestId: string, pending: PendingNetworkRequest): Promise<string | undefined> {
  if (pending.postDataEntriesBase64) return limitBase64Bytes(pending.postDataEntriesBase64).base64;
  try {
    const result = (await chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId })) as {
      postData: string; base64Encoded?: boolean;
    };
    return limitBase64Bytes(result.base64Encoded ? result.postData : encodeTextToBase64(result.postData)).base64;
  } catch {
    return undefined;
  }
}

async function finishPendingRequest(
  tabId: number,
  requestId: string,
  options: { encodedDataLength?: number; errorText?: string; corsError?: CapturedExchange['corsError'] },
): Promise<void> {
  const key = getPendingKey(tabId, requestId);
  const pending = pendingRequests.get(key);
  if (!pending) return;
  pendingRequests.delete(key);

  const { exchange } = pending;
  exchange.durationMs = Date.now() - exchange.startedAt;
  if (pending.extraRequestHeaders) exchange.request.headers = convertHeaderObjectToEntries(pending.extraRequestHeaders);
  if (options.errorText) exchange.error = options.errorText;
  if (options.corsError) exchange.corsError = options.corsError;

  const appliedRule = appliedRuleByNetworkId.get(requestId);
  if (appliedRule) {
    exchange.appliedRuleId = appliedRule.id;
    exchange.appliedRuleName = appliedRule.name;
    appliedRuleByNetworkId.delete(requestId);
  }

  let responseBody: string | undefined;
  let responseBodyBase64: string | undefined;
  const response = exchange.response;
  if (response) response.size = options.encodedDataLength;
  if (response && !options.errorText && isProtobufContentType(response.mimeType)) {
    // gRPC-web/Protobuf: guarda os bytes em base64 (o inspetor decodifica as mensagens).
    try {
      const result = (await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId })) as {
        body: string;
        base64Encoded: boolean;
      };
      const limited = limitBase64Bytes(result.base64Encoded ? result.body : encodeTextToBase64(result.body));
      responseBodyBase64 = limited.base64;
      response.bodyTruncated = limited.truncated;
      response.hasBody = true;
    } catch {
      // Sem body disponível.
    }
  } else if (response && !response.isBinary && !options.errorText) {
    try {
      const result = (await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId })) as {
        body: string;
        base64Encoded: boolean;
      };
      responseBody = result.base64Encoded
        ? new TextDecoder().decode(Uint8Array.from(atob(result.body), (c) => c.charCodeAt(0)))
        : result.body;
      response.size = responseBody.length;
      if (responseBody.length > CAPTURE_BODY_LIMIT) {
        responseBody = responseBody.slice(0, CAPTURE_BODY_LIMIT);
        response.bodyTruncated = true;
      }
      response.hasBody = true;
    } catch {
      // Sem body (redirect, 204, recurso já descartado pelo navegador).
    }
  }
  const requestBodyBase64 = exchange.request.hasBody && isProtobufContentType(getContentTypeHeader(exchange.request.headers))
    ? await getProtobufRequestBodyBase64(tabId, requestId, pending)
    : undefined;
  if (exchange.request.hasBody && pending.requestBody === undefined) {
    try {
      const result = (await chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId })) as { postData: string };
      pending.requestBody = result.postData;
    } catch {
      // Body de envio não disponível (ex.: upload de arquivo grande).
    }
  }
  await storeExchange(exchange, { id: exchange.id, requestBody: pending.requestBody, responseBody, requestBodyBase64, responseBodyBase64 });
}

const IGNORED_URL_SCHEMES = /^(data|blob|chrome-extension|chrome|devtools|about):/i;

/** Eventos do domínio Network. Chamado pelo listener único de chrome.debugger.onEvent. */
export async function processNetworkEvent(tabId: number, method: string, params: Record<string, unknown>): Promise<void> {
  if (!method.startsWith('Network.')) return;
  if (!isListeningOnTab(await getCachedListenState(), tabId, 'cdp')) return;
  const requestId = params.requestId as string;
  const key = getPendingKey(tabId, requestId);

  switch (method) {
    case 'Network.requestWillBeSent': {
      const request = params.request as NetworkRequest;
      if (IGNORED_URL_SCHEMES.test(request.url)) return;
      // Redirecionamento: o mesmo requestId continua; grava o salto anterior como uma troca.
      const previous = pendingRequests.get(key);
      if (previous && params.redirectResponse) {
        applyResponseToPendingRequest(previous, params.redirectResponse as NetworkResponse);
        previous.exchange.durationMs = Date.now() - previous.exchange.startedAt;
        pendingRequests.delete(key);
        await storeExchange(previous.exchange, { id: previous.exchange.id, requestBody: previous.requestBody });
      }
      // Preflight (OPTIONS do navegador): o documentURL dele é a própria API, não a página.
      const isPreflight = (params.initiator as { type?: string } | undefined)?.type === 'preflight';
      const pending = createPendingRequest(tabId, request, isPreflight ? 'preflight' : params.type as string | undefined,
        isPreflight ? undefined : params.documentURL as string | undefined);
      const earlyHeaders = earlyExtraHeadersByKey.get(key);
      if (earlyHeaders) {
        pending.extraRequestHeaders = earlyHeaders;
        earlyExtraHeadersByKey.delete(key);
      }
      pendingRequests.set(key, pending);
      if (pendingRequests.size > 300) removeStalePendingRequests();
      break;
    }
    case 'Network.requestWillBeSentExtraInfo': {
      const headers = params.headers as Record<string, string>;
      const pending = pendingRequests.get(key);
      // Num redirect, o pendente ainda é o salto anterior (já tem headers): guarda para o próximo.
      if (pending && !pending.extraRequestHeaders) {
        pending.extraRequestHeaders = headers;
      } else {
        earlyExtraHeadersByKey.set(key, headers);
        if (earlyExtraHeadersByKey.size > 300) earlyExtraHeadersByKey.delete(earlyExtraHeadersByKey.keys().next().value!);
      }
      break;
    }
    case 'Network.responseReceived': {
      const pending = pendingRequests.get(key);
      if (!pending) return;
      applyResponseToPendingRequest(pending, params.response as NetworkResponse);
      if (params.type) pending.exchange.resourceType = String(params.type).toLowerCase();
      break;
    }
    case 'Network.loadingFinished':
      await finishPendingRequest(tabId, requestId, { encodedDataLength: params.encodedDataLength as number });
      break;
    case 'Network.loadingFailed': {
      // Bloqueio de CORS: o navegador diz o motivo exato (MissingAllowOriginHeader, PreflightInvalidStatus…).
      const cors = params.corsErrorStatus as { corsError?: string; failedParameter?: string } | undefined;
      await finishPendingRequest(tabId, requestId, {
        errorText: params.errorText as string,
        ...(cors?.corsError ? { corsError: { error: cors.corsError, ...(cors.failedParameter ? { failedParameter: cors.failedParameter } : {}) } } : {}),
      });
      break;
    }
  }
}

export function clearPendingRequestsForTab(tabId: number): void {
  for (const key of pendingRequests.keys()) {
    if (key.startsWith(`${tabId}:`)) pendingRequests.delete(key);
  }
  for (const key of earlyExtraHeadersByKey.keys()) {
    if (key.startsWith(`${tabId}:`)) earlyExtraHeadersByKey.delete(key);
  }
}
