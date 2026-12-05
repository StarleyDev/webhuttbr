import { dropOldHitBodies } from '../shared/hit-change';
import { getHitLog, saveHitLog } from '../shared/storage';
import type { HitLogEntry } from '../shared/types';
import { addRuleUsageHit } from './rule-usage-recorder';

/** Contagem de regras aplicadas por aba desde a última navegação (vai no badge). */
const hitCountByTab = new Map<number, number>();
let pendingWrite: Promise<void> = Promise.resolve();
/** Abas com requisição pausada por breakpoint e o painel fechado: o badge mostra ⏸ no lugar da contagem. */
const pausedBadgeTabIds = new Set<number>();

export async function setBadgeForTab(tabId: number): Promise<void> {
  const count = hitCountByTab.get(tabId) ?? 0;
  const text = pausedBadgeTabIds.has(tabId) ? '⏸' : count > 0 ? String(count) : '';
  await chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
}

/** Liga/desliga o ⏸ do badge da aba (breakpoint esperando o usuário). */
export async function setBadgePausedForTab(tabId: number, isPaused: boolean): Promise<void> {
  if (isPaused) pausedBadgeTabIds.add(tabId);
  else pausedBadgeTabIds.delete(tabId);
  await setBadgeForTab(tabId);
}

export async function setGlobalBadgeForSettings(enabled: boolean): Promise<void> {
  await chrome.action.setBadgeText({ text: enabled ? '' : 'OFF' });
  await chrome.action.setBadgeBackgroundColor({ color: enabled ? '#7c3aed' : '#6b7280' });
}

export function resetHitCountForTab(tabId: number): void {
  hitCountByTab.delete(tabId);
  void setBadgeForTab(tabId);
}

/** Registra no log da sessão (fila serial para não perder entradas concorrentes). */
export function saveRuleHit(entry: HitLogEntry): void {
  hitCountByTab.set(entry.tabId, (hitCountByTab.get(entry.tabId) ?? 0) + 1);
  void setBadgeForTab(entry.tabId);
  addRuleUsageHit(entry.ruleId, entry.at);
  pendingWrite = pendingWrite
    .then(async () => saveHitLog(dropOldHitBodies([...(await getHitLog()), entry])))
    .catch(() => undefined);
}
