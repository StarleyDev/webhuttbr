/**
 * Modo escuta no service worker: grava as trocas vindas do motor página e, no modo
 * completo, as do domínio Network do CDP (todo o tráfego da aba, com body da resposta).
 */
import { CAPTURE_CHANNEL_NAME, type CaptureChannelMessage, saveCapturedExchange } from '../shared/capture-db';
import { CAPTURE_BODY_LIMIT, convertHeaderObjectToEntries, isTextMimeType } from '../shared/capture-to-rule';
import { isListeningOnTab, isListeningOnTabInAnyEngine } from '../shared/page-rules';
import { STORAGE_KEYS, getListenState, getTrafficAssertions } from '../shared/storage';
import { getStreamExchangeId, isPageStreamCapturePayloadValid } from '../shared/stream-capture';
import { evaluateTrafficAssertions, getFailedCheckCount, hasBodyCheck } from '../shared/traffic-assertions';
import type {
  CapturedExchange, CapturedExchangeBodies, ListenState, PageCapturePayload, PageStreamCapturePayload, TrafficAssertion,
} from '../shared/types';
import { addAssertionFailureForTab, clearAssertionFailuresForAllTabs } from './hit-log';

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
    if (getFailedCheckCount(results) > 0) addAssertionFailureForTab(exchange.tabId);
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
export async function savePageCapture(tabId: number, capture: PageCapturePayload): Promise<void> {
  if (!isListeningOnTab(await getCachedListenState(), tabId, 'page')) return;
  const id = crypto.randomUUID();
  await storeExchange({ ...capture.exchange, id, tabId }, { id, ...capture.bodies });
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
}

interface NetworkResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string;
}

function createPendingRequest(tabId: number, request: NetworkRequest, type: string | undefined): PendingNetworkRequest {
  return {
    createdAt: Date.now(),
    requestBody: request.postData,
    exchange: {
      id: crypto.randomUUID(),
      tabId,
      source: 'cdp',
      resourceType: (type ?? 'other').toLowerCase(),
      startedAt: Date.now(),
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

async function finishPendingRequest(
  tabId: number,
  requestId: string,
  options: { encodedDataLength?: number; errorText?: string },
): Promise<void> {
  const key = getPendingKey(tabId, requestId);
  const pending = pendingRequests.get(key);
  if (!pending) return;
  pendingRequests.delete(key);

  const { exchange } = pending;
  exchange.durationMs = Date.now() - exchange.startedAt;
  if (pending.extraRequestHeaders) exchange.request.headers = convertHeaderObjectToEntries(pending.extraRequestHeaders);
  if (options.errorText) exchange.error = options.errorText;

  const appliedRule = appliedRuleByNetworkId.get(requestId);
  if (appliedRule) {
    exchange.appliedRuleId = appliedRule.id;
    exchange.appliedRuleName = appliedRule.name;
    appliedRuleByNetworkId.delete(requestId);
  }

  let responseBody: string | undefined;
  const response = exchange.response;
  if (response) response.size = options.encodedDataLength;
  if (response && !response.isBinary && !options.errorText) {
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
  if (exchange.request.hasBody && pending.requestBody === undefined) {
    try {
      const result = (await chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId })) as { postData: string };
      pending.requestBody = result.postData;
    } catch {
      // Body de envio não disponível (ex.: upload de arquivo grande).
    }
  }
  await storeExchange(exchange, { id: exchange.id, requestBody: pending.requestBody, responseBody });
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
      const pending = createPendingRequest(tabId, request, params.type as string | undefined);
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
    case 'Network.loadingFailed':
      await finishPendingRequest(tabId, requestId, { errorText: params.errorText as string });
      break;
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
