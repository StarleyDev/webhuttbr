/**
 * Motor "cdp": conecta o chrome.debugger nas abas que têm regras CDP e usa o domínio
 * Fetch do Chrome DevTools Protocol para pausar, alterar e devolver as respostas.
 * Pega tudo que passa pela rede da aba (documento, JS, CSS, JSON, imagens).
 */
import { decodeBase64ToBytes, encodeBytesToBase64, encodeTextToBase64 } from '../shared/base64';
import {
  BREAKPOINT_BODY_LIMIT,
  buildContinueRequestParams,
  buildEditedResponse,
  getBreakpointPauseId,
  getBreakpointTimeoutMs,
  isBreakpointActive,
  parseBreakpointPauseId,
} from '../shared/breakpoint-edit';
import {
  NULL_BODY_STATUSES,
  applyBodyAction,
  buildMockBody,
  getStatusText,
  isTextBodyAction,
  mergeResponseHeaders,
} from '../shared/body-transform';
import { convertHeaderObjectToEntries, isTextMimeType } from '../shared/capture-to-rule';
import { buildHitChange } from '../shared/hit-change';
import { RuleHitCounter } from '../shared/hit-counter';
import { convertRuleToCdpUrlPattern, findMatchingRule, isRuleApplicableToTab } from '../shared/match';
import { applyRequestChanges, hasRequestChanges } from '../shared/request-transform';
import { getCdpStatus, saveCdpStatus } from '../shared/storage';
import { getRuleModes, isResponseStatusAccepted, resolveRuleForHit } from '../shared/response-sequence';
import { renderRuleTemplates } from '../shared/template';
import { getThrottleDurationMs, isThrottleActive } from '../shared/throttle';
import type {
  BreakpointDecision, BreakpointPause, BreakpointRequestData, BreakpointResponseData, CdpErrorInfo, CdpStatus, HeaderEntry,
  HitChange, NetworkFailureReason, Rule,
} from '../shared/types';
import { isListeningOnTab } from '../shared/page-rules';
import type { ListenState } from '../shared/types';
import { clearPendingRequestsForTab, getCachedListenState, markNetworkRequestModified, processNetworkEvent } from './capture-recorder';
import { dropBreakpointPausesForTab, settleBreakpointPause, waitForBreakpointDecision } from './breakpoint-pauses';
import { saveRuleHit } from './hit-log';
import { getCachedRules, getCachedSettings } from './rules-cache';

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

function getCdpRulesForTab(rules: Rule[], tabId: number): Rule[] {
  return rules.filter((r) => r.enabled && r.engine === 'cdp' && isRuleApplicableToTab(r, tabId));
}

/**
 * A regra precisa pausar na ida? Mock e falha nem deixam a requisição sair (inclusive num passo
 * da sequência); modify que altera a requisição precisa mexer nela antes. O resto (só a
 * resposta) pausa na volta.
 */
