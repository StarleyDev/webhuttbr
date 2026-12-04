import { isRuleApplicableToTab } from './match';
import type { ListenState, PageEngineRule, PageRulesPayload, Rule, RuleGroup, Settings } from './types';

/**
 * Regras como os motores devem enxergá-las: `enabled` já considera o grupo
 * (regra ativa em grupo desligado = desligada). Não altera as regras originais.
 */
export function applyGroupStateToRules(rules: Rule[], groups: RuleGroup[]): Rule[] {
  const disabledGroupIds = new Set(groups.filter((g) => !g.enabled).map((g) => g.id));
  if (disabledGroupIds.size === 0) return rules;
  return rules.map((rule) =>
    rule.enabled && rule.groupId && disabledGroupIds.has(rule.groupId) ? { ...rule, enabled: false } : rule,
  );
}

/** Só os campos que o motor página usa (o payload vai para o mundo da página). */
export function convertRuleToPageEngineRule(rule: Rule): PageEngineRule {
  const { id, name, enabled, scope, engine, match, mode, response, delayMs, updatedAt } = rule;
  return {
    id, name, enabled, scope, engine, match, mode, response, delayMs, updatedAt,
    // Opcionais só quando usados: o que não vai junto não fica visível para o JS da página.
    ...(rule.mode === 'fail' && rule.failureReason ? { failureReason: rule.failureReason } : {}),
    ...(rule.mode === 'modify' && rule.request ? { request: rule.request } : {}),
    ...(rule.templatesEnabled ? { templatesEnabled: true } : {}),
  };
}

/** Escuta vale para a aba? (mesma regra de escopo das regras: global ou a aba escolhida). */
export function isListeningOnTab(state: ListenState, tabId: number, engine: ListenState['engine']): boolean {
  return state.active && state.engine === engine && (state.scope.type === 'global' || state.scope.tabId === tabId);
}

/**
 * O que o content script MAIN recebe: regras do motor página da aba e se deve gravar o tráfego.
 * `rules` precisa já vir com o estado dos grupos aplicado (applyGroupStateToRules).
 */
export function buildPageRulesPayload(
  tabId: number,
  rules: Rule[],
  settings: Settings,
  listenState: ListenState,
): PageRulesPayload {
  return {
    tabId,
    enabled: settings.enabled,
    rules: rules.filter((r) => r.enabled && r.engine === 'page' && isRuleApplicableToTab(r, tabId)).map(convertRuleToPageEngineRule),
    capture: isListeningOnTab(listenState, tabId, 'page'),
  };
}
