/**
 * Dependências reais da execução de um roteiro (test-routine-runner.ts) no painel: grupos, ambiente,
 * viagem no tempo, persona, aba do roteiro, Escuta e asserções. Cada execução cria as suas: elas
 * anotam o valor ORIGINAL de tudo que mudam, na primeira mudança, e `restoreState` volta só isso
 * (um grupo que o roteiro não tocou fica como o usuário deixou, mesmo que ele mude no meio).
 */
import { CAPTURE_CHANNEL_NAME, type CaptureChannelMessage, getCapturedExchangeBodiesByIds, getCapturedExchanges } from '../shared/capture-db';
import { t } from '../shared/i18n';
import { getPersonaErrorMessage } from '../shared/persona-actions';
import { applyPersonaToTab } from '../shared/persona-browser';
import { getPersonas } from '../shared/personas';
import {
  getActiveEnvironmentId, getEnvironments, getGroups, getListenState, getTrafficAssertions, saveActiveEnvironmentId, saveListenState, updateGroups,
} from '../shared/storage';
import { type RoutineItemRef, type RoutineRunnerDeps, RoutineStepError } from '../shared/test-routine-runner';
import { getTimeTravelForTab, getTimeTravelPresets, saveTimeTravelForTab } from '../shared/time-travel-store';
import type { TabTimeTravel } from '../shared/time-travel';
import { evaluateTrafficAssertions, hasBodyCheck } from '../shared/traffic-assertions';
import type { ListenState } from '../shared/types';
import { describeAssertionFailure } from './assertions-panel';

/** Página que não termina de carregar nesse tempo = passo falha. */
const TAB_LOAD_TIMEOUT_MS = 30_000;

/** Acha pelo id; se não existir (roteiro importado), pelo nome exato. */
export function findRoutineItem<T extends { id: string; name: string }>(items: T[], ref: RoutineItemRef): T | undefined {
  return (ref.id ? items.find((item) => item.id === ref.id) : undefined)
    ?? (ref.name ? items.find((item) => item.name === ref.name) : undefined);
}

/**
 * Espera a aba terminar de carregar (status `complete` depois de um `loading`). Chamar ANTES de
 * mandar navegar/recarregar: assim nenhum evento se perde.
 */
function waitForTabLoad(tabId: number, signal: AbortSignal, isAlreadyLoading = false): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => undefined as void;
  const promise = new Promise<void>((resolve, reject) => {
    let hasStartedLoading = isAlreadyLoading;
    const finish = (error?: unknown) => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const onUpdated = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId !== tabId) return;
      if (info.status === 'loading') hasStartedLoading = true;
      else if (info.status === 'complete' && hasStartedLoading) finish();
    };
    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) finish(new RoutineStepError(t('routines.tabClosed')));
    };
    const onAbort = () => finish(new DOMException('cancelled', 'AbortError'));
    const timer = setTimeout(() => finish(new RoutineStepError(t('routines.tabLoadTimeout', { seconds: TAB_LOAD_TIMEOUT_MS / 1000 }))), TAB_LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal.addEventListener('abort', onAbort);
    cancel = () => finish();
  });
  return { promise, cancel };
}

export interface RoutineRuntimeOptions {
  askManualStep: RoutineRunnerDeps['askManualStep'];
  /** A aba do roteiro foi criada (a tela mostra "Ver a aba"). */
  onTabOpened?: (tabId: number) => void;
}