function isRulePausingOnRequest(rule: Rule): boolean {
  return getRuleModes(rule).some((mode) => mode !== 'modify') || hasRequestChanges(rule.request)
    // Breakpoint na ida: precisa parar antes de a requisição sair.
    || (isBreakpointActive(rule.breakpoint) && rule.breakpoint.onRequest);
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

/**
 * Resposta pronta para o Fetch.fulfillRequest, montada pela regra antes do atraso, do limite de
 * banda e da pausa do breakpoint (que pode trocá-la).
 */
interface PreparedResponse {
  status: number;
  statusPhrase?: string;
  headers: HeaderEntry[];
  /** undefined = sem body. */
  bodyBase64?: string;
  /** Body em texto (só quando é texto e cabe no limite da pausa): o que a pausa mostra para editar. */
  bodyText?: string;
  /** Tamanho do body, para o limite de banda. */
  bodyBytes: number;
  /**
   * A regra alterou algo (ou tem atraso/limite). false = só foi lida para a pausa: sem edição,
   * a resposta segue como veio do servidor.
   */
  isChangedByRule: boolean;
  change: HitChange;
}

function getBase64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function buildMockResponse(params: FetchRequestPausedParams, rule: Rule): PreparedResponse {
  const body = buildMockBody(rule.response.body);
  const status = rule.response.status ?? 200;
  const bytes = new TextEncoder().encode(body);
  return {
    status,
    statusPhrase: getStatusText(status) || undefined,
    headers: mergeResponseHeaders([], rule, {
      bodyChanged: true,
      finalBody: body,
      requestOrigin: getHeaderValue(params.request.headers, 'Origin'),
    }),
    bodyBase64: encodeBytesToBase64(bytes),
    bodyText: body,
    bodyBytes: bytes.byteLength,
    isChangedByRule: true,
    change: buildHitChange({ finalBody: body }),
  };
}

/**
 * Modify: lê o body real e aplica a regra. undefined = nada a fazer (a resposta segue como veio).
 * Com `isNeededForPause`, lê a resposta mesmo sem alteração da regra, para o breakpoint mostrar.
 */
async function buildModifiedResponse(
  tabId: number,
  params: FetchRequestPausedParams,
  rule: Rule,
  isNeededForPause: boolean,
): Promise<PreparedResponse | undefined> {
  const originalStatus = params.responseStatusCode ?? 200;
  // Redirecionamento: o navegador precisa seguir o Location original.
  if (originalStatus >= 300 && originalStatus < 400) return undefined;
  // Fora do "só alterar quando": a resposta segue como veio do servidor.
  const isAccepted = isResponseStatusAccepted(rule, originalStatus);

  // Ação de texto em resposta binária (imagem, PDF, fonte) corromperia o conteúdo: só aplica em texto.
  const contentType = params.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const isTextResponse = contentType === '' || isTextMimeType(contentType);
  const changesBody = isAccepted && isTextBodyAction(rule.response.body) && isTextResponse;
  const changesMeta = isAccepted && (rule.response.status !== undefined || rule.response.headers.length > 0);
  const isChangedByRule = changesBody || changesMeta
    || (isAccepted && (rule.delayMs > 0 || isThrottleActive(rule.response.throttleKbps)));
  if (!isChangedByRule && !isNeededForPause) return undefined;

  const { body: rawBody, base64Encoded } = await sendCdpCommand<{ body: string; base64Encoded: boolean }>(
    tabId, 'Fetch.getResponseBody', { requestId: params.requestId },
  );

  let bodyBase64 = base64Encoded ? rawBody : encodeTextToBase64(rawBody);
  let originalText: string | undefined;
  let finalText: string | undefined;
  if (changesBody || (isNeededForPause && isTextResponse)) {
    originalText = base64Encoded ? new TextDecoder().decode(decodeBase64ToBytes(rawBody)) : rawBody;
    finalText = originalText;
  }
  if (changesBody && originalText !== undefined) {
    try {
      finalText = applyBodyAction(originalText, rule.response.body);
      bodyBase64 = encodeBytesToBase64(new TextEncoder().encode(finalText));
    } catch (error) {
      finalText = originalText;
      console.warn(`[WebHuttBr] Regra "${rule.name}" não aplicada no body de ${params.request.url}:`, error);
    }
  }

  const status = isAccepted ? rule.response.status ?? originalStatus : originalStatus;
  const bodyBytes = getBase64ByteLength(bodyBase64);
  return {
    status,
    statusPhrase: isAccepted && rule.response.status !== undefined ? getStatusText(status) || undefined : params.responseStatusText || undefined,
    // O body do getResponseBody já vem descomprimido: os headers de tamanho/compressão sempre saem.
    headers: isAccepted
      ? mergeResponseHeaders(params.responseHeaders ?? [], rule, { bodyChanged: true })
      : mergeResponseHeaders(params.responseHeaders ?? [], { mode: 'modify', response: { headers: [], body: { type: 'none' } } }, { bodyChanged: true }),
    bodyBase64,
    bodyText: finalText !== undefined && bodyBytes <= BREAKPOINT_BODY_LIMIT ? finalText : undefined,
    bodyBytes,
    isChangedByRule,
    change: buildHitChange({ originalStatus, originalBody: changesBody ? originalText : undefined, finalBody: changesBody ? finalText : undefined }),
  };
}

/** Entrega a resposta: espera o atraso e o tempo do limite de banda e responde de uma vez. */
async function fulfillPreparedResponse(tabId: number, requestId: string, rule: Rule, prepared: PreparedResponse): Promise<void> {
  const kbps = rule.response.throttleKbps;
  // O Fetch.fulfillRequest entrega o body inteiro de uma vez: o limite de banda vira o tempo que
  // o body levaria para chegar (a página não vê o progresso, só a demora total).
  const throttleMs = isThrottleActive(kbps) ? getThrottleDurationMs(prepared.bodyBytes, kbps) : 0;
  await waitForDelay(prepared.isChangedByRule ? rule.delayMs + throttleMs : 0);
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId,
    responseCode: prepared.status,
    responsePhrase: prepared.statusPhrase,
    responseHeaders: prepared.headers,
    body: NULL_BODY_STATUSES.has(prepared.status) ? undefined : prepared.bodyBase64,
  });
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
  isRequestChanged: boolean;
  /** URL para onde a regra mandou a requisição (só quando redirecionou). */
  redirectedTo?: string;
}
const pendingResponseRules = new Map<string, PendingResponseRule>();

