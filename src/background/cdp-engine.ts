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
import { buildSetCookieHeaders } from '../shared/cookies';
import { describeFileBody, getBase64ByteLength, isFileBodyText } from '../shared/file-body';
import { buildGraphqlSchemaMockBody } from '../shared/graphql-mock';
import { buildHitChange } from '../shared/hit-change';
import { RuleHitCounter } from '../shared/hit-counter';
import { type RuleMatcher, convertRuleToCdpUrlPattern, createRuleMatcher, isRuleApplicableToTab } from '../shared/match';
import { applyRequestChanges, hasRequestChanges, isRequestHeaderListChanged } from '../shared/request-transform';
import { getCdpStatus, saveCdpStatus } from '../shared/storage';
import { getRuleModes, isResponseStatusAccepted, resolveRuleForHit } from '../shared/response-sequence';
import { mergeScriptHeaders } from '../shared/script-basics';
import { renderRuleTemplates } from '../shared/template';
import { getThrottleDurationMs, isThrottleActive } from '../shared/throttle';
import type {
  BreakpointDecision, BreakpointPause, BreakpointRequestData, BreakpointResponseData, CdpErrorInfo, CdpStatus, CrudHttpResponse, HeaderEntry,
  HitChange, NetworkFailureReason, Rule, ScriptResult,
} from '../shared/types';
import { isListeningOnTab } from '../shared/page-rules';
import type { ListenState } from '../shared/types';
import { clearPendingRequestsForTab, getCachedListenState, markNetworkRequestModified, processNetworkEvent } from './capture-recorder';
import { dropBreakpointPausesForTab, settleBreakpointPause, waitForBreakpointDecision } from './breakpoint-pauses';
import { saveRuleHit } from './hit-log';
import { getCdpChaosRule, isCdpChaosOnTab } from './chaos-mode';
import { pickChaosOverMatchedRule } from '../shared/chaos-roll';
import { isMapRemoteRuleId } from '../shared/map-remote';
import { runBodyScript } from './script-runner';
import { runCrudRequest } from './crud-store';
import { checkRuleRateLimit } from './rate-limiter';
import { getCachedChaosConfig, getCachedRules, getCachedSettings } from './rules-cache';
import { applyLiveFileContent, getLiveFileIdOfResponse } from '../shared/live-file';
import { readLiveFileContent } from './live-files';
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
  return getRuleModes(rule).some((mode) => mode !== 'modify') || hasRequestChanges(rule.request)
    // Breakpoint na ida: precisa parar antes de a requisição sair.
    || (isBreakpointActive(rule.breakpoint) && rule.breakpoint.onRequest)
    // Limite de chamadas: o 429 sai antes de a requisição chegar ao servidor.
    || !!rule.rateLimit;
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
 * Outro recurso que precisa do debugger em certas abas (viagem no tempo pelo CDP): diz quais abas
 * e é avisado quando o debugger conecta numa delas (para aplicar o que é dele).
 */
export interface ExtraCdpTabs {
  getTabIds(): Promise<number[]>;
  onAttached(tabId: number): Promise<void>;
}

let extraCdpTabs: ExtraCdpTabs = { getTabIds: async () => [], onAttached: async () => undefined };

export function setExtraCdpTabs(provider: ExtraCdpTabs): void {
  extraCdpTabs = provider;
}

/**
 * Abas que deveriam estar com o debugger: as das regras CDP (todas, se houver regra global; as de
 * página no domínio, se houver regra de domínio) e as da escuta no modo completo. Atualiza o cache
 * de URL das abas no caminho.
 */
