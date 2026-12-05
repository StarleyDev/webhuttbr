/**
 * Execução de um roteiro de teste: roda os passos na ordem, mede cada um, guarda ✓/✕ com o detalhe
 * e, no fim (passou, falhou ou cancelado), pede para restaurar o estado anterior. Não toca em
 * chrome.* diretamente: tudo passa por `RoutineRunnerDeps` (o painel monta as dependências reais;
 * os testes, falsas).
 *
 * - Falha num passo de AÇÃO (grupo, ambiente, viagem no tempo, persona, abrir/recarregar) para o
 *   roteiro: os passos seguintes dependem dele e ficam como "pulado".
 * - Falha num passo de CONFERÊNCIA (requisição, asserções, passo manual) não para: o relatório mostra
 *   todas as falhas de uma vez.
 * - "Esperar/conferir requisição" olham as requisições da aba do roteiro desde a última vez que ela
 *   foi aberta ou recarregada (ou desde o início, se não houve).
 */
import { isUrlMatching } from './match';
import { maskSensitiveUrl } from './sensitive-data';
import {
  type RoutineRequestMatch, type RoutineRun, type RoutineStep, type RoutineStepResult, type RoutineStepStatus, type TestRoutine,
  describeRequestMatch, describeRoutineStep, getRoutineStepProblem,
} from './test-routines';
import { t, type TranslationKey } from './i18n';

/** Requisição vista durante a execução (vem da Escuta). */
export interface RoutineRequest {
  id: string;
  tabId: number;
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  error?: string;
}

/** Resultado de "conferir asserções" sobre as requisições do roteiro. */
export interface RoutineAssertionOutcome {
  /** Asserções escolhidas que existem e estão ligadas. */
  assertionCount: number;
  /** Requisições em que alguma delas casou. */
  matchedRequestCount: number;
  /** Uma frase por check que falhou ("Lista de pedidos: status esperado 2xx, veio 500"). */
  failures: string[];
}

/** Referência a um item pelo id e, se o id não existir aqui (roteiro importado), pelo nome. */
export interface RoutineItemRef {
  id?: string;
  name?: string;
}

/** Erro com mensagem para o usuário (vira o detalhe do passo). */
export class RoutineStepError extends Error {}

export interface RoutineRunnerDeps {
  now(): number;
  /** Espera `ms`; rejeita quando o sinal aborta. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Liga/desliga o grupo; devolve o nome real. Lança RoutineStepError se não existir. */
  setGroupEnabled(group: RoutineItemRef, enabled: boolean): Promise<string>;
  /** Troca o ambiente ativo (undefined = nenhum); devolve o nome. */
  setActiveEnvironment(environment: RoutineItemRef | undefined): Promise<string | undefined>;
  /** Aplica o preset da viagem no tempo na aba (undefined = desliga); devolve o nome. */
  setTimeTravel(tabId: number, preset: RoutineItemRef | undefined): Promise<string | undefined>;
  /** Entra na persona na aba (limpa o estado do site, aplica e recarrega); devolve o nome. */
  applyPersona(tabId: number, persona: RoutineItemRef): Promise<string>;
  /** Abre a URL na aba do roteiro (cria a aba na primeira vez) e espera carregar. Devolve o id da aba. */
  openUrlInTab(url: string, tabId: number | undefined, signal: AbortSignal): Promise<number>;
  reloadTab(tabId: number, signal: AbortSignal): Promise<void>;
  /** Começa a receber as requisições gravadas; devolve a função que para. */
  watchRequests(listener: (request: RoutineRequest) => void): () => void;
  evaluateAssertions(assertionIds: string[], requests: RoutineRequest[]): Promise<RoutineAssertionOutcome>;
  /** Passo manual: true = passou, false = falhou. Rejeita quando o sinal aborta. */
  askManualStep(instruction: string, tabId: number | undefined, signal: AbortSignal): Promise<boolean>;
  /** Volta o que o roteiro mudou (grupos, ambiente, viagem no tempo, escuta). Devolve se restaurou. */
  restoreState(): Promise<boolean>;
}

export type RoutineProgressEvent =
  | { type: 'stepStarted'; index: number; step: RoutineStep }
  | { type: 'stepFinished'; index: number; result: RoutineStepResult };

export interface RunRoutineOptions {
  signal?: AbortSignal;
  onProgress?: (event: RoutineProgressEvent) => void;
}

