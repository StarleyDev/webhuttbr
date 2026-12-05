/**
 * Contador do modo caos no service worker: cada acerto do caos (vem do log) soma no
 * `STORAGE_KEYS.chaosStats` (storage.session), gravado em lote para não escrever a cada chamada.
 */
import { addHitToChaosStats, createEmptyChaosStats, getChaosStats, saveChaosStats } from '../shared/chaos';
import { getChaosKindFromRuleId } from '../shared/chaos-roll';
import type { HitLogEntry } from '../shared/types';

let pendingStatsHits: HitLogEntry[] = [];
let statsTimer: ReturnType<typeof setTimeout> | undefined;
let statsWrite: Promise<void> = Promise.resolve();
const CHAOS_STATS_FLUSH_DELAY_MS = 300;

function saveChaosStatsBatch(): void {
  statsTimer = undefined;
  const batch = pendingStatsHits;
  pendingStatsHits = [];
  statsWrite = statsWrite.then(async () => {
    let stats = (await getChaosStats()) ?? createEmptyChaosStats(Date.now());
    for (const hit of batch) {
      const kind = getChaosKindFromRuleId(hit.ruleId);
      if (kind) stats = addHitToChaosStats(stats, kind);
    }
    await saveChaosStats(stats);
  }).catch(() => undefined);
}

/** Um acerto do caos (vem do log): soma no contador em lote. */
export function addChaosHitToStats(entry: HitLogEntry): void {
  pendingStatsHits.push(entry);
  statsTimer ??= setTimeout(saveChaosStatsBatch, CHAOS_STATS_FLUSH_DELAY_MS);
}
