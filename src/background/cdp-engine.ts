/**
 * Motor "cdp": conecta o chrome.debugger nas abas que têm regras CDP e usa o domínio
 * Fetch do Chrome DevTools Protocol para pausar, alterar e devolver as respostas.
 * Pega tudo que passa pela rede da aba (documento, JS, CSS, JSON, imagens).
 */
import { decodeBase64ToBytes, encodeBytesToBase64, encodeTextToBase64 } from '../shared/base64';
import {
  NULL_BODY_STATUSES,
  applyBodyAction,
  buildMockBody,
  getStatusText,
  isTextBodyAction,
  mergeResponseHeaders,
} from '../shared/body-transform';
import { isTextMimeType } from '../shared/capture-to-rule';
import { convertRuleToCdpUrlPattern, findMatchingRule, isRuleApplicableToTab } from '../shared/match';
import { getCdpStatus, saveCdpStatus } from '../shared/storage';
import type { CdpErrorInfo, CdpStatus, HeaderEntry, Rule } from '../shared/types';
import { isListeningOnTab } from '../shared/page-rules';
import type { ListenState } from '../shared/types';
import { clearPendingRequestsForTab, getCachedListenState, markNetworkRequestModified, processNetworkEvent } from './capture-recorder';
import { saveRuleHit } from './hit-log';
import { getCachedRules, getCachedSettings } from './rules-cache';

const CDP_PROTOCOL_VERSION = '1.3';

interface FetchRequestPausedParams {
  requestId: string;
  /** Mesmo id do domínio Network (liga a interceptação à gravação da escuta). */
  networkId?: string;
  request: { url: string; method: string; headers: Record<string, string> };
  resourceType: string;
  responseStatusCode?: number;
  responseStatusText?: string;
  responseHeaders?: HeaderEntry[];
  responseErrorReason?: string;
}

interface FetchRequestPattern {
  urlPattern: string;
  requestStage: 'Request' | 'Response';
}

const attachedTabIds = new Set<number>();
/** Último conjunto de padrões enviado por aba, para não repetir Fetch.enable à toa. */
const patternsSignatureByTab = new Map<number, string>();
let suspendedByUser = false;
let lastError: CdpErrorInfo | undefined;
let statusLoaded = false;
let reconcileQueue: Promise<void> = Promise.resolve();

async function loadCdpStatusOnce(): Promise<void> {
  if (statusLoaded) return;
  const status = await getCdpStatus();
  status.attachedTabIds.forEach((id) => attachedTabIds.add(id));
  suspendedByUser = status.suspendedByUser;
  lastError = status.lastError;
  statusLoaded = true;
}

async function persistCdpStatus(): Promise<void> {
  const status: CdpStatus = { attachedTabIds: [...attachedTabIds], suspendedByUser, lastError };
  await saveCdpStatus(status);
}

function sendCdpCommand<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
  return chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;
}

function isDebuggableUrl(url: string | undefined): boolean {
  return !!url && /^(https?|file):/i.test(url) && !/^https:\/\/chromewebstore\.google\.com/i.test(url);
}

function getCdpRulesForTab(rules: Rule[], tabId: number): Rule[] {
  return rules.filter((r) => r.enabled && r.engine === 'cdp' && isRuleApplicableToTab(r, tabId));
}

/** Padrões do Fetch.enable: mock pausa na ida (Request); modify pausa na volta (Response). */
function buildFetchPatterns(rules: Rule[]): FetchRequestPattern[] {
  const unique = new Map<string, FetchRequestPattern>();
  for (const rule of rules) {
    const pattern: FetchRequestPattern = {
      urlPattern: convertRuleToCdpUrlPattern(rule),
      requestStage: rule.mode === 'mock' ? 'Request' : 'Response',
    };
    unique.set(`${pattern.requestStage}|${pattern.urlPattern}`, pattern);
  }
  return [...unique.values()];
}

/**
 * Abas que deveriam estar com o debugger: as das regras CDP (todas, se houver regra global)
 * e as da escuta no modo completo.
 */
