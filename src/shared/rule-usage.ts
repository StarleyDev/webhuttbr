/**
 * Contador de uso por regra: quantas vezes cada regra agiu hoje e no total, e a última vez.
 * O service worker soma os acertos em memória e grava em lote (background/rule-usage-recorder.ts);
 * o painel mostra na lista e usa no filtro "Nunca agiram". Funções puras.
 */

export interface RuleUsageCount {
  total: number;
  /** Acertos no dia `day` (some sozinho na virada do dia: ver `getRuleUsageToday`). */
  today: number;
  /** Dia local do `today`, `AAAA-MM-DD`. */
  day: string;
  lastAt: number;
}

/** Contagem por id da regra. */
export type RuleUsage = Record<string, RuleUsageCount>;

/** Acertos ainda não gravados de uma regra (lote do service worker). */
export interface PendingRuleHits {
  count: number;
  lastAt: number;
}

/** Dia local `AAAA-MM-DD` (o "hoje" do usuário, não o UTC). */
export function getLocalDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Soma um lote de acertos à contagem gravada. */
export function addRuleHitsToUsage(usage: RuleUsage, hits: Record<string, PendingRuleHits>): RuleUsage {
  const next: RuleUsage = { ...usage };
  for (const [ruleId, hit] of Object.entries(hits)) {
    if (hit.count <= 0) continue;
    const previous = usage[ruleId];
    const day = getLocalDayKey(hit.lastAt);
    next[ruleId] = {
      total: (previous?.total ?? 0) + hit.count,
      today: (previous?.day === day ? previous.today : 0) + hit.count,
      day,
      lastAt: Math.max(previous?.lastAt ?? 0, hit.lastAt),
    };
  }
  return next;
}

/** Acertos de hoje (0 se o último acerto foi em outro dia). */
export function getRuleUsageToday(count: RuleUsageCount | undefined, now: number): number {
  return count && count.day === getLocalDayKey(now) ? count.today : 0;
}

/** A regra nunca agiu (desde que os contadores foram zerados)? */
export function isRuleNeverHit(usage: RuleUsage, ruleId: string): boolean {
  return !(usage[ruleId]?.total > 0);
}

/** Tira as contagens das regras indicadas (excluídas de vez). */
export function removeRulesFromUsage(usage: RuleUsage, ruleIds: Iterable<string>): RuleUsage {
  const ids = new Set(ruleIds);
  return Object.fromEntries(Object.entries(usage).filter(([ruleId]) => !ids.has(ruleId)));
}
