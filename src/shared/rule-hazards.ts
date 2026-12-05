/**
 * Regras ativas que deixam a navegação "estranha" sem o usuário lembrar delas: atraso alto, falha
 * de rede (inclusive num passo da sequência ou por sorteio), limite de banda baixo. Alimenta o
 * aviso do painel e do popup.
 */
import { isRuleApplicableToTab } from './match';
import { LOW_BANDWIDTH_KBPS, isThrottleActive } from './throttle';
import type { Rule } from './types';

/** Atraso a partir do qual a regra entra no aviso. */
export const HIGH_DELAY_MS = 1000;

export type RuleHazardKind = 'highDelay' | 'networkFailure' | 'lowBandwidth';

export interface RuleHazard {
  ruleId: string;
  ruleName: string;
  kind: RuleHazardKind;
  /** Maior atraso da regra (highDelay). */
  delayMs?: number;
  /** Limite de banda da regra (lowBandwidth). */
  throttleKbps?: number;
}

/**
 * Riscos das regras efetivamente ativas (`rules` já com o estado dos grupos aplicado). Com
 * `tabId`, só as que valem naquela aba.
 */
export function getRuleHazards(rules: Rule[], tabId?: number): RuleHazard[] {
  const hazards: RuleHazard[] = [];
  for (const rule of rules) {
    if (!rule.enabled || (tabId !== undefined && !isRuleApplicableToTab(rule, tabId))) continue;
    const steps = rule.sequence?.steps ?? [];
    const delayMs = Math.max(rule.delayMs, ...steps.map((step) => step.delayMs));
    if (delayMs >= HIGH_DELAY_MS) hazards.push({ ruleId: rule.id, ruleName: rule.name, kind: 'highDelay', delayMs });
    if (rule.mode === 'fail' || steps.some((step) => step.mode === 'fail')) {
      hazards.push({ ruleId: rule.id, ruleName: rule.name, kind: 'networkFailure' });
    }
    const throttleKbps = rule.response.throttleKbps;
    if ((rule.mode === 'modify' || rule.mode === 'mock') && isThrottleActive(throttleKbps) && throttleKbps < LOW_BANDWIDTH_KBPS) {
      hazards.push({ ruleId: rule.id, ruleName: rule.name, kind: 'lowBandwidth', throttleKbps });
    }
  }
  return hazards;
}