async function getDesiredTabIds(rules: Rule[], rulesEnabled: boolean, listenState: ListenState): Promise<Set<number>> {
  const cdpRules = rulesEnabled ? rules.filter((r) => r.enabled && r.engine === 'cdp') : [];
  const isListeningCdp = listenState.active && listenState.engine === 'cdp';
  const desired = new Set<number>();
  if (cdpRules.length === 0 && !isListeningCdp) return desired;

  const tabs = await chrome.tabs.query({});
  const hasGlobalRule = cdpRules.some((r) => r.scope.type === 'global');
  const scopedTabIds = new Set(cdpRules.flatMap((r) => (r.scope.type === 'tab' ? [r.scope.tabId] : [])));
  for (const tab of tabs) {
    if (tab.id === undefined || !isDebuggableUrl(tab.url ?? tab.pendingUrl)) continue;
    if (hasGlobalRule || scopedTabIds.has(tab.id) || isListeningOnTab(listenState, tab.id, 'cdp')) desired.add(tab.id);
  }
  return desired;
}

async function attachDebuggerToTab(tabId: number): Promise<void> {
  try {
    await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Service worker reiniciou com a sessão ainda aberta: a conexão é nossa, segue.
    if (!/already attached/i.test(message)) throw error;
  }
  attachedTabIds.add(tabId);
}

async function detachDebuggerFromTab(tabId: number): Promise<void> {
  attachedTabIds.delete(tabId);
  patternsSignatureByTab.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

async function runCdpReconciliation(): Promise<void> {
  await loadCdpStatusOnce();
  const [rules, settings, listenState] = await Promise.all([getCachedRules(), getCachedSettings(), getCachedListenState()]);
  const desired = suspendedByUser ? new Set<number>() : await getDesiredTabIds(rules, settings.enabled, listenState);

  for (const tabId of [...attachedTabIds]) {
    if (!desired.has(tabId)) await detachDebuggerFromTab(tabId);
  }

  lastError = undefined;
  for (const tabId of desired) {
    try {
      const patterns = settings.enabled ? buildFetchPatterns(getCdpRulesForTab(rules, tabId)) : [];
      const isListening = isListeningOnTab(listenState, tabId, 'cdp');
      const signature = JSON.stringify({ patterns, isListening });
      if (attachedTabIds.has(tabId) && patternsSignatureByTab.get(tabId) === signature) continue;
      await attachDebuggerToTab(tabId);
      // Fetch.enable de novo substitui os padrões anteriores; sem padrões, nada é pausado.
      if (patterns.length > 0) await sendCdpCommand(tabId, 'Fetch.enable', { patterns });
      else await sendCdpCommand(tabId, 'Fetch.disable').catch(() => undefined);
      if (isListening) {
        await sendCdpCommand(tabId, 'Network.enable', { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 10_000_000 });
      } else {
        await sendCdpCommand(tabId, 'Network.disable').catch(() => undefined);
        clearPendingRequestsForTab(tabId);
      }
      patternsSignatureByTab.set(tabId, signature);
    } catch (error) {
      attachedTabIds.delete(tabId);
      patternsSignatureByTab.delete(tabId);
      lastError = { tabId, message: error instanceof Error ? error.message : String(error) };
    }
  }
  await persistCdpStatus();
}

/** Liga/desliga o debugger nas abas conforme as regras atuais. Chamadas em fila, uma por vez. */
export function reconcileCdpAttachments(): Promise<void> {
  reconcileQueue = reconcileQueue.then(runCdpReconciliation).catch((error) => {
    lastError = { message: String(error) };
  });
  return reconcileQueue;
}

/** Usuário clicou em "Cancelar" na barra de depuração: fica suspenso até reativar. */
export async function resumeCdpEngine(): Promise<void> {
  await loadCdpStatusOnce();
  suspendedByUser = false;
  await reconcileCdpAttachments();
}

export async function getCurrentCdpStatus(): Promise<CdpStatus> {
  await loadCdpStatusOnce();
  return { attachedTabIds: [...attachedTabIds], suspendedByUser, lastError };
}

function getHeaderValue(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

function waitForDelay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function continuePausedRequest(tabId: number, requestId: string, interceptResponse = false): Promise<void> {
  await sendCdpCommand(tabId, 'Fetch.continueRequest', interceptResponse ? { requestId, interceptResponse } : { requestId })
    .catch(() => undefined);
}

async function fulfillWithMock(tabId: number, params: FetchRequestPausedParams, rule: Rule): Promise<number> {
  const body = buildMockBody(rule.response.body);
  const status = rule.response.status ?? 200;
  const headers = mergeResponseHeaders([], rule, {
    bodyChanged: true,
    finalBody: body,
    requestOrigin: getHeaderValue(params.request.headers, 'Origin'),
  });
  await waitForDelay(rule.delayMs);
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId: params.requestId,
    responseCode: status,
    responsePhrase: getStatusText(status) || undefined,
    responseHeaders: headers,
    body: NULL_BODY_STATUSES.has(status) ? undefined : encodeTextToBase64(body),
  });
  return status;
}