export function createRoutineRuntime(options: RoutineRuntimeOptions): RoutineRunnerDeps {
  /** Estado original de cada grupo mexido (id → ligado). */
  const originalGroupStates = new Map<string, boolean>();
  let originalEnvironmentId: { value: string | undefined } | undefined;
  const originalTimeTravels = new Map<number, TabTimeTravel | undefined>();
  let originalListenState: ListenState | undefined;

  /** A Escuta grava as requisições que o roteiro confere: liga (em todas as abas) se preciso. */
  const ensureListening = async () => {
    if (originalListenState) return;
    const state = await getListenState();
    originalListenState = state;
    if (state.active && state.scope.type === 'global') return;
    await saveListenState({ ...state, active: true, scope: { type: 'global' }, engine: state.active ? state.engine : 'page', startedAt: Date.now() });
  };

  return {
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('cancelled', 'AbortError'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }),

    async setGroupEnabled(ref, enabled) {
      const group = findRoutineItem(await getGroups(), ref);
      if (!group) throw new RoutineStepError(t('routines.groupNotFound', { name: ref.name || '?' }));
      if (!originalGroupStates.has(group.id)) originalGroupStates.set(group.id, group.enabled);
      await updateGroups((groups) => groups.map((item) => (item.id === group.id ? { ...item, enabled } : item)));
      return group.name;
    },

    async setActiveEnvironment(ref) {
      const environment = ref ? findRoutineItem(await getEnvironments(), ref) : undefined;
      if (ref && !environment) throw new RoutineStepError(t('routines.environmentNotFound', { name: ref.name || '?' }));
      originalEnvironmentId ??= { value: await getActiveEnvironmentId() };
      await saveActiveEnvironmentId(environment?.id);
      return environment?.name;
    },

    async setTimeTravel(tabId, ref) {
      const preset = ref ? findRoutineItem(await getTimeTravelPresets(), ref) : undefined;
      if (ref && !preset) throw new RoutineStepError(t('routines.presetNotFound', { name: ref.name || '?' }));
      if (!originalTimeTravels.has(tabId)) originalTimeTravels.set(tabId, await getTimeTravelForTab(tabId));
      const travel: TabTimeTravel | undefined = preset
        ? { clockMode: preset.clockMode, instant: preset.instant, timeZone: preset.timeZone, locale: preset.locale, engine: 'page', setAt: Date.now() }
        : undefined;
      await saveTimeTravelForTab(tabId, travel);
      return preset?.name;
    },

    async applyPersona(tabId, ref) {
      const persona = findRoutineItem(await getPersonas(), ref);
      if (!persona) throw new RoutineStepError(t('routines.personaNotFound', { name: ref.name || '?' }));
      const controller = new AbortController();
      const load = waitForTabLoad(tabId, controller.signal);
      try {
        await applyPersonaToTab(persona, tabId);
      } catch (error) {
        load.cancel();
        throw new RoutineStepError(getPersonaErrorMessage(error));
      }
      await load.promise;
      return persona.name;
    },

    async openUrlInTab(url, tabId, signal) {
      await ensureListening();
      if (tabId !== undefined) {
        const load = waitForTabLoad(tabId, signal);
        try {
          await chrome.tabs.update(tabId, { url });
        } catch {
          load.cancel();
          throw new RoutineStepError(t('routines.tabClosed'));
        }
        await load.promise;
        return tabId;
      }
      const tab = await chrome.tabs.create({ url, active: false });
      if (tab.id === undefined) throw new RoutineStepError(t('routines.tabClosed'));
      options.onTabOpened?.(tab.id);
      // A aba nasce carregando (o `loading` pode ter passado antes do ouvinte); se já terminou, segue.
      const load = waitForTabLoad(tab.id, signal, true);
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (current?.status === 'complete' && current.url && current.url !== 'about:blank') load.cancel();
      await load.promise;
      return tab.id;
    },

    async reloadTab(tabId, signal) {
      const load = waitForTabLoad(tabId, signal);
      try {
        await chrome.tabs.reload(tabId);
      } catch {
        load.cancel();
        throw new RoutineStepError(t('routines.tabClosed'));
      }
      await load.promise;
    },

    watchRequests(listener) {
      const channel = new BroadcastChannel(CAPTURE_CHANNEL_NAME);
      channel.onmessage = (event: MessageEvent<CaptureChannelMessage>) => {
        if (event.data.type !== 'exchangeAdded' || event.data.exchange.stream) return;
        const { exchange } = event.data;
        listener({
          id: exchange.id, tabId: exchange.tabId, method: exchange.request.method, url: exchange.request.url,
          status: exchange.response?.status, durationMs: exchange.durationMs, error: exchange.error,
        });
      };
      return () => channel.close();
    },

    async evaluateAssertions(assertionIds, requests) {
      const all = await getTrafficAssertions();
      // Escolhidas pelo nome no roteiro valem mesmo desligadas na Escuta; "todas" = as ligadas.
      const assertions = assertionIds.length
        ? all.filter((assertion) => assertionIds.includes(assertion.id)).map((assertion) => ({ ...assertion, enabled: true }))
        : all.filter((assertion) => assertion.enabled);
      if (!assertions.length) return { assertionCount: 0, matchedRequestCount: 0, failures: [] };
      const requestIds = new Set(requests.map((request) => request.id));
      const exchanges = (await getCapturedExchanges()).filter((exchange) => requestIds.has(exchange.id));
      const bodiesById = assertions.some(hasBodyCheck) ? await getCapturedExchangeBodiesByIds(exchanges.map((exchange) => exchange.id)) : new Map();
      let matchedRequestCount = 0;
      const failures: string[] = [];
      for (const exchange of exchanges) {
        const results = evaluateTrafficAssertions(assertions, exchange, bodiesById.get(exchange.id));
        if (results.length) matchedRequestCount++;
        for (const result of results) {
          const assertion = assertions.find((item) => item.id === result.assertionId);
          result.checks.forEach((check, index) => {
            if (check.passed || !assertion) return;
            const reason = describeAssertionFailure(assertion.checks[index], check);
            failures.push(`${result.assertionName || t('assertions.unnamed')} (${exchange.request.method} ${exchange.request.url}): ${reason}`);
          });
        }
      }
      return { assertionCount: assertions.length, matchedRequestCount, failures: failures.slice(0, 10) };
    },

    askManualStep: options.askManualStep,

    async restoreState() {
      if (originalGroupStates.size) {
        await updateGroups((groups) => groups.map((group) => (originalGroupStates.has(group.id) ? { ...group, enabled: originalGroupStates.get(group.id)! } : group)));
      }
      if (originalEnvironmentId) await saveActiveEnvironmentId(originalEnvironmentId.value);
      for (const [tabId, travel] of originalTimeTravels) await saveTimeTravelForTab(tabId, travel);
      if (originalListenState) {
        const current = await getListenState();
        // Só volta se ninguém mexeu na Escuta durante o roteiro (o que o roteiro ligou continua igual).
        if (current.active && current.scope.type === 'global') await saveListenState(originalListenState);
      }
      return true;
    },
  };
}