const ACTION_STEP_TYPES = new Set<RoutineStep['type']>(['setGroup', 'setEnvironment', 'timeTravel', 'persona', 'openUrl', 'reloadTab']);

export function isRoutineRequestMatching(request: RoutineRequest, match: RoutineRequestMatch): boolean {
  if (match.method && request.method.toUpperCase() !== match.method.toUpperCase()) return false;
  return isUrlMatching(request.url, match.url.trim(), match.matchType);
}

/** Vai para o histórico e para o Markdown (colado em chamados): URL sempre com a máscara LGPD. */
export function describeRoutineRequest(request: RoutineRequest): string {
  const outcome = request.error ? request.error : request.status !== undefined ? String(request.status) : '?';
  const duration = request.durationMs !== undefined ? ` (${Math.round(request.durationMs)} ms)` : '';
  return `${request.method} ${maskSensitiveUrl(request.url)} → ${outcome}${duration}`;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error as Error)?.name === 'AbortError';
}

/** Roda o roteiro inteiro e devolve a execução (para o histórico). Nunca lança. */
export async function runTestRoutine(routine: TestRoutine, deps: RoutineRunnerDeps, options: RunRoutineOptions = {}): Promise<RoutineRun> {
  const signal = options.signal ?? new AbortController().signal;
  const startedAt = deps.now();
  const results: RoutineStepResult[] = [];
  const requests: RoutineRequest[] = [];
  let tabId: number | undefined;
  /** Posição em `requests` a partir da qual as requisições contam (última abertura/recarga). */
  let pageWindowStart = 0;
  let requestWaiter: (() => void) | undefined;
  const stopWatching = deps.watchRequests((request) => {
    requests.push(request);
    requestWaiter?.();
  });
  const getTabRequests = (from: number) => requests.slice(from).filter((request) => request.tabId === tabId);
  const requireTab = (): number => {
    if (tabId === undefined) throw new RoutineStepError(t('routines.needsTab'));
    return tabId;
  };

  /** Espera uma requisição que case, até o tempo limite. */
  const waitForMatchingRequest = (match: RoutineRequestMatch, timeoutMs: number): Promise<RoutineRequest | undefined> => {
    const findMatch = () => getTabRequests(pageWindowStart).find((request) => isRoutineRequestMatching(request, match));
    const found = findMatch();
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const finish = (value: RoutineRequest | undefined, error?: unknown) => {
        requestWaiter = undefined;
        signal.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => finish(undefined, new DOMException('cancelled', 'AbortError'));
      const timer = setTimeout(() => finish(findMatch()), timeoutMs);
      requestWaiter = () => {
        const match = findMatch();
        if (match) finish(match);
      };
      signal.addEventListener('abort', onAbort);
    });
  };

  /** Executa um passo; devolve o detalhe (sucesso) ou lança RoutineStepError (falha). */
  const runStep = async (step: RoutineStep): Promise<{ status: RoutineStepStatus; detail?: string }> => {
    const problem = getRoutineStepProblem(step);
    if (problem) throw new RoutineStepError(t(problem as TranslationKey));
    switch (step.type) {
      case 'setGroup': {
        const name = await deps.setGroupEnabled({ id: step.groupId, name: step.groupName }, step.enabled);
        return { status: 'passed', detail: t(step.enabled ? 'routines.detailGroupOn' : 'routines.detailGroupOff', { name }) };
      }
      case 'setEnvironment': {
        const ref = step.environmentId || step.environmentName ? { id: step.environmentId, name: step.environmentName } : undefined;
        const name = await deps.setActiveEnvironment(ref);
        return { status: 'passed', detail: name ? t('routines.detailEnvironment', { name }) : t('routines.describeEnvironmentNone') };
      }
      case 'timeTravel': {
        const ref = step.presetId || step.presetName ? { id: step.presetId, name: step.presetName } : undefined;
        const name = await deps.setTimeTravel(requireTab(), ref);
        return { status: 'passed', detail: name ? t('routines.detailTimeTravel', { name }) : t('routines.describeTimeTravelOff') };
      }
      case 'persona': {
        const name = await deps.applyPersona(requireTab(), { id: step.personaId, name: step.personaName });
        pageWindowStart = requests.length;
        return { status: 'passed', detail: t('routines.detailPersona', { name }) };
      }
      case 'openUrl': {
        pageWindowStart = requests.length;
        tabId = await deps.openUrlInTab(step.url.trim(), tabId, signal);
        return { status: 'passed', detail: t('routines.detailTab', { tabId }) };
      }
      case 'reloadTab': {
        const currentTab = requireTab();
        pageWindowStart = requests.length;
        await deps.reloadTab(currentTab, signal);
        return { status: 'passed' };
      }
      case 'wait':
        await deps.sleep(step.ms, signal);
        return { status: 'passed' };
      case 'waitForRequest': {
        requireTab();
        const request = await waitForMatchingRequest(step.match, step.timeoutMs);
        if (!request) throw new RoutineStepError(t('routines.detailRequestTimeout', { request: describeRequestMatch(step.match) }));
        return { status: 'passed', detail: describeRoutineRequest(request) };
      }
      case 'expectRequest': {
        requireTab();
        const matching = getTabRequests(pageWindowStart).filter((request) => isRoutineRequestMatching(request, step.match));
        if (step.shouldHappen && !matching.length) {
          throw new RoutineStepError(t('routines.detailRequestMissing', { request: describeRequestMatch(step.match) }));
        }
        if (!step.shouldHappen && matching.length) {
          throw new RoutineStepError(t('routines.detailRequestUnexpected', { count: matching.length, request: describeRoutineRequest(matching[0]) }));
        }
        return {
          status: 'passed',
          detail: step.shouldHappen ? describeRoutineRequest(matching[0]) : t('routines.detailRequestNone'),
        };
      }
      case 'checkAssertions': {
        requireTab();
        const outcome = await deps.evaluateAssertions(step.assertionIds, getTabRequests(0));
        if (!outcome.assertionCount) throw new RoutineStepError(t('routines.detailNoAssertions'));
        if (!outcome.matchedRequestCount) throw new RoutineStepError(t('routines.detailAssertionsNoRequest'));
        if (outcome.failures.length) throw new RoutineStepError(outcome.failures.join('; '));
        return { status: 'passed', detail: t('routines.detailAssertionsPassed', { assertions: outcome.assertionCount, requests: outcome.matchedRequestCount }) };
      }
      case 'manual': {
        const isPassed = await deps.askManualStep(step.instruction, tabId, signal);
        if (!isPassed) throw new RoutineStepError(t('routines.detailManualFailed'));
        return { status: 'passed', detail: t('routines.detailManualPassed') };
      }
    }
  };

  let status: RoutineRun['status'] = 'passed';
  let isStopped = false;
  try {
    for (const [index, step] of routine.steps.entries()) {
      const label = describeRoutineStep(step);
      if (isStopped || signal.aborted) {
        const skipped: RoutineStepResult = {
          stepId: step.id, type: step.type, label, status: signal.aborted ? 'cancelled' : 'skipped', durationMs: 0,
        };
        results.push(skipped);
        options.onProgress?.({ type: 'stepFinished', index, result: skipped });
        continue;
      }
      options.onProgress?.({ type: 'stepStarted', index, step });
      const stepStartedAt = deps.now();
      let result: RoutineStepResult;
      try {
        const outcome = await runStep(step);
        result = { stepId: step.id, type: step.type, label, status: outcome.status, detail: outcome.detail, durationMs: deps.now() - stepStartedAt };
      } catch (error) {
        const isCancelled = isAbortError(error, signal);
        result = {
          stepId: step.id, type: step.type, label, status: isCancelled ? 'cancelled' : 'failed',
          detail: isCancelled ? t('routines.detailCancelled') : (error instanceof Error ? error.message : String(error)),
          durationMs: deps.now() - stepStartedAt,
        };
        if (!isCancelled) {
          status = 'failed';
          if (ACTION_STEP_TYPES.has(step.type)) isStopped = true;
        }
      }
      results.push(result);
      options.onProgress?.({ type: 'stepFinished', index, result });
    }
  } finally {
    stopWatching();
  }
  if (signal.aborted) status = 'cancelled';
  let isStateRestored = false;
  try {
    isStateRestored = await deps.restoreState();
  } catch {
    isStateRestored = false;
  }
  return {
    id: crypto.randomUUID(),
    routineId: routine.id,
    routineName: routine.name,
    startedAt,
    durationMs: deps.now() - startedAt,
    status,
    steps: results,
    isStateRestored,
  };
}