async function getDesiredTabIds(rules: Rule[], rulesEnabled: boolean, listenState: ListenState): Promise<Set<number>> {
  const cdpRules = rulesEnabled ? rules.filter((r) => r.enabled && r.engine === 'cdp' && r.mode !== 'stream') : [];
  const isListeningCdp = listenState.active && listenState.engine === 'cdp';
  const extraTabIds = new Set(await extraCdpTabs.getTabIds());
  const chaos = rulesEnabled ? await getCachedChaosConfig() : undefined;
  const isChaosOnCdp = !!chaos?.enabled && chaos.engine === 'cdp';
  const desired = new Set<number>();
  if (cdpRules.length === 0 && !isListeningCdp && extraTabIds.size === 0 && !isChaosOnCdp) return desired;

  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    const pageUrl = getScopePageUrlOfTab(tab);
    setCachedTabPageUrl(tab.id, pageUrl);
    if (!isDebuggableUrl(tab.url ?? tab.pendingUrl)) continue;
    const tabId = tab.id;
    const hasRuleForTab = cdpRules.some((r) => isRuleApplicableToTab(r, tabId, pageUrl));
    const hasChaosForTab = isChaosOnCdp && await isCdpChaosOnTab(tabId, pageUrl);
    if (hasRuleForTab || isListeningOnTab(listenState, tabId, 'cdp') || extraTabIds.has(tabId) || hasChaosForTab) desired.add(tabId);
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
      // Modo caos: toda requisição da aba pausa na ida (o sorteio decide se mexe nela).
      if (settings.enabled && await isCdpChaosOnTab(tabId, pageUrl)) patterns.push({ urlPattern: '*', requestStage: 'Request' });
      const isListening = isListeningOnTab(listenState, tabId, 'cdp');
      const signature = JSON.stringify({ patterns, isListening });
      if (attachedTabIds.has(tabId) && patternsSignatureByTab.get(tabId) === signature) continue;
      const wasAttached = attachedTabIds.has(tabId);
      await attachDebuggerToTab(tabId);
      if (!wasAttached) await extraCdpTabs.onAttached(tabId).catch(() => undefined);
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

/** Regra já preparada para a chamada e o número da chamada (o código JS recebe em `context.hit`). */
interface PreparedRule {
  rule: Rule;
  hitCount: number;
  /** A chamada passou do limite da regra: responde este 429 (a regra em si não roda). */
  rateLimitResponse?: CrudHttpResponse;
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

/**
 * Resposta pronta para o Fetch.fulfillRequest, já com código JS, arquivo local e Set-Cookie
 * aplicados. Montada antes do atraso, do limite de banda e da pausa do breakpoint (que pode trocá-la).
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

function buildPreparedBody(bodyBase64: string, bodyText: string | undefined): Pick<PreparedResponse, 'bodyBase64' | 'bodyText' | 'bodyBytes'> {
  const bodyBytes = getBase64ByteLength(bodyBase64);
  return { bodyBase64, bodyText: bodyText !== undefined && bodyBytes <= BREAKPOINT_BODY_LIMIT ? bodyText : undefined, bodyBytes };
}

/** Mock: monta a resposta inteira (código JS, arquivo local ou body da regra) e os Set-Cookie. */
async function buildMockResponse(params: FetchRequestPausedParams, prepared: PreparedRule): Promise<PreparedResponse> {
  const { rule } = prepared;
  if (rule.crud) {
    // Mock com memória: os dados ficam no service worker, os mesmos do motor página.
    const { url, method, postData, headers: requestHeaders } = params.request;
    const crud = await runCrudRequest(rule.id, rule.crud, { url, method, headers: convertHeaderObjectToEntries(requestHeaders), bodyText: postData });
    return {
      status: crud.status,
      statusPhrase: getStatusText(crud.status) || undefined,
      headers: [
        ...mergeResponseHeaders(crud.headers, rule, {
          bodyChanged: true, finalBody: crud.body || undefined, requestOrigin: getHeaderValue(requestHeaders, 'Origin'),
        }),
        ...buildSetCookieHeaders(rule),
      ],
      ...buildPreparedBody(encodeTextToBase64(crud.body), crud.body),
      isChangedByRule: true,
      change: buildHitChange({ finalBody: crud.body }),
    };
  }
  const fileBody = rule.response.body.type === 'file' ? rule.response.body : undefined;
  const script = await runRuleScriptSafely(prepared, params);
  // Arquivo local: os bytes vão direto (vale para binário); o Log mostra o texto ou nome e tamanho.
  const { url, method, postData } = params.request;
  const body = rule.response.body.type === 'script'
    ? script.result?.body ?? ''
    : rule.response.body.type === 'graphqlSchema'
      // Mock de GraphQL: a resposta sai da query da requisição (postData ou ?query=).
      ? buildGraphqlSchemaMockBody(rule.response.body, rule.graphqlSchemas, { url, method, bodyText: postData })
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
  const isBodyText = !fileBody || isFileBodyText(fileBody);
  return {
    status,
    statusPhrase: getStatusText(status) || undefined,
    headers,
    ...buildPreparedBody(fileBody ? fileBody.dataBase64 : encodeTextToBase64(body), isBodyText ? body : undefined),
    isChangedByRule: true,
    change: { ...buildHitChange({ finalBody: body }), ...(script.error ? { scriptError: script.error } : {}) },
  };
}

/**
 * Modify: lê o body real e aplica a regra (código JS, arquivo local, Set-Cookie). undefined = nada a
 * fazer (a resposta segue como veio). Com `isNeededForPause`, lê a resposta mesmo sem alteração da
 * regra, para o breakpoint mostrar.
 */
async function buildModifiedResponse(
  tabId: number,
  params: FetchRequestPausedParams,
  prepared: PreparedRule,
  isNeededForPause: boolean,
): Promise<PreparedResponse | undefined> {
  const { rule } = prepared;
  const originalStatus = params.responseStatusCode ?? 200;
  // Redirecionamento: o navegador precisa seguir o Location original.
  if (originalStatus >= 300 && originalStatus < 400) return undefined;
  // Fora do "só alterar quando": a resposta segue como veio do servidor (só a pausa ainda olha).
  const isAccepted = isResponseStatusAccepted(rule, originalStatus);
  if (!isAccepted && !isNeededForPause) return undefined;

  const contentType = params.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const isTextResponse = contentType === '' || isTextMimeType(contentType);
  const setCookieHeaders = isAccepted ? buildSetCookieHeaders(rule) : [];
  const status = isAccepted ? rule.response.status ?? originalStatus : originalStatus;
  const responsePhrase = isAccepted && rule.response.status !== undefined
    ? getStatusText(status) || undefined
    : params.responseStatusText || undefined;
  // O body do getResponseBody já vem descomprimido: os headers de tamanho/compressão sempre saem.
  const baseHeaders = isAccepted
    ? mergeResponseHeaders(params.responseHeaders ?? [], rule, { bodyChanged: true })
    : mergeResponseHeaders(params.responseHeaders ?? [], { mode: 'modify', response: { headers: [], body: { type: 'none' } } }, { bodyChanged: true });

  // Arquivo local: troca o body inteiro, texto ou binário, sem ler o original.
  if (isAccepted && rule.response.body.type === 'file') {
    const fileBody = rule.response.body;
    const fileText = describeFileBody(fileBody);
    return {
      status,
      statusPhrase: responsePhrase,
      headers: [...baseHeaders, ...setCookieHeaders],
      ...buildPreparedBody(fileBody.dataBase64, isFileBodyText(fileBody) ? fileText : undefined),
      isChangedByRule: true,
      change: buildHitChange({ originalStatus, finalBody: fileText }),
    };
  }

  // Ação de texto em resposta binária (imagem, PDF, fonte) corromperia o conteúdo: só aplica em texto.
  const changesBody = isAccepted && isTextBodyAction(rule.response.body) && isTextResponse;
  const changesMeta = isAccepted && (rule.response.status !== undefined || rule.response.headers.length > 0 || setCookieHeaders.length > 0);
  const isChangedByRule = changesBody || changesMeta
    || (isAccepted && (rule.delayMs > 0 || isThrottleActive(rule.response.throttleKbps)));
  if (!isChangedByRule && !isNeededForPause) return undefined;

  const { body: rawBody, base64Encoded } = await sendCdpCommand<{ body: string; base64Encoded: boolean }>(
    tabId, 'Fetch.getResponseBody', { requestId: params.requestId },
  );

  let bodyBase64 = base64Encoded ? rawBody : encodeTextToBase64(rawBody);
  let originalText: string | undefined;
  let finalText: string | undefined;
  let script: { result?: ScriptResult; error?: string } = {};
  if (changesBody || (isNeededForPause && isTextResponse)) {
    originalText = base64Encoded ? new TextDecoder().decode(decodeBase64ToBytes(rawBody)) : rawBody;
    finalText = originalText;
  }
  if (changesBody && originalText !== undefined) {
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
  return {
    status: finalStatus,
    statusPhrase: scriptStatus !== undefined ? getStatusText(finalStatus) || undefined : responsePhrase,
    headers: [...mergeScriptHeaders(baseHeaders, script.result?.headers), ...setCookieHeaders],
    ...buildPreparedBody(bodyBase64, finalText),
    isChangedByRule,
    change: {
      ...buildHitChange({ originalStatus, originalBody: changesBody ? originalText : undefined, finalBody: changesBody ? finalText : undefined }),
      ...(script.error ? { scriptError: script.error } : {}),
    },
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
  hitCount: number;
  isRequestChanged: boolean;
  /** URL para onde a regra mandou a requisição (só quando redirecionou). */
  redirectedTo?: string;
}
const pendingResponseRules = new Map<string, PendingResponseRule>();

function getPendingKey(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

/**
 * Índice das regras HTTP do CDP, montado uma vez por versão do cache (getCachedRules devolve a
 * mesma lista até as regras, grupos ou ambiente mudarem).
 */
const ruleMatcherByRules = new WeakMap<Rule[], RuleMatcher<Rule>>();

function getCdpRuleMatcher(rules: Rule[]): RuleMatcher<Rule> {
  let matcher = ruleMatcherByRules.get(rules);
  if (!matcher) {
    // WebSocket/SSE (`stream`) só existe no motor página.
    matcher = createRuleMatcher(rules.filter((r) => r.mode !== 'stream'));
    ruleMatcherByRules.set(rules, matcher);
  }
  return matcher;
}

/**
 * Procura a regra, conta a aplicação e troca as variáveis {{…}}. Com `isRateLimitChecked` (só na
 * ida), confere antes o limite de chamadas: passou dele, devolve o 429 sem contar a aplicação.
 */
async function findAndPrepareRule(tabId: number, params: FetchRequestPausedParams, isRateLimitChecked = false): Promise<PreparedRule | undefined> {
  const [rules, settings] = await Promise.all([getCachedRules(), getCachedSettings()]);
  if (!settings.enabled) return undefined;
  const scope = String(tabId);
  const { url, method, postData } = params.request;
  const headers = convertHeaderObjectToEntries(params.request.headers);
  const pageUrl = await getCachedTabPageUrl(tabId);
  const rule = getCdpRuleMatcher(rules).findMatchingRule({
    url, method, tabId, pageUrl, engine: 'cdp', bodyText: postData, headers,
    isWithinHitLimit: (r) => hitCounter.isWithinHitLimit(r, scope),
  });
  if (!rule) return undefined;
  if (isRateLimitChecked && rule.rateLimit) {
    const decision = await checkRuleRateLimit(rule, pageUrl, getHeaderValue(params.request.headers, 'Origin'));
    if (decision.isLimited) return { rule, hitCount: 0, rateLimitResponse: decision.response };
  }
  const hitCount = hitCounter.registerHit(rule, scope);
  const rendered = renderRuleTemplates(resolveRuleForHit(rule, hitCount), { url, method, headers, bodyText: postData, hitCount });
  // Arquivo local sempre atualizado: relê o arquivo agora (cache pelo lastModified).
  const liveFileId = getLiveFileIdOfResponse(rendered);
  return { rule: liveFileId ? applyLiveFileContent(rendered, await readLiveFileContent(liveFileId)) : rendered, hitCount };
}

/** Modo caos: regra temporária para a chamada que nenhuma regra pegou (undefined = segue normal). */
async function findChaosRule(tabId: number, params: FetchRequestPausedParams): Promise<Rule | undefined> {
  if (!(await getCachedSettings()).enabled) return undefined;
  return getCdpChaosRule(tabId, await getCachedTabPageUrl(tabId), {
    method: params.request.method, url: params.request.url, resourceType: params.resourceType,
  });
}

/**
 * Ida: regra do usuário primeiro; sem ela (ou só o Map Remote casou), o caos sorteia. Regras do
 * caos e do Map Remote não passam pelo limite de chamadas. Ver pickChaosOverMatchedRule.
 */
async function findAndPrepareRuleWithChaos(tabId: number, params: FetchRequestPausedParams): Promise<PreparedRule | undefined> {
  const prepared = await findAndPrepareRule(tabId, params, true);
  if (prepared && !isMapRemoteRuleId(prepared.rule.id)) return prepared;
  const chaosRule = await findChaosRule(tabId, params);
  const rule = pickChaosOverMatchedRule(prepared?.rule, chaosRule && (() => chaosRule));
  if (!rule || rule === prepared?.rule) return prepared;
  return { rule, hitCount: 1 };
}

function recordRuleHit(tabId: number, params: FetchRequestPausedParams, rule: Rule, status: number, change?: HitChange, isRateLimited?: boolean): void {
  saveRuleHit({
    at: Date.now(), tabId, ruleId: rule.id, ruleName: rule.name, engine: 'cdp',
    method: params.request.method, url: params.request.url, status,
    ...(change ? { change } : {}),
    ...(isRateLimited ? { isRateLimited: true } : {}),
  });
}

/** Passou do limite de chamadas: entrega o 429 (sem atraso nem limite de banda) e registra no Log. */
async function fulfillRateLimitedRequest(tabId: number, params: FetchRequestPausedParams, rule: Rule, response: CrudHttpResponse): Promise<void> {
  await sendCdpCommand(tabId, 'Fetch.fulfillRequest', {
    requestId: params.requestId,
    responseCode: response.status,
    responsePhrase: getStatusText(response.status) || undefined,
    responseHeaders: response.headers,
    body: encodeTextToBase64(response.body),
  });
  markNetworkRequestModified(params.networkId, rule);
  recordRuleHit(tabId, params, rule, response.status, buildHitChange({ finalBody: response.body }), true);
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
 * Volta com breakpoint: mostra a resposta já montada pela regra (código JS, arquivo e cookies
 * aplicados) e entrega o que o usuário decidir. Devolve o que foi entregue (para o log), ou
 * undefined se nada da regra chegou à página.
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
      change: {
        ...prepared.change,
        ...buildHitChange({
          originalStatus: params.responseStatusCode,
          originalBody: prepared.change.originalBody ?? (params.responseStatusCode !== undefined ? original.body || undefined : undefined),
          finalBody: edited.bodyText ?? prepared.change.finalBody,
        }),
      },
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
  const prepared = await findAndPrepareRuleWithChaos(tabId, params);
  if (!prepared) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  if (prepared.rateLimitResponse) {
    await fulfillRateLimitedRequest(tabId, params, prepared.rule, prepared.rateLimitResponse);
    return;
  }
  const { rule, hitCount } = prepared;
  if (rule.mode === 'mock') {
    const response = await buildMockResponse(params, prepared);
    if (isBreakpointPausingOnResponse(rule)) {
      const result = await deliverResponseAfterBreakpoint(tabId, params, rule, response);
      if (result === 'lost') return;
      markNetworkRequestModified(params.networkId, rule);
      recordRuleHit(tabId, params, rule, typeof result === 'object' ? result.status : 0, typeof result === 'object' ? result.change : undefined);
      return;
    }
    await fulfillPreparedResponse(tabId, params.requestId, rule, response);
    markNetworkRequestModified(params.networkId, rule);
    recordRuleHit(tabId, params, rule, response.status, response.change);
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
  const isHeaderListChanged = !!changed && isRequestHeaderListChanged(rule.request!);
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
    hitCount,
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
  const prepared = pending ? { rule: pending.rule, hitCount: pending.hitCount } : await findAndPrepareRule(tabId, params);
  const rule = prepared?.rule;

  if (!prepared || !rule || rule.mode !== 'modify' || params.responseErrorReason) {
    await continuePausedRequest(tabId, params.requestId);
    return;
  }
  const isPausing = isBreakpointPausingOnResponse(rule);
  const response = await buildModifiedResponse(tabId, params, prepared, isPausing);
  let result: { status: number; change: HitChange } | undefined;
  if (response && isPausing) {
    const outcome = await deliverResponseAfterBreakpoint(tabId, params, rule, response);
    if (outcome === 'lost') return;
    result = outcome === 'aborted' ? { status: 0, change: buildHitChange({ originalStatus: params.responseStatusCode }) } : outcome;
  } else if (response?.isChangedByRule) {
    await fulfillPreparedResponse(tabId, params.requestId, rule, response);
    result = { status: response.status, change: response.change };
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
