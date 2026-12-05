import { dropOldHitBodies } from '../shared/hit-change';
import { getHitLog, saveHitLog } from '../shared/storage';
import type { HitLogEntry } from '../shared/types';

/** Contagem de regras aplicadas por aba desde a última navegação (vai no badge). */
const hitCountByTab = new Map<number, number>();
let pendingWrite: Promise<void> = Promise.resolve();
/** Abas com requisição pausada por breakpoint e o painel fechado: o badge mostra ⏸ no lugar da contagem. */
const pausedBadgeTabIds = new Set<number>();

/** Trocas gravadas pela escuta com asserção falhando, por aba (o badge mostra ✕N em vermelho). */
const assertionFailureCountByTab = new Map<number, number>();
/** Abas cujo badge ficou vermelho (para voltar à cor padrão quando as falhas somem). */
const redBadgeTabIds = new Set<number>();
const BADGE_COLOR_DEFAULT = '#7c3aed';
const BADGE_COLOR_FAILURE = '#dc2626';

export async function setBadgeForTab(tabId: number): Promise<void> {
  const count = hitCountByTab.get(tabId) ?? 0;
  const failures = assertionFailureCountByTab.get(tabId) ?? 0;
  const text = pausedBadgeTabIds.has(tabId) ? '⏸' : failures > 0 ? `✕${failures}` : count > 0 ? String(count) : '';
  const isRed = failures > 0 && !pausedBadgeTabIds.has(tabId);
  if (isRed !== redBadgeTabIds.has(tabId)) {
    if (isRed) redBadgeTabIds.add(tabId);
    else redBadgeTabIds.delete(tabId);
    await chrome.action.setBadgeBackgroundColor({ tabId, color: isRed ? BADGE_COLOR_FAILURE : BADGE_COLOR_DEFAULT }).catch(() => undefined);
  }
  await chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
}

/** Uma troca gravada na aba falhou em alguma asserção. */
export function addAssertionFailureForTab(tabId: number): void {
  assertionFailureCountByTab.set(tabId, (assertionFailureCountByTab.get(tabId) ?? 0) + 1);
  void setBadgeForTab(tabId);
}

/** Navegação ou aba fechada: zera as falhas de asserção da aba. */
export function clearAssertionFailuresForTab(tabId: number): void {
  if (!assertionFailureCountByTab.delete(tabId)) return;
  void setBadgeForTab(tabId);
}

/** Escuta limpa no painel: zera as falhas de todas as abas. */
export function clearAssertionFailuresForAllTabs(): void {
  for (const tabId of [...assertionFailureCountByTab.keys()]) clearAssertionFailuresForTab(tabId);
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
  pendingWrite = pendingWrite
    .then(async () => saveHitLog(dropOldHitBodies([...(await getHitLog()), entry])))
    .catch(() => undefined);
}
