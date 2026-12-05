/**
 * Dados dos mocks com memória (CRUD), no service worker: um único dono para os dois motores (o CDP
 * chama direto; o motor página pede pelo content script, `runCrudRequest`). Guardados em
 * storage.local (`STORAGE_KEYS.crudResources`): sobrevivem a recarregar a página, ao service worker
 * dormir e a fechar o navegador, como o banco de um servidor fake; só "Resetar para o seed" (ou
 * trocar o seed) volta ao início. As chamadas passam por uma fila: duas ao mesmo tempo não se apagam.
 */
import { applyCrudRequest, getCrudStateForRule, replaceCrudItems } from '../shared/crud-mock';
import { isRuleApplicableToTab } from '../shared/match';
import { STORAGE_KEYS, getRuleTrash } from '../shared/storage';
import type {
  CrudHttpRequest, CrudHttpResponse, CrudItem, CrudItemsResult, CrudResource, CrudResourceState, CrudRunRequest, Rule,
} from '../shared/types';
import { addRulesChangeListener, getCachedRules, getCachedSettings } from './rules-cache';
import { getCachedTabPageUrl } from './tab-page-urls';

type CrudStates = Record<string, CrudResourceState>;

let cachedStates: CrudStates | undefined;
let queue: Promise<unknown> = Promise.resolve();

/** Roda uma tarefa por vez (ler → alterar → gravar sem uma chamada apagar a outra). */
function runInCrudQueue<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

async function getCrudStates(): Promise<CrudStates> {
  if (!cachedStates) {
    const data = await chrome.storage.local.get(STORAGE_KEYS.crudResources);
    cachedStates = (data[STORAGE_KEYS.crudResources] as CrudStates | undefined) ?? {};
  }
  return cachedStates;
}

async function saveCrudStates(states: CrudStates): Promise<void> {
  cachedStates = states;
  await chrome.storage.local.set({ [STORAGE_KEYS.crudResources]: states });
}

/** Responde a chamada ao mock com memória da regra e grava os dados se mudaram. */
export function runCrudRequest(ruleId: string, crud: CrudResource, request: CrudHttpRequest): Promise<CrudHttpResponse> {
  return runInCrudQueue(async () => {
    const states = await getCrudStates();
    const state = getCrudStateForRule(crud, states[ruleId]);
    const outcome = applyCrudRequest(crud, state, request);
    if (outcome.isChanged || state !== states[ruleId]) await saveCrudStates({ ...states, [ruleId]: outcome.state });
    return outcome.response;
  });
}

/**
 * Pedido do motor página: só regra do motor página, ligada, de mock com memória e que vale para a aba
 * (a mesma conferência do código JS). Erro = o motor segue com a requisição original.
 */
export async function runCrudRequestForTab(tabId: number, run: CrudRunRequest): Promise<CrudHttpResponse | { error: string }> {
  const [rules, settings, pageUrl] = await Promise.all([getCachedRules(), getCachedSettings(), getCachedTabPageUrl(tabId)]);
  const rule = rules.find((r) => r.id === run.ruleId);
  if (!settings.enabled || !rule?.crud || !rule.enabled || rule.engine !== 'page' || rule.mode !== 'mock'
    || !isRuleApplicableToTab(rule, tabId, pageUrl)) {
    return { error: 'rule not found' };
  }
  return runCrudRequest(rule.id, rule.crud, run.request);
}

/** Dados atuais (do seed, se ainda não há). O painel manda a configuração do editor. */
export function getCrudResourceItems(ruleId: string, crud: CrudResource): Promise<CrudItemsResult> {
  return runInCrudQueue(async () => {
    const states = await getCrudStates();
    const state = getCrudStateForRule(crud, states[ruleId]);
    if (state !== states[ruleId]) await saveCrudStates({ ...states, [ruleId]: state });
    return { ok: true, items: state.items };
  });
}

/** Troca os dados atuais pelos editados no painel. */
export function saveCrudResourceItems(ruleId: string, crud: CrudResource, items: CrudItem[]): Promise<CrudItemsResult> {
  return runInCrudQueue(async () => {
    if (!Array.isArray(items) || !items.every((item) => typeof item === 'object' && item !== null && !Array.isArray(item))) {
      return { ok: false, error: 'items must be a list of objects' };
    }
    const states = await getCrudStates();
    const state = replaceCrudItems(crud, getCrudStateForRule(crud, states[ruleId]), items);
    await saveCrudStates({ ...states, [ruleId]: state });
    return { ok: true, items: state.items };
  });
}

/** Volta os dados para o seed. */
export function resetCrudResource(ruleId: string, crud: CrudResource): Promise<CrudItemsResult> {
  return runInCrudQueue(async () => {
    const states = await getCrudStates();
    const state = getCrudStateForRule(crud, undefined);
    await saveCrudStates({ ...states, [ruleId]: state });
    return { ok: true, items: state.items };
  });
}

/** Regra excluída de vez (nem na lista nem na lixeira) ou que deixou de ser CRUD: os dados dela saem. */
async function removeOrphanCrudStates(rules: Rule[]): Promise<void> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.crudResources);
  const stored = data[STORAGE_KEYS.crudResources] as CrudStates | undefined;
  if (!stored || Object.keys(stored).length === 0) return;
  const trash = await getRuleTrash();
  const keptIds = new Set([...rules.filter((r) => r.crud).map((r) => r.id), ...trash.map((item) => item.rule.id)]);
  const orphanIds = Object.keys(stored).filter((id) => !keptIds.has(id));
  if (orphanIds.length === 0) return;
  await runInCrudQueue(async () => {
    const states = { ...(await getCrudStates()) };
    for (const id of orphanIds) delete states[id];
    await saveCrudStates(states);
  });
}

addRulesChangeListener(() => {
  void getCachedRules().then(removeOrphanCrudStates).catch(() => undefined);
});

// Alguém fora deste módulo mexeu na chave (limpeza de dados, testes): relê na próxima chamada.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && STORAGE_KEYS.crudResources in changes) cachedStates = undefined;
});
