/**
 * Motor "page": roda no mundo MAIN (junto do JS da página) e troca window.fetch,
 * XMLHttpRequest, WebSocket e EventSource por versões que aplicam as regras. Não tem acesso a chrome.*:
 * recebe as regras do content script ISOLATED por CustomEvent.
 */
import {
  NULL_BODY_STATUSES,
  applyBodyAction,
  buildMockBody,
  getStatusText,
  isTextBodyAction,
  mergeResponseHeaders,
} from '../shared/body-transform';
import { buildDocumentCookieAssignments, buildSetCookieValue, isSameCookieHost } from '../shared/cookies';
import { describeFileBody, getFileBodyBytes } from '../shared/file-body';
import { buildGraphqlSchemaMockBody } from '../shared/graphql-mock';
import { createChaosPicker, pickChaosOverMatchedRule } from '../shared/chaos-roll';
import { buildHitChange } from '../shared/hit-change';
import { RuleHitCounter } from '../shared/hit-counter';
import { type RuleMatcher, createRuleMatcher, findMatchingRule } from '../shared/match';
import {
  type ChangedRequest,
  applyRequestChanges,
  hasRequestChanges,
} from '../shared/request-transform';
import { isResponseStatusAccepted, resolveRuleForHit } from '../shared/response-sequence';
import { isStreamRuleForProtocol } from '../shared/stream-mock';
import { SCRIPT_TIMEOUT_MS, mergeScriptHeaders } from '../shared/script-basics';
import { renderRuleTemplates } from '../shared/template';
import { buildThrottleChunkPlan, createThrottledStream, createThrottledStreamFromBytes, isThrottleActive } from '../shared/throttle';
import type {
  HeaderEntry, HitChange, HitLogEntry, PageRulesPayload, PageEngineRule, RuleScriptRunRequest, RuleScriptRunResponse, ScriptResult,
} from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent, parseBridgeEventDetail } from './bridge-events';
import {
  type CapturedRequestInfo,
  captureFailedExchange,
  captureFetchExchange,
  captureXhrExchange,
  convertHeadersToEntries,
  describeRequestBody,
  readProtobufRequestBodyBase64,
} from './page-capture';
import { installConsoleCapture } from './page-console-capture';
import { installStreamInterception } from './page-stream-engine';
import { createStreamConnectionRecorder } from './page-stream-capture';
import { createCrudAndRateLimitRequesters } from './crud-rate-limit-bridge';
import { createLiveFileRequester } from './live-file-bridge';
import { applyLiveFileContent, getLiveFileIdOfResponse } from '../shared/live-file';

interface OriginalNetworkApis {
  fetch: typeof window.fetch;
  xhrOpen: XMLHttpRequest['open'];
  xhrSend: XMLHttpRequest['send'];
  xhrSetRequestHeader: XMLHttpRequest['setRequestHeader'];
  xhrAbort: XMLHttpRequest['abort'];
}

/**
 * Funções nativas do navegador, guardadas na primeira injeção. Uma injeção nova (extensão
 * atualizada com a aba aberta) parte delas e substitui o patch antigo em vez de empilhar.
 */
function getOriginalNetworkApis(): OriginalNetworkApis {
  const key = Symbol.for('webhuttbr.originalNetworkApis');
  const scope = window as unknown as Record<symbol, OriginalNetworkApis | undefined>;
  scope[key] ??= {
    fetch: window.fetch,
    xhrOpen: XMLHttpRequest.prototype.open,
    xhrSend: XMLHttpRequest.prototype.send,
    xhrSetRequestHeader: XMLHttpRequest.prototype.setRequestHeader,
    xhrAbort: XMLHttpRequest.prototype.abort,
  };
  return scope[key]!;
}