/** Modify: lê o body real, aplica a regra e devolve. Retorna o status final (ou undefined se não alterou). */
async function fulfillWithModifiedResponse(
  tabId: number,
  params: FetchRequestPausedParams,
  rule: Rule,
): Promise<number | undefined> {
  const originalStatus = params.responseStatusCode ?? 200;
  // Redirecionamento: o navegador precisa seguir o Location original.
  if (originalStatus >= 300 && originalStatus < 400) return undefined;

  // Ação de texto em resposta binária (imagem, PDF, fonte) corromperia o conteúdo: só aplica em texto.
  const contentType = params.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const changesBody = isTextBodyAction(rule.response.body) && (contentType === '' || isTextMimeType(contentType));
  const changesMeta = rule.response.status !== undefined || rule.response.headers.length > 0;
  if (!changesBody && !changesMeta && rule.delayMs === 0) return undefined;

  const { body: rawBody, base64Encoded } = await sendCdpCommand<{ body: string; base64Encoded: boolean }>(
    tabId, 'Fetch.getResponseBody', { requestId: params.requestId },
  );

  let bodyBase64 = base64Encoded ? rawBody : encodeTextToBase64(rawBody);
  if (changesBody) {
    const originalText = base64Encoded ? new TextDecoder().decode(decodeBase64ToBytes(rawBody)) : rawBody;
    try {
      bodyBase64 = encodeBytesToBase64(new TextEncoder().encode(applyBodyAction(originalText, rule.response.body)));
    } catch (error) {
      console.warn(`[WebHuttBr] Regra "${rule.name}" não aplicada no body de ${params.request.url}:`, error);
    }
  }

  const status = rule.response.status ?? originalStatus;
  const headers = mergeResponseHeaders(params.responseHeaders ?? [], rule, { bodyChanged: true });
  await waitForDelay(rule.delayMs);
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId: params.requestId,
    responseCode: status,
    responsePhrase: rule.response.status !== undefined ? getStatusText(status) || undefined : params.responseStatusText || undefined,
    responseHeaders: headers,
    body: NULL_BODY_STATUSES.has(status) ? undefined : bodyBase64,
  });
  return status;
}

async function processPausedRequest(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const isResponseStage = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
  try {
    const [rules, settings] = await Promise.all([getCachedRules(), getCachedSettings()]);
    const rule = settings.enabled
      ? findMatchingRule(rules, { url: params.request.url, method: params.request.method, tabId, engine: 'cdp' })
      : undefined;

    if (!rule || params.responseErrorReason) {
      await continuePausedRequest(tabId, params.requestId);
      return;
    }

    let finalStatus: number | undefined;
    if (rule.mode === 'mock') {
      finalStatus = await fulfillWithMock(tabId, params, rule);
    } else if (!isResponseStage) {
      // Pausou na ida por causa do padrão de outra regra: pede para pausar de novo na volta.
      await continuePausedRequest(tabId, params.requestId, true);
      return;
    } else {
      finalStatus = await fulfillWithModifiedResponse(tabId, params, rule);
    }

    if (finalStatus === undefined) {
      await continuePausedRequest(tabId, params.requestId);
      return;
    }
    markNetworkRequestModified(params.networkId, rule);
    saveRuleHit({
      at: Date.now(), tabId, ruleId: rule.id, ruleName: rule.name, engine: 'cdp',
      method: params.request.method, url: params.request.url, status: finalStatus,
    });
  } catch (error) {
    console.warn('[WebHuttBr] Falha no motor CDP, seguindo com a resposta original:', error);
    await continuePausedRequest(tabId, params.requestId);
  }
}

// Listeners no topo do módulo: acordam o service worker quando chega um evento.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  if (method === 'Fetch.requestPaused') void processPausedRequest(source.tabId, params as FetchRequestPausedParams);
  else void processNetworkEvent(source.tabId, method, (params ?? {}) as Record<string, unknown>);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attachedTabIds.delete(source.tabId);
  patternsSignatureByTab.delete(source.tabId);
  clearPendingRequestsForTab(source.tabId);
  if (reason === 'canceled_by_user') suspendedByUser = true;
  void persistCdpStatus();
});
