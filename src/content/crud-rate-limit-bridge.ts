/**
 * Ponte do mock com memória (CRUD) e do limite de chamadas (429) entre o MAIN e o service worker.
 * - MAIN (`createCrudAndRateLimitRequesters`): pede e espera a resposta por evento.
 * - ISOLATED (`installCrudAndRateLimitBridge`): repassa ao service worker e devolve o resultado.
 * O ISOLATED só monta mensagens destes dois tipos: a página não consegue mandar outra coisa ao worker.
 */
import type { CrudHttpResponse, CrudRunRequest, RateLimitDecision, RuntimeMessage } from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent, parseBridgeEventDetail } from './bridge-events';

/** Ida e volta pelo content script e service worker (que pode estar acordando). */
const BRIDGE_TIMEOUT_MS = 5000;

function createBridgeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Pedido por evento com resposta por outro evento, casada pelo id. Rejeita no tempo esgotado. */
export function createBridgeRequester<TPayload, TResponse>(requestEvent: string, completedEvent: string): (payload: TPayload) => Promise<TResponse> {
  const pending = new Map<string, (response: TResponse | undefined) => void>();
  document.addEventListener(completedEvent, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; response?: TResponse }>(event);
    if (!detail || typeof detail.id !== 'string') return;
    pending.get(detail.id)?.(detail.response);
    pending.delete(detail.id);
  });
  return (payload) => new Promise((resolve, reject) => {
    const id = createBridgeId();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout (${BRIDGE_TIMEOUT_MS} ms)`));
    }, BRIDGE_TIMEOUT_MS);
    pending.set(id, (response) => {
      clearTimeout(timer);
      if (response === undefined) reject(new Error('no response'));
      else resolve(response);
    });
    dispatchBridgeEvent(requestEvent, { id, payload });
  });
}

export interface CrudAndRateLimitRequesters {
  /** Resposta do mock com memória; rejeita se o worker não respondeu ou recusou (a regra cai para a original). */
  requestCrudResponse: (run: CrudRunRequest) => Promise<CrudHttpResponse>;
  /** Decisão do limite; rejeita se o worker não respondeu (quem chama segue sem limitar). */
  requestRateLimitDecision: (ruleId: string) => Promise<RateLimitDecision>;
}

/** Lado MAIN: chamado uma vez, ao instalar o motor página. */
export function createCrudAndRateLimitRequesters(): CrudAndRateLimitRequesters {
  const requestCrud = createBridgeRequester<CrudRunRequest, CrudHttpResponse | { error: string }>(BRIDGE_EVENTS.crudRequested, BRIDGE_EVENTS.crudCompleted);
  const requestRateLimit = createBridgeRequester<string, RateLimitDecision>(BRIDGE_EVENTS.rateLimitRequested, BRIDGE_EVENTS.rateLimitCompleted);
  return {
    requestCrudResponse: async (run) => {
      const response = await requestCrud(run);
      if ('error' in response || typeof response.status !== 'number') throw new Error('error' in response ? response.error : 'invalid response');
      return response;
    },
    requestRateLimitDecision: (ruleId) => requestRateLimit(ruleId),
  };
}

/** Repassa ao service worker e devolve ao MAIN (undefined = sem resposta). */
export function relayToServiceWorker(message: RuntimeMessage, completedEvent: string, id: string): void {
  void (chrome.runtime.sendMessage(message) as Promise<unknown>)
    .catch(() => undefined)
    .then((response) => dispatchBridgeEvent(completedEvent, { id, response: response ?? undefined }));
}

/** Lado ISOLATED: chamado uma vez, ao instalar a ponte do content script. */
export function installCrudAndRateLimitBridge(): void {
  document.addEventListener(BRIDGE_EVENTS.crudRequested, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; payload: CrudRunRequest }>(event);
    const run = detail?.payload;
    if (!detail || typeof detail.id !== 'string' || !run || typeof run.ruleId !== 'string' || !run.request
      || typeof run.request.url !== 'string' || typeof run.request.method !== 'string') return;
    const message: RuntimeMessage = {
      type: 'runCrudRequest',
      run: {
        ruleId: run.ruleId,
        request: {
          url: run.request.url, method: run.request.method,
          ...(Array.isArray(run.request.headers) ? { headers: run.request.headers } : {}),
          ...(typeof run.request.bodyText === 'string' ? { bodyText: run.request.bodyText } : {}),
        },
      },
    };
    relayToServiceWorker(message, BRIDGE_EVENTS.crudCompleted, detail.id);
  });

  document.addEventListener(BRIDGE_EVENTS.rateLimitRequested, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; payload: string }>(event);
    if (!detail || typeof detail.id !== 'string' || typeof detail.payload !== 'string') return;
    relayToServiceWorker({ type: 'checkRuleRateLimit', ruleId: detail.payload }, BRIDGE_EVENTS.rateLimitCompleted, detail.id);
  });
}
