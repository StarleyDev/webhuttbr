import { dropOldHitBodies } from '../shared/hit-change';
import { getHitLog, saveHitLog } from '../shared/storage';
import type { HitLogEntry } from '../shared/types';

/** Contagem de regras aplicadas por aba desde a última navegação (vai no badge). */
const hitCountByTab = new Map<number, number>();
let pendingWrite: Promise<void> = Promise.resolve();

export async function setBadgeForTab(tabId: number): Promise<void> {
  const count = hitCountByTab.get(tabId) ?? 0;
  await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' }).catch(() => undefined);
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
  pendingWrite = pendingWrite
    .then(async () => saveHitLog(dropOldHitBodies([...(await getHitLog()), entry])))
    .catch(() => undefined);
}