function getPendingKey(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

/** Procura a regra, conta a aplicação e troca as variáveis {{…}}. */
async function findAndPrepareRule(tabId: number, params: FetchRequestPausedParams): Promise<Rule | undefined> {
  const [rules, settings] = await Promise.all([getCachedRules(), getCachedSettings()]);
  if (!settings.enabled) return undefined;
  const scope = String(tabId);
  const { url, method, postData } = params.request;
  const headers = convertHeaderObjectToEntries(params.request.headers);
  const rule = findMatchingRule(rules, {
    url, method, tabId, engine: 'cdp', bodyText: postData, headers,
    isWithinHitLimit: (r) => hitCounter.isWithinHitLimit(r, scope),
  });
  if (!rule) return undefined;
  const hitCount = hitCounter.registerHit(rule, scope);
  return renderRuleTemplates(resolveRuleForHit(rule, hitCount), { url, method, headers, bodyText: postData, hitCount });
}

function recordRuleHit(tabId: number, params: FetchRequestPausedParams, rule: Rule, status: number, change?: HitChange): void {
  saveRuleHit({
    at: Date.now(), tabId, ruleId: rule.id, ruleName: rule.name, engine: 'cdp',
    method: params.request.method, url: params.request.url, status,
    ...(change ? { change } : {}),
  });
}

// ───────────────────────────── breakpoint ─────────────────────────────

function getPageRequestData(params: FetchRequestPausedParams): BreakpointRequestData {
  return {
    method: params.request.method,
    url: params.request.url,
    headers: convertHeaderObjectToEntries(params.request.headers),
    ...(params.request.postData !== undefined ? { body: params.request.postData } : {}),
  };
}

/** Pausa a requisição (ida ou volta), avisa o painel e espera a decisão do usuário. */
function pauseForBreakpoint(
  tabId: number,
  params: FetchRequestPausedParams,
  rule: Rule,
  request: BreakpointRequestData,
  response?: BreakpointResponseData,
): Promise<BreakpointDecision | undefined> {
  const pausedAt = Date.now();
  const pause: BreakpointPause = {
    id: getBreakpointPauseId(tabId, params.requestId),
    tabId,
    stage: response ? 'response' : 'request',
    ruleId: rule.id,
    ruleName: rule.name,
    pausedAt,
    expiresAt: pausedAt + getBreakpointTimeoutMs(rule.breakpoint!),
    request,
    ...(response ? { response } : {}),
  };
  return waitForBreakpointDecision(pause);
}

async function abortPausedRequest(tabId: number, requestId: string): Promise<void> {
  await sendCdpCommand(tabId, 'Fetch.failRequest', { requestId, errorReason: 'Aborted' });
}

/**
 * Volta com breakpoint: mostra a resposta montada pela regra e entrega o que o usuário decidir.
 * Devolve o que foi entregue (para o log), ou undefined se nada da regra chegou à página.
 */
async function deliverResponseAfterBreakpoint(
  tabId: number,
  params: FetchRequestPausedParams,
  rule: Rule,
  prepared: PreparedResponse,
): Promise<{ status: number; change: HitChange } | 'aborted' | 'lost' | undefined> {
  const original: BreakpointResponseData = {
    status: prepared.status,
    headers: prepared.headers,
    body: prepared.bodyText ?? '',
    isBodyEditable: prepared.bodyText !== undefined,
  };
  const decision = await pauseForBreakpoint(tabId, params, rule, getPageRequestData(params), original);
  if (!decision) return 'lost';
  if (decision.action === 'abort') {
    await abortPausedRequest(tabId, params.requestId);
    return 'aborted';
  }
  if (decision.action === 'editResponse') {
    const edited = buildEditedResponse(original, decision.response, prepared.bodyBase64);
    const final: PreparedResponse = {
      ...prepared,
      status: edited.status,
      statusPhrase: edited.status !== prepared.status ? getStatusText(edited.status) || undefined : prepared.statusPhrase,
      headers: edited.headers,
      bodyBase64: edited.bodyBase64,
      bodyText: edited.bodyText,
      bodyBytes: edited.bodyBase64 ? getBase64ByteLength(edited.bodyBase64) : 0,
      isChangedByRule: true,
      change: buildHitChange({
        originalStatus: params.responseStatusCode,
        originalBody: prepared.change.originalBody ?? (params.responseStatusCode !== undefined ? original.body || undefined : undefined),
        finalBody: edited.bodyText,
      }),
    };
    await fulfillPreparedResponse(tabId, params.requestId, rule, final);
    return { status: final.status, change: final.change };
  }
  // Continuar sem mudar (ou o tempo acabou): entrega o que a regra montou.
  if (!prepared.isChangedByRule) {
    await continuePausedRequest(tabId, params.requestId);
    return undefined;
  }
  await fulfillPreparedResponse(tabId, params.requestId, rule, prepared);
  return { status: prepared.status, change: prepared.change };
}

function isBreakpointPausingOnRequest(rule: Rule): boolean {
  return isBreakpointActive(rule.breakpoint) && rule.breakpoint.onRequest;
}

function isBreakpointPausingOnResponse(rule: Rule): boolean {
  return isBreakpointActive(rule.breakpoint) && rule.breakpoint.onResponse;
}

/**
 * Decisão do painel sobre uma pausa. Se a pausa não existe mais aqui (o service worker reiniciou e
 * esqueceu), tenta ao menos soltar a requisição para a página não ficar presa.
 */
export async function resolveBreakpointPause(pauseId: string, decision: BreakpointDecision): Promise<{ ok: boolean }> {
  if (settleBreakpointPause(pauseId, decision)) return { ok: true };
  const ids = parseBreakpointPauseId(pauseId);
  if (ids && attachedTabIds.has(ids.tabId)) await continuePausedRequest(ids.tabId, ids.requestId);
  return { ok: false };
}

// ───────────────────────────── ida e volta ─────────────────────────────

/** Ida: mock e falha respondem aqui; modify altera a requisição (se pedir) e pede para pausar na volta. */
async function processPausedRequestStage(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const rule = await findAndPrepareRule(tabId, params);
  if (!rule) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  if (rule.mode === 'mock') {
    const prepared = buildMockResponse(params, rule);
    if (isBreakpointPausingOnResponse(rule)) {
      const result = await deliverResponseAfterBreakpoint(tabId, params, rule, prepared);
      if (result === 'lost') return;
      markNetworkRequestModified(params.networkId, rule);
      recordRuleHit(tabId, params, rule, result === 'aborted' || !result ? 0 : result.status, typeof result === 'object' ? result.change : undefined);
      return;
    }
    await fulfillPreparedResponse(tabId, params.requestId, rule, prepared);
    markNetworkRequestModified(params.networkId, rule);
    recordRuleHit(tabId, params, rule, prepared.status, prepared.change);
    return;
  }
  if (rule.mode === 'fail') {
    recordRuleHit(tabId, params, rule, 0);
    markNetworkRequestModified(params.networkId, rule);
    await failWithRule(tabId, params, rule);
    return;
  }

  const pageRequest = getPageRequestData(params);
  const request = { url: params.request.url, headers: pageRequest.headers, bodyText: params.request.postData };
  const changed = hasRequestChanges(rule.request) ? applyRequestChanges(rule, rule.request, request) : undefined;
  const isHeaderListChanged = !!changed && (rule.request!.headers.some((op) => op.name.trim()) || changed.bodyText !== undefined);
  // A requisição como vai sair (já com as alterações da regra).
  const outgoing: BreakpointRequestData = {
    method: pageRequest.method,
    url: changed?.url ?? pageRequest.url,
    headers: isHeaderListChanged ? changed!.headers : pageRequest.headers,
    ...(changed?.bodyText !== undefined ? { body: changed.bodyText } : pageRequest.body !== undefined ? { body: pageRequest.body } : {}),
  };
  const key = getPendingKey(tabId, params.requestId);
  const savePendingRule = (sent: BreakpointRequestData) => pendingResponseRules.set(key, {
    rule,
    isRequestChanged: !!changed || Object.keys(buildContinueRequestParams(params.requestId, pageRequest, sent)).length > 1,
    ...(sent.url.trim() !== pageRequest.url ? { redirectedTo: sent.url.trim() } : {}),
  });

  if (isBreakpointPausingOnRequest(rule)) {
    const decision = await pauseForBreakpoint(tabId, params, rule, outgoing);
    if (!decision) return;
    if (decision.action === 'abort') {
      recordRuleHit(tabId, params, rule, 0);
      markNetworkRequestModified(params.networkId, rule);
      await abortPausedRequest(tabId, params.requestId);
      return;
    }
    const sent = decision.action === 'editRequest' ? decision.request : outgoing;
    savePendingRule(sent);
    // Comparado com o que a página mandou: o CDP só troca o que vier nos parâmetros.
    await sendCdpCommand(tabId, 'Fetch.continueRequest', {
      ...buildContinueRequestParams(params.requestId, pageRequest, sent),
      interceptResponse: true,
    });
    return;
  }

  savePendingRule(outgoing);
  await sendCdpCommand(tabId, 'Fetch.continueRequest', {
    requestId: params.requestId,
    interceptResponse: true,
    // URL trocada aqui não aparece para a página (ela continua vendo a que pediu).
    ...(changed && changed.url !== params.request.url ? { url: changed.url } : {}),
    ...(isHeaderListChanged ? { headers: changed!.headers } : {}),
    ...(changed?.bodyText !== undefined ? { postData: encodeTextToBase64(changed.bodyText) } : {}),
  });
}

/** Volta: aplica a regra de modify na resposta real (e pausa, se a regra pedir). */
async function processPausedResponseStage(tabId: number, params: FetchRequestPausedParams): Promise<void> {
  const key = getPendingKey(tabId, params.requestId);
  const pending = pendingResponseRules.get(key);
  pendingResponseRules.delete(key);
  const rule = pending ? pending.rule : await findAndPrepareRule(tabId, params);

  if (!rule || rule.mode !== 'modify' || params.responseErrorReason) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  const isPausing = isBreakpointPausingOnResponse(rule);
  const prepared = await buildModifiedResponse(tabId, params, rule, isPausing);
  let result: { status: number; change: HitChange } | undefined;
  if (prepared && isPausing) {
    const outcome = await deliverResponseAfterBreakpoint(tabId, params, rule, prepared);
    if (outcome === 'lost') return;
    result = outcome === 'aborted' ? { status: 0, change: buildHitChange({ originalStatus: params.responseStatusCode }) } : outcome;
  } else if (prepared?.isChangedByRule) {
    await fulfillPreparedResponse(tabId, params.requestId, rule, prepared);
    result = { status: prepared.status, change: prepared.change };
  } else {
    await continuePausedRequest(tabId, params.requestId);
  }
  if (result === undefined) {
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

/** Esquece contagens, regras pendentes e pausas da aba (fechou ou saiu do debugger). */
function clearTabState(tabId: number): void {
  hitCounter.clearScope(String(tabId));
  dropBreakpointPausesForTab(tabId);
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
