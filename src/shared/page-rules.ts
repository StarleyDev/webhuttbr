import { type ChaosConfig, getChaosForEngineOnTab, getChaosSettings } from './chaos';
import { isRuleApplicableToTab } from './match';
import { getStreamMockForPageEngine } from './stream-mock';
import { hideScriptCode } from './script-basics';
import type { Environment, ListenState, PageEngineRule, PageRulesPayload, Rule, RuleGroup, Settings } from './types';

/**
 * Regras como os motores devem enxergá-las: `enabled` já considera o grupo (regra ativa em grupo
 * desligado = desligada), `groupVariables` traz as variáveis do grupo e `environmentVariables` as
 * do ambiente ativo (só nas regras que usam variáveis). Não altera as originais.
 */
export function applyGroupStateToRules(rules: Rule[], groups: RuleGroup[], activeEnvironment?: Environment): Rule[] {
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const environmentVariables = activeEnvironment?.variables.filter((v) => v.name.trim());
  return rules.map((ruleWithoutEnvironment) => {
    const rule = ruleWithoutEnvironment.templatesEnabled && environmentVariables?.length
      ? { ...ruleWithoutEnvironment, environmentVariables }
      : ruleWithoutEnvironment;
    const group = rule.groupId ? groupsById.get(rule.groupId) : undefined;
    if (!group) return rule;
    const isDisabledByGroup = rule.enabled && !group.enabled;
    const variables = group.variables?.filter((v) => v.name.trim());
    if (!isDisabledByGroup && !variables?.length) return rule;
    return {
      ...rule,
      ...(isDisabledByGroup ? { enabled: false } : {}),
      ...(variables?.length ? { groupVariables: variables } : {}),
    };
  });
}

/** Só os campos que o motor página usa (o payload vai para o mundo da página). */
export function convertRuleToPageEngineRule(rule: Rule): PageEngineRule {
  const { id, name, enabled, scope, engine, match, mode, response, delayMs, updatedAt } = rule;
  return {
    id, name, enabled, scope, engine, match, mode, delayMs, updatedAt,
    // O código JS fica de fora: roda na sandbox da extensão, e o JS do site não deve lê-lo.
    response: { ...response, body: hideScriptCode(response.body) },
    // Opcionais só quando usados: o que não vai junto não fica visível para o JS da página.
    ...(rule.mode === 'fail' && rule.failureReason ? { failureReason: rule.failureReason } : {}),
    ...(rule.mode === 'modify' && rule.request ? { request: rule.request } : {}),
    ...(rule.templatesEnabled ? { templatesEnabled: true } : {}),
    ...(rule.mode !== 'stream' && rule.sequence?.steps.length
      ? { sequence: { ...rule.sequence, steps: rule.sequence.steps.map((step) => ({ ...step, body: hideScriptCode(step.body) })) } }
      : {}),
    ...(rule.mode === 'stream' && rule.stream ? { stream: getStreamMockForPageEngine(rule.stream) } : {}),
    // Variáveis do grupo só vão para a página quando a regra usa variáveis.
    ...(rule.templatesEnabled && rule.groupVariables?.length ? { groupVariables: rule.groupVariables } : {}),
    ...(rule.templatesEnabled && rule.environmentVariables?.length ? { environmentVariables: rule.environmentVariables } : {}),
    // Mock de GraphQL: só os schemas que a regra usa (attachGraphqlSchemasToRules já filtrou).
    ...(rule.graphqlSchemas?.length ? { graphqlSchemas: rule.graphqlSchemas } : {}),
    // Mock com memória: os dados e o seed ficam no service worker; a página só precisa saber que é CRUD.
    ...(rule.mode === 'mock' && rule.crud ? { crud: { basePath: rule.crud.basePath, seed: '' } } : {}),
    // Limite de chamadas: quem conta e monta o 429 é o service worker; o body do 429 não vai para a página.
    ...(rule.mode !== 'stream' && rule.rateLimit
      ? { rateLimit: { maxRequests: rule.rateLimit.maxRequests, windowSeconds: rule.rateLimit.windowSeconds } }
      : {}),
  };
}

/** Escuta vale para a aba? (mesma regra de escopo das regras: global ou a aba escolhida). */
export function isListeningOnTab(state: ListenState, tabId: number, engine: ListenState['engine']): boolean {
  return state.active && state.engine === engine && (state.scope.type === 'global' || state.scope.tabId === tabId);
}

/** Escuta ativa na aba em qualquer motor (WebSocket/SSE são sempre gravados pelo motor página). */
export function isListeningOnTabInAnyEngine(state: ListenState, tabId: number): boolean {
  return isListeningOnTab(state, tabId, state.engine);
}

/**
 * A regra do motor página que vale nesta aba (a mesma conta do `buildPageRulesPayload`). `pageUrl` é
 * a URL da página de topo: sem ela, regra com escopo de domínio nunca vale.
 */
export function getPageEngineRuleForTab(rules: Rule[], ruleId: string, tabId: number, pageUrl: string | undefined): Rule | undefined {
  return rules.find((r) => r.id === ruleId && r.enabled && r.engine === 'page' && isRuleApplicableToTab(r, tabId, pageUrl));
}

/**
 * O que o content script MAIN recebe: regras do motor página da aba e se deve gravar o tráfego.
 * `rules` precisa já vir com o estado dos grupos e o ambiente ativo aplicados (applyGroupStateToRules).
 * `pageUrl` é a URL da página de topo: só com ela entram as regras de escopo por domínio.
 * `chaos`: configuração do modo caos; só vai no payload quando vale nesta aba no motor página.
 */
export function buildPageRulesPayload(
  tabId: number,
  rules: Rule[],
  settings: Settings,
  listenState: ListenState,
  pageUrl?: string,
  chaos?: ChaosConfig,
): PageRulesPayload {
  const pageChaos = getChaosForEngineOnTab(chaos, 'page', tabId, pageUrl);
  return {
    tabId,
    enabled: settings.enabled,
    rules: rules
      .filter((r) => r.enabled && r.engine === 'page' && isRuleApplicableToTab(r, tabId, pageUrl))
      .map(convertRuleToPageEngineRule),
    ...(pageUrl ? { pageUrl } : {}),
    capture: isListeningOnTab(listenState, tabId, 'page'),
    captureStreams: isListeningOnTabInAnyEngine(listenState, tabId),
    ...(pageChaos ? { chaos: getChaosSettings(pageChaos) } : {}),
  };
}
