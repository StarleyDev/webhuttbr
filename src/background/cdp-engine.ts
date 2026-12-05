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
import { convertHeaderObjectToEntries, isTextMimeType } from '../shared/capture-to-rule';
import { buildSetCookieHeaders } from '../shared/cookies';
import { describeFileBody } from '../shared/file-body';
import { buildHitChange } from '../shared/hit-change';
import { RuleHitCounter } from '../shared/hit-counter';
import { convertRuleToCdpUrlPattern, findMatchingRule, isRuleApplicableToTab } from '../shared/match';
import { applyRequestChanges, hasRequestChanges, isRequestHeaderListChanged } from '../shared/request-transform';
import { getCdpStatus, saveCdpStatus } from '../shared/storage';
import { getRuleModes, isResponseStatusAccepted, resolveRuleForHit } from '../shared/response-sequence';
import { mergeScriptHeaders } from '../shared/script-basics';
import { renderRuleTemplates } from '../shared/template';
import type { CdpErrorInfo, CdpStatus, HeaderEntry, HitChange, NetworkFailureReason, Rule, ScriptResult } from '../shared/types';
import { isListeningOnTab } from '../shared/page-rules';
import type { ListenState } from '../shared/types';
import { clearPendingRequestsForTab, getCachedListenState, markNetworkRequestModified, processNetworkEvent } from './capture-recorder';
import { saveRuleHit } from './hit-log';
import { runBodyScript } from './script-runner';
import { getCachedRules, getCachedSettings } from './rules-cache';
import { getCachedTabPageUrl, getScopePageUrlOfTab, setCachedTabPageUrl } from './tab-page-urls';

const CDP_PROTOCOL_VERSION = '1.3';