/** Instala o motor página: troca fetch, XMLHttpRequest, WebSocket e EventSource. */
export function installPageEngine(): void {
  /** Tempo máximo que uma requisição feita logo no início espera as regras chegarem. */
  const RULES_WAIT_TIMEOUT_MS = 1500;

  const originals = getOriginalNetworkApis();
  const originalFetch = originals.fetch.bind(window);
  const OriginalXHR = window.XMLHttpRequest;
  const originalXhrOpen = originals.xhrOpen;
  const originalXhrSend = originals.xhrSend;
  const originalXhrSetRequestHeader = originals.xhrSetRequestHeader;
  const originalXhrAbort = originals.xhrAbort;

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  let rulesPayload: PageRulesPayload | undefined;
  /** Regras de fetch/XHR (as `stream` são só de WebSocket/EventSource). */
  let httpRules: PageEngineRule[] = [];
  /** Índice das regras de fetch/XHR, montado uma vez por payload (o casamento roda a cada requisição). */
  let httpRuleMatcher: RuleMatcher<PageEngineRule> = createRuleMatcher([]);
  /** Modo caos desta página (undefined = desligado: nenhum custo por requisição). */
  let chaosPicker: ((method: string, url: string) => PageEngineRule | undefined) | undefined;
  let markRulesReady: () => void = () => undefined;
  const rulesReady = new Promise<void>((resolve) => {
    markRulesReady = resolve;
    setTimeout(resolve, RULES_WAIT_TIMEOUT_MS);
  });

  document.addEventListener(BRIDGE_EVENTS.rulesUpdated, (event) => {
    const payload = parseBridgeEventDetail<PageRulesPayload>(event);
    if (!payload) return;
    rulesPayload = payload;
    // Console só é trocado quando uma gravação de sessão começa nesta aba (e fica só repassando depois).
    if (payload.recordSession) installConsoleCapture(isRecordingSession);
    httpRules = payload.rules.filter((rule) => rule.mode !== 'stream');
    httpRuleMatcher = createRuleMatcher(httpRules);
    chaosPicker = payload.chaos ? createChaosPicker(payload.chaos, 'page') : undefined;
    markRulesReady();
  });
  dispatchBridgeEvent(BRIDGE_EVENTS.rulesRequested);

  // ───────────────────────────── código JS da regra ─────────────────────────────

  /** Folga além do tempo do código: ida e volta pelo content script, service worker e offscreen. */
  const SCRIPT_BRIDGE_GRACE_MS = 5000;
  const pendingScriptRuns = new Map<string, (response: RuleScriptRunResponse) => void>();

  document.addEventListener(BRIDGE_EVENTS.scriptRunCompleted, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; response: RuleScriptRunResponse }>(event);
    if (!detail?.response) return;
    pendingScriptRuns.get(detail.id)?.(detail.response);
    pendingScriptRuns.delete(detail.id);
  });

  /**
   * Pede ao service worker (pelo content script ISOLATED) para rodar o código da regra na sandbox.
   * Vai só o id da regra e os dados da chamada: o código nunca passa por este mundo.
   */
  function requestRuleScriptRun(run: RuleScriptRunRequest): Promise<ScriptResult> {
    return new Promise((resolve, reject) => {
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        pendingScriptRuns.delete(id);
        reject(new Error(`timeout (${SCRIPT_TIMEOUT_MS} ms)`));
      }, SCRIPT_TIMEOUT_MS + SCRIPT_BRIDGE_GRACE_MS);
      pendingScriptRuns.set(id, (response) => {
        clearTimeout(timer);
        if (response.ok) resolve(response.result);
        else reject(new Error(response.error));
      });
      dispatchBridgeEvent(BRIDGE_EVENTS.scriptRunRequested, { id, run });
    });
  }

  /** Roda o código; erro ou tempo esgotado vira `error` (quem chama segue com a resposta original). */
  async function runRuleScriptSafely(rule: PageEngineRule, run: RuleScriptRunRequest): Promise<{ result?: ScriptResult; error?: string }> {
    try {
      return { result: await requestRuleScriptRun(run) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WebHuttBr] Código JS da regra "${rule.name}" falhou em ${run.request.url}; seguindo com a resposta original:`, message);
      return { error: message };
    }
  }

  /** Conta as aplicações de cada regra (limite "só nas N primeiras"); zera ao recarregar a página. */
  const hitCounter = new RuleHitCounter();

  /** Mock com memória (CRUD) e limite de chamadas (429): decididos no service worker, pelo content script. */
  const { requestCrudResponse, requestRateLimitDecision } = createCrudAndRateLimitRequesters();

  /** Arquivo local sempre atualizado: o service worker relê o arquivo; sem resposta, vale a cópia da regra. */
  const requestLiveFileContent = createLiveFileRequester();
  async function applyCurrentLiveFileContent(rule: PageEngineRule, hitCount: number): Promise<PageEngineRule> {
    if (!getLiveFileIdOfResponse(rule)) return rule;
    try {
      return applyLiveFileContent(rule, await requestLiveFileContent({ ruleId: rule.id, hitCount }));
    } catch {
      return rule;
    }
  }

  /**
   * Alguma regra que pode casar com a requisição (escopo, método, URL, headers, query) olha o body?
   * Só então ele é lido. Na dúvida (erro), lê: o body nunca muda o resultado de uma regra que não o olha.
   */
  function isRequestBodyNeededForRules(url: string, method: string, headers: HeaderEntry[]): boolean {
    if (!rulesPayload?.enabled || httpRules.length === 0) return false;
    try {
      return httpRuleMatcher.isRequestBodyNeeded({ url, method, tabId: rulesPayload.tabId, pageUrl: rulesPayload.pageUrl, engine: 'page', headers });
    } catch {
      return true;
    }
  }

  function findPageRule(url: string, method: string, headers: HeaderEntry[], bodyText?: string): PageEngineRule | undefined {
    if (!rulesPayload?.enabled) return undefined;
    const rule = httpRules.length === 0 ? undefined : httpRuleMatcher.findMatchingRule({
      url, method, tabId: rulesPayload.tabId, pageUrl: rulesPayload.pageUrl, engine: 'page', bodyText, headers,
      isWithinHitLimit: (candidate) => hitCounter.isWithinHitLimit(candidate),
    });
    // Modo caos: só nas chamadas que nenhuma regra do usuário pegou (o Map Remote não conta; ver chaos-roll.ts).
    return pickChaosOverMatchedRule(rule, chaosPicker && (() => chaosPicker!(method, url)));
  }

  /** Como findPageRule, mas uma regra malformada vira "sem regra" em vez de quebrar a página. */
  function findPageRuleSafely(url: string, method: string, headers: HeaderEntry[], bodyText?: string): PageEngineRule | undefined {
    try {
      return findPageRule(url, method, headers, bodyText);
    } catch (error) {
      warnRuleFailure(undefined, url, error);
      return undefined;
    }
  }

  function reportRuleHit(rule: PageEngineRule, method: string, url: string, status: number, change?: HitChange, isRateLimited?: boolean): void {
    const hit: Omit<HitLogEntry, 'tabId' | 'at'> = {
      ruleId: rule.id, ruleName: rule.name, engine: 'page', method, url, status,
      ...(change ? { change } : {}),
      ...(isRateLimited ? { isRateLimited: true } : {}),
    };
    dispatchBridgeEvent(BRIDGE_EVENTS.ruleHit, hit);
  }

  function waitForDelay(ms: number): Promise<void> {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  /** Gravação de sessão nesta aba (frame principal). */
  function isRecordingSession(): boolean {
    return rulesPayload?.recordSession === true;
  }

  /** Modo escuta ou gravação de sessão ativos nesta aba (só vale depois que as regras chegaram). */
  function isCaptureActive(): boolean {
    return rulesPayload?.capture === true || isRecordingSession();
  }

  function resolveUrl(url: string | URL): string {
    try {
      return new URL(String(url), location.href).href;
    } catch {
      return String(url);
    }
  }

  /** Resultado de aplicar uma regra: o que a página vai receber. */
  interface RuleResponse {
    status: number;
    statusText: string;
    headers: HeaderEntry[];
    /** null = manter o stream original (só status/headers mudaram). */
    body: ArrayBuffer | null;
    originalResponse?: Response;
    /** URL que a página vê (a original, mesmo quando a regra redirecionou). */
    responseUrl: string;
    /** Antes × depois, para o Log. */
    change?: HitChange;
    /**
     * A regra não agiu: o status real ficou fora do "só alterar quando" e a requisição não foi
     * alterada. A página recebe a resposta original e nada vai para o log.
     */
    isSkipped?: boolean;
    /** 429 do limite de chamadas da regra (a regra em si não rodou). */
    isRateLimited?: boolean;
  }

  /**
   * Limite de chamadas: pergunta ao service worker se esta chamada passou do limite. Passou = a
   * resposta 429 pronta; não passou (ou o worker não respondeu) = undefined, e a regra age normalmente.
   */
  async function getRateLimitedResponse(rule: PageEngineRule, url: string): Promise<RuleResponse | undefined> {
    try {
      const decision = await requestRateLimitDecision(rule.id);
      if (!decision?.isLimited) return undefined;
      const { status, headers, body } = decision.response;
      return {
        status, statusText: getStatusText(status), headers,
        body: textEncoder.encode(body).buffer as ArrayBuffer,
        responseUrl: url,
        isRateLimited: true,
        change: buildHitChange({ finalBody: body }),
      };
    } catch (error) {
      console.warn(`[WebHuttBr] Limite de chamadas da regra "${rule.name}" indisponível em ${url}; seguindo sem limitar:`, error);
      return undefined;
    }
  }

  /** A requisição como a página fez (antes das alterações da regra). */
  interface PageRequest {
    url: string;
    method: string;
    headers: HeaderEntry[];
    bodyText?: string;
    signal?: AbortSignal;
  }

  /**
   * Falha da requisição de verdade (rede, CORS, abort) ou simulada pelo modo falha. Diferencia
   * de um erro ao aplicar a regra: o de rede segue para a página; o da regra cai para a original.
   */
  class RequestFailedError extends Error {
    constructor(readonly originalError: unknown, readonly isTimeout = false) {
      super('requisição falhou');
    }
  }

  async function performRequestOrMarkFailure(performRequest: () => Promise<Response>): Promise<Response> {
    try {
      return await performRequest();
    } catch (error) {
      throw new RequestFailedError(error);
    }
  }

  function warnRuleFailure(rule: PageEngineRule | undefined, url: string, error: unknown): void {
    console.warn(`[WebHuttBr] Regra${rule ? ` "${rule.name}"` : ''} não aplicada em ${url}; seguindo com a requisição original:`, error);
  }

  /** "Nunca responde": só termina se a página cancelar (abort/timeout). */
  function waitUntilAborted(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_resolve, reject) => {
      if (!signal) return;
      if (signal.aborted) reject(new RequestFailedError(signal.reason, signal.reason === 'timeout'));
      signal.addEventListener('abort', () => reject(new RequestFailedError(signal.reason, signal.reason === 'timeout')), { once: true });
    });
  }

  /**
   * Cookie e Set-Cookie são proibidos no fetch/XHR: o motor grava com document.cookie, que só
   * alcança o host da própria página (e não mexe em cookies HttpOnly). O cookie fica gravado.
   */
  function writeDocumentCookies(assignments: string[], requestUrl: string): void {
    if (assignments.length === 0 || !isSameCookieHost(requestUrl, location.href)) return;
    for (const assignment of assignments) {
      try {
        document.cookie = assignment;
      } catch {
        // Documento sandbox (sem cookies): segue sem eles.
      }
    }
  }

  /** Cookies que a resposta da regra grava (`response.setCookies`). */
  function writeResponseCookies(rule: PageEngineRule, requestUrl: string): void {
    const cookies = (rule.response.setCookies ?? []).filter((c) => c.name.trim());
    writeDocumentCookies(cookies.map(buildSetCookieValue), requestUrl);
  }

  /** Bytes do body como ArrayBuffer próprio (o Uint8Array do base64 pode ser maior que o conteúdo). */
  function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.slice().buffer as ArrayBuffer;
  }

  /** Modo falha: espera o atraso e falha como a rede falharia. */
  async function failRequestWithRule(rule: PageEngineRule, signal: AbortSignal | undefined): Promise<never> {
    await waitForDelay(rule.delayMs);
    const reason = rule.failureReason ?? 'failed';
    if (reason === 'hang') return waitUntilAborted(signal);
    // É o mesmo erro que o fetch nativo lança em qualquer falha de rede (offline, DNS, CORS…).
    throw new RequestFailedError(new TypeError('Failed to fetch'), reason === 'timeout');
  }

  /**
   * Executa a regra: no mock monta tudo; no modify altera a requisição (se pedir) e a resposta
   * real; no fail derruba a requisição. `rule` já vem com as variáveis {{…}} trocadas.
   */
  async function buildRuleResponse(
    rule: PageEngineRule,
    request: PageRequest,
    hitCount: number,
    sendRequest: (changed: ChangedRequest | undefined) => Promise<Response>,
  ): Promise<RuleResponse> {
    if (rule.mode === 'fail') return failRequestWithRule(rule, request.signal);
    rule = await applyCurrentLiveFileContent(rule, hitCount);
    await waitForDelay(rule.delayMs);
    const scriptRequest = { url: request.url, method: request.method, headers: request.headers, bodyText: request.bodyText };

    if (rule.mode === 'mock' && rule.crud) {
      // Mock com memória: o service worker responde e guarda os dados (os mesmos do motor CDP).
      const crud = await requestCrudResponse({
        ruleId: rule.id,
        request: { url: request.url, method: request.method, headers: request.headers, bodyText: request.bodyText },
      });
      writeResponseCookies(rule, request.url);
      return {
        status: crud.status,
        statusText: getStatusText(crud.status),
        headers: mergeResponseHeaders(crud.headers, rule, { bodyChanged: true, finalBody: crud.body || undefined }),
        body: textEncoder.encode(crud.body).buffer as ArrayBuffer,
        responseUrl: request.url,
        change: buildHitChange({ finalBody: crud.body }),
      };
    }

    if (rule.mode === 'mock') {
      const fileBody = rule.response.body.type === 'file' ? rule.response.body : undefined;
      let body = '';
      let script: { result?: ScriptResult; error?: string } = {};
      if (rule.response.body.type === 'script') {
        script = await runRuleScriptSafely(rule, { ruleId: rule.id, hitCount, request: scriptRequest });
        body = script.result?.body ?? '';
      } else if (rule.response.body.type === 'graphqlSchema') {
        // Mock de GraphQL: a resposta sai da query que a página mandou (body ou ?query=).
        body = buildGraphqlSchemaMockBody(rule.response.body, rule.graphqlSchemas, request);
      } else {
        body = fileBody ? describeFileBody(fileBody) : buildMockBody(rule.response.body);
      }
      const status = script.result?.status ?? rule.response.status ?? 200;
      writeResponseCookies(rule, request.url);
      return {
        status,
        statusText: getStatusText(status),
        headers: mergeScriptHeaders(mergeResponseHeaders([], rule, { bodyChanged: true, finalBody: body }), script.result?.headers),
        // Arquivo local: os bytes do arquivo (vale para binário via arrayBuffer/blob).
        body: fileBody ? copyToArrayBuffer(getFileBodyBytes(fileBody)) : textEncoder.encode(body).buffer as ArrayBuffer,
        responseUrl: request.url,
        change: { ...buildHitChange({ finalBody: body }), ...(script.error ? { scriptError: script.error } : {}) },
      };
    }

    const changed = hasRequestChanges(rule.request) ? applyRequestChanges(rule, rule.request, request) : undefined;
    if (rule.request?.cookies) writeDocumentCookies(buildDocumentCookieAssignments(rule.request.cookies), changed?.url ?? request.url);
    const response = await performRequestOrMarkFailure(() => sendRequest(changed));
    const originalHeaders = convertHeadersToEntries(response.headers);
    // Redirecionada pela regra: a página continua vendo a URL que pediu.
    const isRedirected = !!changed && changed.url !== request.url;
    const responseUrl = isRedirected ? request.url : (response.url || request.url);
    const redirectedTo = isRedirected ? changed.url : undefined;

    if (!isResponseStatusAccepted(rule, response.status)) {
      // Fora do "só alterar quando": a resposta segue como veio do servidor.
      return {
        status: response.status, statusText: response.statusText, headers: originalHeaders, body: null,
        originalResponse: response, responseUrl, isSkipped: !changed,
        change: buildHitChange({ originalStatus: response.status, redirectedTo }),
      };
    }
    const status = rule.response.status ?? response.status;
    const statusText = rule.response.status ? getStatusText(status) : response.statusText;
    writeResponseCookies(rule, request.url);

    if (rule.response.body.type === 'file') {
      const fileBody = rule.response.body;
      // O body original não é usado: libera a conexão em vez de deixar o stream pendurado.
      void response.body?.cancel().catch(() => undefined);
      return {
        status, statusText,
        headers: mergeResponseHeaders(originalHeaders, rule, { bodyChanged: true }),
        body: copyToArrayBuffer(getFileBodyBytes(fileBody)),
        responseUrl,
        change: buildHitChange({ originalStatus: response.status, redirectedTo, finalBody: describeFileBody(fileBody) }),
      };
    }

    if (!isTextBodyAction(rule.response.body)) {
      return {
        status, statusText,
        headers: mergeResponseHeaders(originalHeaders, rule, { bodyChanged: false }),
        body: null,
        originalResponse: response,
        responseUrl,
        change: buildHitChange({ originalStatus: response.status, redirectedTo }),
      };
    }

    const originalText = await response.text();
    let finalText = originalText;
    let script: { result?: ScriptResult; error?: string } = {};
    if (rule.response.body.type === 'script') {
      script = await runRuleScriptSafely(rule, {
        ruleId: rule.id, hitCount, request: scriptRequest,
        response: { status: response.status, headers: originalHeaders, bodyText: originalText },
      });
      finalText = script.result?.body ?? originalText;
    } else {
      try {
        finalText = applyBodyAction(originalText, rule.response.body);
      } catch (error) {
        console.warn(`[WebHuttBr] Regra "${rule.name}" não aplicada no body de ${response.url}:`, error);
      }
    }
    const scriptStatus = script.result?.status;
    return {
      status: scriptStatus ?? status,
      statusText: scriptStatus !== undefined ? getStatusText(scriptStatus) : statusText,
      headers: mergeScriptHeaders(mergeResponseHeaders(originalHeaders, rule, { bodyChanged: true }), script.result?.headers),
      body: textEncoder.encode(finalText).buffer as ArrayBuffer,
      responseUrl,
      change: {
        ...buildHitChange({ originalStatus: response.status, redirectedTo, originalBody: originalText, finalBody: finalText }),
        ...(script.error ? { scriptError: script.error } : {}),
      },
    };
  }

  /** A regra precisa do body da requisição depois de escolhida? (variáveis ou ação sobre o body) */
  function isRuleUsingRequestBody(rule: PageEngineRule): boolean {
    const isScriptUsed = rule.response.body.type === 'script' || !!rule.sequence?.steps.some((step) => step.body.type === 'script');
    // O mock de GraphQL lê a query do body da requisição.
    const isGraphqlMockUsed = rule.response.body.type === 'graphqlSchema' || !!rule.sequence?.steps.some((step) => step.body.type === 'graphqlSchema');
    return !!rule.templatesEnabled || isScriptUsed || isGraphqlMockUsed || !!rule.crud
      || (rule.mode === 'modify' && !!rule.request && rule.request.body.type !== 'none');
  }

  /** Regra como vale nesta chamada: o passo da sequência e as variáveis {{…}} trocadas. */
  function prepareRuleForRequest(rule: PageEngineRule, request: PageRequest, hitCount: number): PageEngineRule {
    return renderRuleTemplates(resolveRuleForHit(rule, hitCount), { ...request, hitCount });
  }

  // ───────────────────────────── fetch ─────────────────────────────

  function getFetchRequestInfo(input: RequestInfo | URL, init?: RequestInit): { url: string; method: string } {
    if (input instanceof Request) {
      return { url: input.url, method: (init?.method ?? input.method).toUpperCase() };
    }
    return { url: resolveUrl(input), method: (init?.method ?? 'GET').toUpperCase() };
  }

  /**
   * Dados da requisição para o modo escuta. Precisa ser chamado ANTES do fetch original:
   * o fetch consome o body de um Request, então o clone para leitura é feito aqui.
   */
  function buildFetchCaptureInfo(input: RequestInfo | URL, init: RequestInit | undefined, url: string, method: string): CapturedRequestInfo {
    let body: CapturedRequestInfo['body'];
    if (init?.body !== undefined && init.body !== null) {
      body = describeRequestBody(init.body);
    } else if (input instanceof Request && method !== 'GET' && method !== 'HEAD') {
      body = input.clone().text().catch(() => undefined);
    }
    const headers = convertHeadersToEntries(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    return {
      url,
      method,
      headers,
      body,
      bodyBase64: readProtobufRequestBodyBase64(headers, init?.body ?? (input instanceof Request ? input : undefined)),
      resourceType: 'fetch',
      startedAt: Date.now(),
    };
  }

  /** Texto do body de um BodyInit (formulários e streams ficam de fora). */
  async function readBodyInitText(body: BodyInit | Document | null | undefined): Promise<string | undefined> {
    if (body === null || body === undefined) return undefined;
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof Blob) return body.text();
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return textDecoder.decode(body as ArrayBuffer);
    if (body instanceof Document) return new XMLSerializer().serializeToString(body);
    return undefined;
  }

  /** Body da requisição do fetch em texto, sem consumir o original (Request é clonado). */
  async function readFetchBodyText(input: RequestInfo | URL, init: RequestInit | undefined, method: string): Promise<string | undefined> {
    try {
      if (init?.body !== undefined && init.body !== null) return await readBodyInitText(init.body);
      if (input instanceof Request && method !== 'GET' && method !== 'HEAD') return await input.clone().text();
    } catch {
      // Body ilegível (stream já lido): as condições de body não casam.
    }
    return undefined;
  }

  /** fetch com as alterações de requisição da regra (URL, headers, body). */
  async function fetchWithRequestChanges(input: RequestInfo | URL, init: RequestInit | undefined, changed: ChangedRequest | undefined): Promise<Response> {
    if (!changed) return originalFetch(input, init);
    const original = new Request(input, init);
    const hasBody = original.method !== 'GET' && original.method !== 'HEAD';
    const body = !hasBody ? undefined : (changed.bodyText ?? await original.arrayBuffer());
    return originalFetch(changed.url, {
      method: original.method,
      headers: changed.headers.map((h) => [h.name, h.value] as [string, string]),
      body,
      credentials: original.credentials,
      cache: original.cache,
      redirect: original.redirect,
      referrer: original.referrer,
      referrerPolicy: original.referrerPolicy,
      keepalive: original.keepalive,
      signal: original.signal,
      ...(original.mode !== 'navigate' ? { mode: original.mode } : {}),
      // O hash de integridade é do body original: com o body trocado, a checagem falharia.
      ...(changed.bodyText === undefined ? { integrity: original.integrity } : {}),
    });
  }

  async function fetchWithRules(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const { url, method } = getFetchRequestInfo(input, init);
    let rule: PageEngineRule | undefined;
    let request: PageRequest = { url, method, headers: [] };
    let hitCount = 0;
    let rateLimitedResult: RuleResponse | undefined;
    try {
      if (!rulesPayload) await rulesReady;
      const headers = convertHeadersToEntries(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const bodyText = isRequestBodyNeededForRules(url, method, headers) ? await readFetchBodyText(input, init, method) : undefined;
      rule = findPageRule(url, method, headers, bodyText);
      if (rule) {
        // Passou do limite de chamadas: 429 sem contar a aplicação (a sequência não anda).
        if (rule.rateLimit) rateLimitedResult = await getRateLimitedResponse(rule, url);
        hitCount = rateLimitedResult ? 0 : hitCounter.registerHit(rule);
        request = {
          url, method, bodyText, headers,
          signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
        };
        if (request.bodyText === undefined && isRuleUsingRequestBody(rule)) request.bodyText = await readFetchBodyText(input, init, method);
      }
    } catch (error) {
      // Regra malformada (ex.: importada sem `match.methods`) não pode quebrar o fetch do site.
      warnRuleFailure(undefined, url, error);
      rule = undefined;
    }
    const captureInfo = isCaptureActive() ? buildFetchCaptureInfo(input, init, url, method) : undefined;

    if (!rule) {
      if (!captureInfo) return originalFetch(input, init);
      try {
        const response = await originalFetch(input, init);
        void captureFetchExchange(captureInfo, response.clone());
        return response;
      } catch (error) {
        void captureFailedExchange(captureInfo, error);
        throw error;
      }
    }

    let result: RuleResponse;
    let response: Response;
    let preparedRule = rule;
    try {
      preparedRule = rateLimitedResult ? rule : prepareRuleForRequest(rule, request, hitCount);
      result = rateLimitedResult ?? await buildRuleResponse(preparedRule, request, hitCount, (changed) => fetchWithRequestChanges(input, init, changed));
      const body = NULL_BODY_STATUSES.has(result.status) ? null : (result.body ?? result.originalResponse?.body ?? null);
      const kbps = preparedRule.response.throttleKbps;
      // Limite de banda: o body chega aos poucos (a página recebe os headers e lê o resto devagar).
      const deliveredBody = body && !result.isSkipped && !result.isRateLimited && isThrottleActive(kbps)
        ? (body instanceof ArrayBuffer ? createThrottledStreamFromBytes(body, kbps) : createThrottledStream(body, kbps))
        : body;
      // Status fora de 200–599 ou header inválido na regra fazem o construtor lançar.
      response = new Response(deliveredBody, {
        status: result.status,
        statusText: result.statusText,
        headers: result.headers.map((h) => [h.name, h.value] as [string, string]),
      });
    } catch (error) {
      if (error instanceof RequestFailedError) {
        // O passo da sequência pode ser uma falha mesmo com a regra em outro modo.
        if (preparedRule.mode === 'fail') {
          reportRuleHit(rule, method, url, 0);
          if (captureInfo) void captureFailedExchange(captureInfo, error.originalError, rule);
        }
        throw error.originalError;
      }
      warnRuleFailure(rule, url, error);
      return originalFetch(input, init);
    }
    // Response criado na mão nasce com url vazia; frameworks usam response.url.
    Object.defineProperty(response, 'url', { value: result.responseUrl });
    if (result.originalResponse) {
      Object.defineProperty(response, 'redirected', { value: result.originalResponse.redirected });
    }
    if (result.isSkipped) {
      if (captureInfo) void captureFetchExchange(captureInfo, response.clone());
      return response;
    }
    reportRuleHit(rule, method, url, result.status, result.change, result.isRateLimited);
    if (captureInfo) void captureFetchExchange(captureInfo, response.clone(), rule);
    return response;
  }

  // Mantém nome/length para não quebrar libs que inspecionam window.fetch.
  Object.defineProperty(fetchWithRules, 'name', { value: 'fetch' });
  window.fetch = fetchWithRules as typeof window.fetch;

  // ───────────────────────────── XMLHttpRequest ─────────────────────────────

  interface XhrRequestState {
    method: string;
    url: string;
    async: boolean;
    headers: HeaderEntry[];
    intercepted: boolean;
    /** send() chamado, mas esperando as regras chegarem (o XHR nativo ainda não foi enviado). */
    isSendPending?: boolean;
    aborted: boolean;
    abortController?: AbortController;
  }

  function buildXhrCaptureInfo(state: XhrRequestState, body: Document | XMLHttpRequestBodyInit | null | undefined): CapturedRequestInfo {
    return {
      url: state.url,
      method: state.method,
      headers: [...state.headers],
      body: describeRequestBody(body),
      bodyBase64: readProtobufRequestBodyBase64(state.headers, body),
      resourceType: 'xhr',
      startedAt: Date.now(),
    };
  }

  /** Envia o XHR real; com a escuta ativa, grava a troca quando terminar. */
  function sendOriginalXhr(xhr: XMLHttpRequest, state: XhrRequestState, body: Document | XMLHttpRequestBodyInit | null | undefined): void {
    if (isCaptureActive()) {
      const info = buildXhrCaptureInfo(state, body);
      xhr.addEventListener('loadend', () => captureXhrExchange(xhr, info), { once: true });
    }
    originalXhrSend.call(xhr, body);
  }

  const xhrStates = new WeakMap<XMLHttpRequest, XhrRequestState>();
  const OVERRIDDEN_XHR_PROPERTIES = [
    'readyState', 'status', 'statusText', 'response', 'responseText', 'responseXML', 'responseURL',
    'getResponseHeader', 'getAllResponseHeaders',
  ] as const;

  function clearXhrOverrides(xhr: XMLHttpRequest): void {
    for (const key of OVERRIDDEN_XHR_PROPERTIES) delete (xhr as unknown as Record<string, unknown>)[key];
  }

  function defineXhrProperty(xhr: XMLHttpRequest, key: string, value: unknown): void {
    Object.defineProperty(xhr, key, { value, configurable: true, writable: false });
  }

  function dispatchXhrEvent(xhr: XMLHttpRequest, type: string, loaded = 0, total = loaded): void {
    const event = type === 'readystatechange'
      ? new Event(type)
      : new ProgressEvent(type, { lengthComputable: total > 0, loaded, total });
    xhr.dispatchEvent(event);
  }

  function setXhrReadyState(xhr: XMLHttpRequest, readyState: number): void {
    defineXhrProperty(xhr, 'readyState', readyState);
    dispatchXhrEvent(xhr, 'readystatechange');
  }

  function convertXhrBodyForFetch(body: Document | XMLHttpRequestBodyInit | null | undefined): BodyInit | undefined {
    if (body === null || body === undefined) return undefined;
    if (body instanceof Document) return new XMLSerializer().serializeToString(body);
    return body;
  }

  /** Converte os bytes finais no formato pedido em xhr.responseType. */
  function buildXhrResponseValue(xhr: XMLHttpRequest, bytes: ArrayBuffer, contentType: string): unknown {
    switch (xhr.responseType) {
      case 'arraybuffer':
        return bytes;
      case 'blob':
        return new Blob([bytes], { type: contentType });
      case 'json':
        try {
          return JSON.parse(textDecoder.decode(bytes));
        } catch {
          return null;
        }
      case 'document':
        return new DOMParser().parseFromString(
          textDecoder.decode(bytes),
          contentType.includes('xml') ? 'application/xml' : 'text/html',
        );
      default:
        return textDecoder.decode(bytes);
    }
  }

  function finishXhrWithError(xhr: XMLHttpRequest, eventType: 'error' | 'timeout'): void {
    defineXhrProperty(xhr, 'status', 0);
    defineXhrProperty(xhr, 'statusText', '');
    setXhrReadyState(xhr, 4);
    dispatchXhrEvent(xhr, eventType);
    dispatchXhrEvent(xhr, 'loadend');
  }

  /**
   * Limite de banda no XHR: dispara `progress` (readyState 3) a cada pedaço, no ritmo do limite,
   * com o texto parcial em responseText. O último pedaço sai junto com o `load`. false = abortado.
   */
  async function deliverXhrBodyGradually(xhr: XMLHttpRequest, state: XhrRequestState, bytes: ArrayBuffer, kbps: number): Promise<boolean> {
    const plan = buildThrottleChunkPlan(bytes.byteLength, kbps);
    const isTextResponse = xhr.responseType === '' || xhr.responseType === 'text';
    const startedAt = Date.now();
    for (const [index, chunk] of plan.entries()) {
      await waitForDelay(startedAt + chunk.atMs - Date.now());
      if (state.aborted) return false;
      if (index === plan.length - 1) break;
      const loaded = chunk.offset + chunk.length;
      if (isTextResponse) {
        const partialText = textDecoder.decode(new Uint8Array(bytes, 0, loaded));
        defineXhrProperty(xhr, 'response', partialText);
        defineXhrProperty(xhr, 'responseText', partialText);
      }
      setXhrReadyState(xhr, 3);
      dispatchXhrEvent(xhr, 'progress', loaded, bytes.byteLength);
    }
    return true;
  }

  /** Body do XHR em texto, quando é texto (Blob e FormData ficam de fora: o send é síncrono). */
  function getXhrBodyText(body: Document | XMLHttpRequestBodyInit | null | undefined): string | undefined {
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return textDecoder.decode(body as ArrayBuffer);
    if (body instanceof Document) return new XMLSerializer().serializeToString(body);
    return undefined;
  }

  async function fulfillXhrWithRule(
    xhr: XMLHttpRequest,
    state: XhrRequestState,
    rule: PageEngineRule,
    body: Document | XMLHttpRequestBodyInit | null | undefined,
    /** Ausente = regra com limite de chamadas: conta depois de saber se passou do limite. */
    hitCount: number | undefined,
  ): Promise<void> {
    state.intercepted = true;
    state.abortController = new AbortController();
    const captureInfo = isCaptureActive() ? buildXhrCaptureInfo(state, body) : undefined;
    const timeoutId = xhr.timeout > 0 ? setTimeout(() => state.abortController?.abort('timeout'), xhr.timeout) : undefined;
    const request: PageRequest = {
      url: state.url, method: state.method, headers: [...state.headers],
      bodyText: getXhrBodyText(body), signal: state.abortController.signal,
    };

    // Passou do limite de chamadas: 429 sem contar a aplicação (a sequência não anda).
    const rateLimitedResult = rule.rateLimit ? await getRateLimitedResponse(rule, state.url) : undefined;
    if (state.aborted) {
      clearTimeout(timeoutId);
      return;
    }
    const ruleHitCount = hitCount ?? (rateLimitedResult ? 0 : hitCounter.registerHit(rule));

    let result: RuleResponse;
    let preparedRule = rule;
    try {
      preparedRule = rateLimitedResult ? rule : prepareRuleForRequest(rule, request, ruleHitCount);
      result = rateLimitedResult ?? await buildRuleResponse(preparedRule, request, ruleHitCount, (changed) => {
        const hasBody = state.method !== 'GET' && state.method !== 'HEAD';
        return originalFetch(changed?.url ?? state.url, {
          method: state.method,
          headers: (changed?.headers ?? state.headers).map((h) => [h.name, h.value] as [string, string]),
          body: !hasBody ? undefined : (changed?.bodyText ?? convertXhrBodyForFetch(body)),
          credentials: xhr.withCredentials ? 'include' : 'same-origin',
          signal: state.abortController!.signal,
        });
      });
      if (result.body === null && result.originalResponse) {
        result.body = await result.originalResponse.arrayBuffer();
      }
    } catch (error) {
      clearTimeout(timeoutId);
      if (state.aborted) return;
      if (!(error instanceof RequestFailedError)) {
        // Erro ao aplicar a regra (não da rede): manda o XHR original.
        warnRuleFailure(rule, state.url, error);
        state.intercepted = false;
        state.abortController = undefined;
        sendOriginalXhr(xhr, state, body);
        return;
      }
      const isTimeout = error.isTimeout || state.abortController.signal.reason === 'timeout';
      if (preparedRule.mode === 'fail') {
        reportRuleHit(rule, state.method, state.url, 0);
        if (captureInfo) void captureFailedExchange(captureInfo, error.originalError, rule);
        // "timeout" simulado sem xhr.timeout: o XHR só conhece timeout quando ele foi configurado.
        finishXhrWithError(xhr, isTimeout && xhr.timeout > 0 ? 'timeout' : 'error');
        return;
      }
      finishXhrWithError(xhr, isTimeout ? 'timeout' : 'error');
      return;
    }
    clearTimeout(timeoutId);
    if (state.aborted) return;

    const bytes = NULL_BODY_STATUSES.has(result.status) ? new ArrayBuffer(0) : (result.body ?? new ArrayBuffer(0));
    const headerMap = new Map(result.headers.map((h) => [h.name.toLowerCase(), h.value]));
    const contentType = headerMap.get('content-type') ?? '';
    const responseValue = buildXhrResponseValue(xhr, bytes, contentType);
    const responseUrl = result.responseUrl;

    defineXhrProperty(xhr, 'status', result.status);
    defineXhrProperty(xhr, 'statusText', result.statusText);
    defineXhrProperty(xhr, 'responseURL', responseUrl);
    defineXhrProperty(xhr, 'getResponseHeader', (name: string) => headerMap.get(String(name).toLowerCase()) ?? null);
    defineXhrProperty(xhr, 'getAllResponseHeaders', () =>
      result.headers.map((h) => `${h.name.toLowerCase()}: ${h.value}`).join('\r\n') + (result.headers.length ? '\r\n' : ''),
    );
    setXhrReadyState(xhr, 2);
    const kbps = preparedRule.response.throttleKbps;
    if (!result.isSkipped && !result.isRateLimited && isThrottleActive(kbps) && bytes.byteLength > 0) {
      if (!(await deliverXhrBodyGradually(xhr, state, bytes, kbps))) return;
    }

    defineXhrProperty(xhr, 'response', responseValue);
    defineXhrProperty(xhr, 'responseText', typeof responseValue === 'string' ? responseValue : textDecoder.decode(bytes));
    defineXhrProperty(xhr, 'responseXML', responseValue instanceof Document ? responseValue : null);
    setXhrReadyState(xhr, 3);
    dispatchXhrEvent(xhr, 'progress', bytes.byteLength);

    setXhrReadyState(xhr, 4);
    dispatchXhrEvent(xhr, 'load', bytes.byteLength);
    dispatchXhrEvent(xhr, 'loadend', bytes.byteLength);
    if (result.isSkipped) {
      if (captureInfo) captureXhrExchange(xhr, captureInfo);
      return;
    }
    reportRuleHit(rule, state.method, state.url, result.status, result.change, result.isRateLimited);
    if (captureInfo) captureXhrExchange(xhr, captureInfo, rule);
  }

  OriginalXHR.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    const [method, url, async] = args as [string, string | URL, boolean | undefined];
    clearXhrOverrides(this);
    xhrStates.set(this, {
      method: String(method).toUpperCase(),
      url: resolveUrl(url),
      async: async !== false,
      headers: [],
      intercepted: false,
      aborted: false,
    });
    return (originalXhrOpen as (...a: unknown[]) => void).apply(this, args);
  } as typeof OriginalXHR.prototype.open;

  OriginalXHR.prototype.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    xhrStates.get(this)?.headers.push({ name, value });
    return originalXhrSetRequestHeader.call(this, name, value);
  };

  OriginalXHR.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const state = xhrStates.get(this);
    // XHR síncrono não dá para simular sem travar a página: segue sem interceptação.
    if (!state || !state.async) return originalXhrSend.call(this, body);

    /** Decide a regra (já com as regras carregadas) e envia. */
    const sendWithRules = () => {
      const bodyText = isRequestBodyNeededForRules(state.url, state.method, state.headers) ? getXhrBodyText(body) : undefined;
      const rule = findPageRuleSafely(state.url, state.method, state.headers, bodyText);
      if (rule) void fulfillXhrWithRule(this, state, rule, body, rule.rateLimit ? undefined : hitCounter.registerHit(rule));
      else sendOriginalXhr(this, state, body);
    };

    if (rulesPayload) {
      sendWithRules();
      return;
    }

    // Regras ainda não chegaram: decide depois que chegarem (ou após o timeout).
    state.isSendPending = true;
    void rulesReady.then(() => {
      state.isSendPending = false;
      if (state.aborted) return;
      sendWithRules();
    });
  };

  OriginalXHR.prototype.abort = function (this: XMLHttpRequest) {
    const state = xhrStates.get(this);
    if (state && !state.aborted && (state.intercepted || state.isSendPending || !rulesPayload)) {
      state.aborted = true;
      state.abortController?.abort('abort');
      // Interceptado ou com envio pendente: o XHR nativo não sabe que foi enviado, então
      // os eventos de abort (que axios e afins esperam) são disparados aqui.
      if (state.intercepted || state.isSendPending) {
        state.isSendPending = false;
        defineXhrProperty(this, 'status', 0);
        setXhrReadyState(this, 4);
        dispatchXhrEvent(this, 'abort');
        dispatchXhrEvent(this, 'loadend');
        defineXhrProperty(this, 'readyState', 0);
        return;
      }
    }
    return originalXhrAbort.call(this);
  };

  // ───────────────────────────── WebSocket e EventSource ─────────────────────────────

  installStreamInterception({
    isRulesLoaded: () => rulesPayload !== undefined,
    rulesReady,
    findStreamRuleAndRegisterHit: (url, protocol) => {
      if (!rulesPayload?.enabled) return undefined;
      const streamRules = rulesPayload.rules.filter((rule) => isStreamRuleForProtocol(rule, protocol));
      if (streamRules.length === 0) return undefined;
      const rule = findMatchingRule(streamRules, {
        url, method: 'GET', tabId: rulesPayload.tabId, pageUrl: rulesPayload.pageUrl, engine: 'page', headers: [],
        isWithinHitLimit: (candidate) => hitCounter.isWithinHitLimit(candidate),
      });
      if (rule) hitCounter.registerHit(rule);
      return rule;
    },
    reportStreamRuleHit: (rule, url, status) => reportRuleHit(rule, 'GET', url, status),
    warnStreamRuleFailure: warnRuleFailure,
    isStreamCaptureActive: () => rulesPayload?.captureStreams === true,
    createStreamRecorder: createStreamConnectionRecorder,
  });
}
