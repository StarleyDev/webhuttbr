/**
 * Contador de uso das regras no service worker: soma os acertos em memória e grava em lote
 * (uma escrita a cada `RULE_USAGE_FLUSH_DELAY_MS`), para não escrever no storage a cada acerto.
 */
import { addRuleHitsToUsage, type PendingRuleHits } from '../shared/rule-usage';
import { updateRuleUsage } from '../shared/storage';

/** Espera entre o primeiro acerto do lote e a gravação (o service worker vive 30 s depois do último evento). */
export const RULE_USAGE_FLUSH_DELAY_MS = 2000;

const pendingHits = new Map<string, PendingRuleHits>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let pendingWrite: Promise<void> = Promise.resolve();

/** Grava o lote acumulado (fila serial: um lote não sobrescreve o outro). */
function saveRuleUsageBatch(): void {
  flushTimer = undefined;
  if (pendingHits.size === 0) return;
  const hits = Object.fromEntries(pendingHits);
  pendingHits.clear();
  pendingWrite = pendingWrite
    .then(() => updateRuleUsage((usage) => addRuleHitsToUsage(usage, hits)))
    .catch(() => undefined);
}

/** Conta um acerto da regra (vai para o storage no próximo lote). */
export function addRuleUsageHit(ruleId: string, at: number): void {
  const current = pendingHits.get(ruleId);
  pendingHits.set(ruleId, { count: (current?.count ?? 0) + 1, lastAt: Math.max(current?.lastAt ?? 0, at) });
  flushTimer ??= setTimeout(saveRuleUsageBatch, RULE_USAGE_FLUSH_DELAY_MS);
}