interface FetchRequestPausedParams {
  requestId: string;
  /** Mesmo id do domínio Network (liga a interceptação à gravação da escuta). */
  networkId?: string;
  request: { url: string; method: string; headers: Record<string, string>; postData?: string };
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

/** Regras CDP que valem na aba; `pageUrl` (página de topo) decide as de escopo por domínio. */
function getCdpRulesForTab(rules: Rule[], tabId: number, pageUrl: string | undefined): Rule[] {
  // WebSocket/SSE (`stream`) só existe no motor página: o editor avisa e o CDP ignora a regra.
  return rules.filter((r) => r.enabled && r.engine === 'cdp' && r.mode !== 'stream' && isRuleApplicableToTab(r, tabId, pageUrl));
}

/**
 * A regra precisa pausar na ida? Mock e falha nem deixam a requisição sair (inclusive num passo
 * da sequência); modify que altera a requisição precisa mexer nela antes. O resto (só a
 * resposta) pausa na volta.
 */
function isRulePausingOnRequest(rule: Rule): boolean {
  return getRuleModes(rule).some((mode) => mode !== 'modify') || hasRequestChanges(rule.request);
}

/** Padrões do Fetch.enable: cada regra pausa na etapa em que age (ver isRulePausingOnRequest). */
function buildFetchPatterns(rules: Rule[]): FetchRequestPattern[] {
  const unique = new Map<string, FetchRequestPattern>();
  for (const rule of rules) {
    const pattern: FetchRequestPattern = {
      urlPattern: convertRuleToCdpUrlPattern(rule),
      requestStage: isRulePausingOnRequest(rule) ? 'Request' : 'Response',
    };
    unique.set(`${pattern.requestStage}|${pattern.urlPattern}`, pattern);
  }
  return [...unique.values()];
}

/**
 * Abas que deveriam estar com o debugger: as das regras CDP (todas, se houver regra global; as de
 * página no domínio, se houver regra de domínio) e as da escuta no modo completo. Atualiza o cache
 * de URL das abas no caminho.
 */
async function getDesiredTabIds(rules: Rule[], rulesEnabled: boolean, listenState: ListenState): Promise<Set<number>> {
  const cdpRules = rulesEnabled ? rules.filter((r) => r.enabled && r.engine === 'cdp' && r.mode !== 'stream') : [];
  const isListeningCdp = listenState.active && listenState.engine === 'cdp';
  const desired = new Set<number>();
  if (cdpRules.length === 0 && !isListeningCdp) return desired;

  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    const pageUrl = getScopePageUrlOfTab(tab);
    setCachedTabPageUrl(tab.id, pageUrl);
    if (!isDebuggableUrl(tab.url ?? tab.pendingUrl)) continue;
    const tabId = tab.id;
    const hasRuleForTab = cdpRules.some((r) => isRuleApplicableToTab(r, tabId, pageUrl));
    if (hasRuleForTab || isListeningOnTab(listenState, tabId, 'cdp')) desired.add(tabId);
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
      const pageUrl = await getCachedTabPageUrl(tabId);
      const patterns = settings.enabled ? buildFetchPatterns(getCdpRulesForTab(rules, tabId, pageUrl)) : [];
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

interface FulfillResult {
  status: number;
  change: HitChange;
}

/** Regra já preparada para a chamada e o número da chamada (o código JS recebe em `context.hit`). */
interface PreparedRule {
  rule: Rule;
  hitCount: number;
}

/** Código JS da regra; erro ou tempo esgotado vira `error` (a resposta segue como estava). */
async function runRuleScriptSafely(
  { rule, hitCount }: PreparedRule,
  params: FetchRequestPausedParams,
  response?: { status: number; headers: HeaderEntry[]; bodyText: string },
): Promise<{ result?: ScriptResult; error?: string }> {
  if (rule.response.body.type !== 'script') return {};
  const { url, method, headers, postData } = params.request;
  try {
    const result = await runBodyScript(rule.response.body.code, {
      request: { url, method, headers: convertHeaderObjectToEntries(headers), bodyText: postData },
      response, hitCount, rule,
    });
    return { result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WebHuttBr] Código JS da regra "${rule.name}" falhou em ${url}; seguindo com a resposta original:`, message);
    return { error: message };
  }
}

async function fulfillWithMock(tabId: number, params: FetchRequestPausedParams, prepared: PreparedRule): Promise<FulfillResult> {
  const { rule } = prepared;
  const fileBody = rule.response.body.type === 'file' ? rule.response.body : undefined;
  const script = await runRuleScriptSafely(prepared, params);
  // Arquivo local: os bytes vão direto (vale para binário); o Log mostra o texto ou nome e tamanho.
  const body = rule.response.body.type === 'script'
    ? script.result?.body ?? ''
    : fileBody ? describeFileBody(fileBody) : buildMockBody(rule.response.body);
  const status = script.result?.status ?? rule.response.status ?? 200;
  const headers = [
    ...mergeScriptHeaders(mergeResponseHeaders([], rule, {
      bodyChanged: true,
      finalBody: body,
      requestOrigin: getHeaderValue(params.request.headers, 'Origin'),
    }), script.result?.headers),
    ...buildSetCookieHeaders(rule),
  ];
  await waitForDelay(rule.delayMs);
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId: params.requestId,
    responseCode: status,
    responsePhrase: getStatusText(status) || undefined,
    responseHeaders: headers,
    body: NULL_BODY_STATUSES.has(status) ? undefined : (fileBody ? fileBody.dataBase64 : encodeTextToBase64(body)),
  });
  return { status, change: { ...buildHitChange({ finalBody: body }), ...(script.error ? { scriptError: script.error } : {}) } };
}

/**
 * Modify: lê o body real, aplica a regra e devolve. Retorna o status final e o antes × depois
 * (ou undefined se não alterou).
 */
async function fulfillWithModifiedResponse(
  tabId: number,
  params: FetchRequestPausedParams,
  prepared: PreparedRule,
): Promise<FulfillResult | undefined> {
  const { rule } = prepared;
  const originalStatus = params.responseStatusCode ?? 200;
  // Redirecionamento: o navegador precisa seguir o Location original.
  if (originalStatus >= 300 && originalStatus < 400) return undefined;
  // Fora do "só alterar quando": a resposta segue como veio do servidor.
  if (!isResponseStatusAccepted(rule, originalStatus)) return undefined;

  // Ação de texto em resposta binária (imagem, PDF, fonte) corromperia o conteúdo: só aplica em texto.
  const contentType = params.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const setCookieHeaders = buildSetCookieHeaders(rule);
  const changesMeta = rule.response.status !== undefined || rule.response.headers.length > 0 || setCookieHeaders.length > 0;
  const status = rule.response.status ?? originalStatus;
  const responsePhrase = rule.response.status !== undefined ? getStatusText(status) || undefined : params.responseStatusText || undefined;

  // Arquivo local: troca o body inteiro, texto ou binário, sem ler o original.
  if (rule.response.body.type === 'file') {
    const fileBody = rule.response.body;
    await waitForDelay(rule.delayMs);
    await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: status,
      responsePhrase,
      responseHeaders: [...mergeResponseHeaders(params.responseHeaders ?? [], rule, { bodyChanged: true }), ...setCookieHeaders],
      body: NULL_BODY_STATUSES.has(status) ? undefined : fileBody.dataBase64,
    });
    return { status, change: buildHitChange({ originalStatus, finalBody: describeFileBody(fileBody) }) };
  }

  const changesBody = isTextBodyAction(rule.response.body) && (contentType === '' || isTextMimeType(contentType));
  if (!changesBody && !changesMeta && rule.delayMs === 0) return undefined;

  const { body: rawBody, base64Encoded } = await sendCdpCommand<{ body: string; base64Encoded: boolean }>(
    tabId, 'Fetch.getResponseBody', { requestId: params.requestId },
  );

  let bodyBase64 = base64Encoded ? rawBody : encodeTextToBase64(rawBody);
  let originalText: string | undefined;
  let finalText: string | undefined;
  let script: { result?: ScriptResult; error?: string } = {};
  if (changesBody) {
    originalText = base64Encoded ? new TextDecoder().decode(decodeBase64ToBytes(rawBody)) : rawBody;
    try {
      if (rule.response.body.type === 'script') {
        script = await runRuleScriptSafely(prepared, params, { status: originalStatus, headers: params.responseHeaders ?? [], bodyText: originalText });
        finalText = script.result?.body ?? originalText;
      } else {
        finalText = applyBodyAction(originalText, rule.response.body);
      }
      bodyBase64 = encodeBytesToBase64(new TextEncoder().encode(finalText));
    } catch (error) {
      finalText = originalText;
      console.warn(`[WebHuttBr] Regra "${rule.name}" não aplicada no body de ${params.request.url}:`, error);
    }
  }

  // O código JS pode trocar o status (e os headers) da resposta real.
  const scriptStatus = script.result?.status;
  const finalStatus = scriptStatus ?? status;
  const isStatusChanged = scriptStatus !== undefined || rule.response.status !== undefined;
  const headers = [
    ...mergeScriptHeaders(mergeResponseHeaders(params.responseHeaders ?? [], rule, { bodyChanged: true }), script.result?.headers),
    ...setCookieHeaders,
  ];
  await waitForDelay(rule.delayMs);
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId: params.requestId,
    responseCode: finalStatus,
    responsePhrase: isStatusChanged ? getStatusText(finalStatus) || undefined : params.responseStatusText || undefined,
    responseHeaders: headers,
    body: NULL_BODY_STATUSES.has(finalStatus) ? undefined : bodyBase64,
  });
  return {
    status: finalStatus,
    change: {
      ...buildHitChange({ originalStatus, originalBody: originalText, finalBody: finalText }),
      ...(script.error ? { scriptError: script.error } : {}),
    },
  };
}

/** Erro do Fetch.failRequest para cada motivo do modo falha (`hang` não falha: fica pausada). */
const CDP_FAILURE_REASONS: Record<Exclude<NetworkFailureReason, 'hang'>, string> = {
  failed: 'Failed',
  offline: 'InternetDisconnected',
  timeout: 'TimedOut',
  refused: 'ConnectionRefused',
  blocked: 'BlockedByClient',
};

async function failWithRule(tabId: number, params: FetchRequestPausedParams, rule: Rule): Promise<void> {
  await waitForDelay(rule.delayMs);
  const reason = rule.failureReason ?? 'failed';
  // "Nunca responde": a requisição fica pausada até a página desistir ou o debugger sair da aba.
  if (reason === 'hang') return;
  await sendCdpCommand(tabId, 'Fetch.failRequest', { requestId: params.requestId, errorReason: CDP_FAILURE_REASONS[reason] });
}

/** Aplicações por aba, para o limite "só nas N primeiras"; zera quando a aba recarrega. */
const hitCounter = new RuleHitCounter();

/**
 * Regra escolhida na ida de uma requisição que vai pausar de novo na volta. A volta usa a mesma
 * regra (já com as variáveis trocadas), sem contar de novo nem escolher outra.
 */
interface PendingResponseRule {
  rule: Rule;
  hitCount: number;
  isRequestChanged: boolean;
  /** URL para onde a regra mandou a requisição (só quando redirecionou). */
  redirectedTo?: string;
}
const pendingResponseRules = new Map<string, PendingResponseRule>();

function getPendingKey(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

/** Procura a regra, conta a aplicação e troca as variáveis {{…}}. */
async function findAndPrepareRule(tabId: number, params: FetchRequestPausedParams): Promise<PreparedRule | undefined> {
  const [rules, settings] = await Promise.all([getCachedRules(), getCachedSettings()]);
  if (!settings.enabled) return undefined;
  const scope = String(tabId);
  const { url, method, postData } = params.request;
  const headers = convertHeaderObjectToEntries(params.request.headers);
  const pageUrl = await getCachedTabPageUrl(tabId);
  const rule = findMatchingRule(rules.filter((r) => r.mode !== 'stream'), {
    url, method, tabId, pageUrl, engine: 'cdp', bodyText: postData, headers,
    isWithinHitLimit: (r) => hitCounter.isWithinHitLimit(r, scope),
  });
  if (!rule) return undefined;
  const hitCount = hitCounter.registerHit(rule, scope);
  return { rule: renderRuleTemplates(resolveRuleForHit(rule, hitCount), { url, method, headers, bodyText: postData, hitCount }), hitCount };
}

function recordRuleHit(tabId: number, params: FetchRequestPausedParams, rule: Rule, status: number, change?: HitChange): void {
  saveRuleHit({
    at: Date.now(), tabId, ruleId: rule.id, ruleName: rule.name, engine: 'cdp',
    method: params.request.method, url: params.request.url, status,
    ...(change ? { change } : {}),
  });
}

/** Ida: mock e falha respondem aqui; modify altera a requisição (se pedir) e pede para pausar na volta. */
async function processPausedRequestStage(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const prepared = await findAndPrepareRule(tabId, params);
  if (!prepared) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  const { rule, hitCount } = prepared;
  if (rule.mode === 'mock') {
    const { status, change } = await fulfillWithMock(tabId, params, prepared);
    markNetworkRequestModified(params.networkId, rule);
    recordRuleHit(tabId, params, rule, status, change);
    return;
  }
  if (rule.mode === 'fail') {
    recordRuleHit(tabId, params, rule, 0);
    markNetworkRequestModified(params.networkId, rule);
    await failWithRule(tabId, params, rule);
    return;
  }

  const request = { url: params.request.url, headers: convertHeaderObjectToEntries(params.request.headers), bodyText: params.request.postData };
  const changed = hasRequestChanges(rule.request) ? applyRequestChanges(rule, rule.request, request) : undefined;
  const isHeaderListChanged = !!changed && isRequestHeaderListChanged(rule.request!);
  pendingResponseRules.set(getPendingKey(tabId, params.requestId), {
    rule,
    hitCount,
    isRequestChanged: !!changed,
    ...(changed && changed.url !== params.request.url ? { redirectedTo: changed.url } : {}),
  });
  await sendCdpCommand(tabId, 'Fetch.continueRequest', {
    requestId: params.requestId,
    interceptResponse: true,
    // URL trocada aqui não aparece para a página (ela continua vendo a que pediu).
    ...(changed && changed.url !== params.request.url ? { url: changed.url } : {}),
    ...(isHeaderListChanged ? { headers: changed!.headers } : {}),
    ...(changed?.bodyText !== undefined ? { postData: encodeTextToBase64(changed.bodyText) } : {}),
  });
}

/** Volta: aplica a regra de modify na resposta real. */
async function processPausedResponseStage(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const key = getPendingKey(tabId, params.requestId);
  const pending = pendingResponseRules.get(key);
  pendingResponseRules.delete(key);
  const prepared = pending ? { rule: pending.rule, hitCount: pending.hitCount } : await findAndPrepareRule(tabId, params);
  const rule = prepared?.rule;

  if (!prepared || !rule || rule.mode !== 'modify' || params.responseErrorReason) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  let result = await fulfillWithModifiedResponse(tabId, params, prepared);
  if (result === undefined) {
    await continuePausedRequest(tabId, params.requestId);
    // Só a requisição mudou: a regra agiu, mesmo com a resposta intacta.
    if (!pending?.isRequestChanged) return;
    const status = params.responseStatusCode ?? 0;
    result = { status, change: buildHitChange({ originalStatus: status }) };
  }
  if (pending?.redirectedTo) result.change.redirectedTo = pending.redirectedTo;
  markNetworkRequestModified(params.networkId, rule);
  recordRuleHit(tabId, params, rule, result.status, result.change);
}

async function processPausedRequest(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const isResponseStage = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
  try {
    if (isResponseStage) await processPausedResponseStage(tabId, params);
    else await processPausedRequestStage(tabId, params);
  } catch (error) {
    pendingResponseRules.delete(getPendingKey(tabId, params.requestId));
    console.warn('[WebHuttBr] Falha no motor CDP, seguindo com a resposta original:', error);
    await continuePausedRequest(tabId, params.requestId);
  }
}

/** Esquece contagens e regras pendentes da aba (recarregou, fechou ou saiu do debugger). */
function clearTabState(tabId: number): void {
  hitCounter.clearScope(String(tabId));
  for (const key of [...pendingResponseRules.keys()]) if (key.startsWith(`${tabId}:`)) pendingResponseRules.delete(key);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Só a contagem: o documento que está carregando pode ter regra pendente para a volta.
  if (changeInfo.status === 'loading') hitCounter.clearScope(String(tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => clearTabState(tabId));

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
  clearTabState(source.tabId);
  if (reason === 'canceled_by_user') suspendedByUser = true;
  void persistCdpStatus();
});
