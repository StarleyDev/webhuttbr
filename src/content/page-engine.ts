/**
 * Motor "page": roda no mundo MAIN (junto do JS da página) e troca window.fetch e
 * XMLHttpRequest por versões que aplicam as regras. Não tem acesso a chrome.*:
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
import { findMatchingRule } from '../shared/match';
import type { HeaderEntry, HitLogEntry, PageRulesPayload, PageEngineRule } from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent, parseBridgeEventDetail } from './bridge-events';
import {
  type CapturedRequestInfo,
  captureFailedExchange,
  captureFetchExchange,
  captureXhrExchange,
  convertHeadersToEntries,
  describeRequestBody,
} from './page-capture';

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

/** Instala o motor página: troca fetch e XMLHttpRequest. */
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
  let markRulesReady: () => void = () => undefined;
  const rulesReady = new Promise<void>((resolve) => {
    markRulesReady = resolve;
    setTimeout(resolve, RULES_WAIT_TIMEOUT_MS);
  });

  document.addEventListener(BRIDGE_EVENTS.rulesUpdated, (event) => {
    const payload = parseBridgeEventDetail<PageRulesPayload>(event);
    if (!payload) return;
    rulesPayload = payload;
    markRulesReady();
  });
  dispatchBridgeEvent(BRIDGE_EVENTS.rulesRequested);

  function findPageRule(url: string, method: string): PageEngineRule | undefined {
    if (!rulesPayload?.enabled || rulesPayload.rules.length === 0) return undefined;
    return findMatchingRule(rulesPayload.rules, { url, method, tabId: rulesPayload.tabId, engine: 'page' });
  }

  /** Como findPageRule, mas uma regra malformada vira "sem regra" em vez de quebrar a página. */
  function findPageRuleSafely(url: string, method: string): PageEngineRule | undefined {
    try {
      return findPageRule(url, method);
    } catch (error) {
      warnRuleFailure(undefined, url, error);
      return undefined;
    }
  }

  async function getPageRuleWhenReady(url: string, method: string): Promise<PageEngineRule | undefined> {
    if (!rulesPayload) await rulesReady;
    return findPageRule(url, method);
  }

  function reportRuleHit(rule: PageEngineRule, method: string, url: string, status: number): void {
    const hit: Omit<HitLogEntry, 'tabId' | 'at'> = {
      ruleId: rule.id, ruleName: rule.name, engine: 'page', method, url, status,
    };
    dispatchBridgeEvent(BRIDGE_EVENTS.ruleHit, hit);
  }

  function waitForDelay(ms: number): Promise<void> {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  /** Modo escuta ativo nesta aba (só vale depois que as regras chegaram). */
  function isCaptureActive(): boolean {
    return rulesPayload?.capture === true;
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
  }

  /**
   * Falha da requisição de verdade (rede, CORS, abort). Diferencia de um erro ao aplicar a
   * regra: o de rede segue para a página; o da regra cai para a requisição original.
   */
  class RequestFailedError extends Error {
    constructor(readonly originalError: unknown) {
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

  /** Executa a regra: no mock monta tudo; no modify altera a resposta real. */
  async function buildRuleResponse(
    rule: PageEngineRule,
    performRequest: () => Promise<Response>,
  ): Promise<RuleResponse> {
    await waitForDelay(rule.delayMs);

    if (rule.mode === 'mock') {
      const body = buildMockBody(rule.response.body);
      const status = rule.response.status ?? 200;
      return {
        status,
        statusText: getStatusText(status),
        headers: mergeResponseHeaders([], rule, { bodyChanged: true, finalBody: body }),
        body: textEncoder.encode(body).buffer as ArrayBuffer,
      };
    }

    const response = await performRequestOrMarkFailure(performRequest);
    const status = rule.response.status ?? response.status;
    const statusText = rule.response.status ? getStatusText(status) : response.statusText;
    const originalHeaders = convertHeadersToEntries(response.headers);

    if (!isTextBodyAction(rule.response.body)) {
      return {
        status, statusText,
        headers: mergeResponseHeaders(originalHeaders, rule, { bodyChanged: false }),
        body: null,
        originalResponse: response,
      };
    }

    const originalText = await response.text();
    let finalText = originalText;
    try {
      finalText = applyBodyAction(originalText, rule.response.body);
    } catch (error) {
      console.warn(`[WebHuttBr] Regra "${rule.name}" não aplicada no body de ${response.url}:`, error);
    }
    return {
      status, statusText,
      headers: mergeResponseHeaders(originalHeaders, rule, { bodyChanged: true }),
      body: textEncoder.encode(finalText).buffer as ArrayBuffer,
    };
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
    return {
      url,
      method,
      headers: convertHeadersToEntries(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      body,
      resourceType: 'fetch',
      startedAt: Date.now(),
    };
  }

  async function fetchWithRules(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const { url, method } = getFetchRequestInfo(input, init);
    let rule: PageEngineRule | undefined;
    try {
      rule = await getPageRuleWhenReady(url, method);
    } catch (error) {
      // Regra malformada (ex.: importada sem `match.methods`) não pode quebrar o fetch do site.
      warnRuleFailure(undefined, url, error);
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
    try {
      result = await buildRuleResponse(rule, () => originalFetch(input, init));
      const body = NULL_BODY_STATUSES.has(result.status) ? null : (result.body ?? result.originalResponse?.body ?? null);
      // Status fora de 200–599 ou header inválido na regra fazem o construtor lançar.
      response = new Response(body, {
        status: result.status,
        statusText: result.statusText,
        headers: result.headers.map((h) => [h.name, h.value] as [string, string]),
      });
    } catch (error) {
      if (error instanceof RequestFailedError) throw error.originalError;
      warnRuleFailure(rule, url, error);
      return originalFetch(input, init);
    }
    // Response criado na mão nasce com url vazia; frameworks usam response.url.
    Object.defineProperty(response, 'url', { value: result.originalResponse?.url || url });
    if (result.originalResponse) {
      Object.defineProperty(response, 'redirected', { value: result.originalResponse.redirected });
    }
    reportRuleHit(rule, method, url, result.status);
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

  function dispatchXhrEvent(xhr: XMLHttpRequest, type: string, loaded = 0): void {
    const event = type === 'readystatechange'
      ? new Event(type)
      : new ProgressEvent(type, { lengthComputable: loaded > 0, loaded, total: loaded });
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

  /** Faz a requisição do XHR via fetch, aplica a regra e simula o ciclo de eventos do XHR. */
  async function fulfillXhrWithRule(
    xhr: XMLHttpRequest,
    state: XhrRequestState,
    rule: PageEngineRule,
    body: Document | XMLHttpRequestBodyInit | null | undefined,
  ): Promise<void> {
    state.intercepted = true;
    state.abortController = new AbortController();
    const captureInfo = isCaptureActive() ? buildXhrCaptureInfo(state, body) : undefined;
    const timeoutId = xhr.timeout > 0 ? setTimeout(() => state.abortController?.abort('timeout'), xhr.timeout) : undefined;

    let result: RuleResponse;
    try {
      result = await buildRuleResponse(rule, () =>
        originalFetch(state.url, {
          method: state.method,
          headers: state.headers.map((h) => [h.name, h.value] as [string, string]),
          body: state.method === 'GET' || state.method === 'HEAD' ? undefined : convertXhrBodyForFetch(body),
          credentials: xhr.withCredentials ? 'include' : 'same-origin',
          signal: state.abortController!.signal,
        }),
      );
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
      finishXhrWithError(xhr, state.abortController.signal.reason === 'timeout' ? 'timeout' : 'error');
      return;
    }
    clearTimeout(timeoutId);
    if (state.aborted) return;

    const bytes = NULL_BODY_STATUSES.has(result.status) ? new ArrayBuffer(0) : (result.body ?? new ArrayBuffer(0));
    const headerMap = new Map(result.headers.map((h) => [h.name.toLowerCase(), h.value]));
    const contentType = headerMap.get('content-type') ?? '';
    const responseValue = buildXhrResponseValue(xhr, bytes, contentType);
    const responseUrl = result.originalResponse?.url || state.url;

    defineXhrProperty(xhr, 'status', result.status);
    defineXhrProperty(xhr, 'statusText', result.statusText);
    defineXhrProperty(xhr, 'responseURL', responseUrl);
    defineXhrProperty(xhr, 'getResponseHeader', (name: string) => headerMap.get(String(name).toLowerCase()) ?? null);
    defineXhrProperty(xhr, 'getAllResponseHeaders', () =>
      result.headers.map((h) => `${h.name.toLowerCase()}: ${h.value}`).join('\r\n') + (result.headers.length ? '\r\n' : ''),
    );
    setXhrReadyState(xhr, 2);

    defineXhrProperty(xhr, 'response', responseValue);
    defineXhrProperty(xhr, 'responseText', typeof responseValue === 'string' ? responseValue : textDecoder.decode(bytes));
    defineXhrProperty(xhr, 'responseXML', responseValue instanceof Document ? responseValue : null);
    setXhrReadyState(xhr, 3);
    dispatchXhrEvent(xhr, 'progress', bytes.byteLength);

    setXhrReadyState(xhr, 4);
    dispatchXhrEvent(xhr, 'load', bytes.byteLength);
    dispatchXhrEvent(xhr, 'loadend', bytes.byteLength);
    reportRuleHit(rule, state.method, state.url, result.status);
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

    if (rulesPayload) {
      const rule = findPageRuleSafely(state.url, state.method);
      if (rule) void fulfillXhrWithRule(this, state, rule, body);
      else sendOriginalXhr(this, state, body);
      return;
    }

    // Regras ainda não chegaram: decide depois que chegarem (ou após o timeout).
    state.isSendPending = true;
    void rulesReady.then(() => {
      state.isSendPending = false;
      if (state.aborted) return;
      const rule = findPageRuleSafely(state.url, state.method);
      if (rule) void fulfillXhrWithRule(this, state, rule, body);
      else sendOriginalXhr(this, state, body);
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
}
