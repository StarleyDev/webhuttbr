import { dropOldHitBodies } from '../shared/hit-change';
import { getHitLog, saveHitLog } from '../shared/storage';
import type { HitLogEntry } from '../shared/types';
import { addRuleUsageHit } from './rule-usage-recorder';
import { isChaosRuleId } from '../shared/chaos-roll';
import { addChaosHitToStats } from './chaos-stats';
import { isMapRemoteRuleId } from '../shared/map-remote';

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

/** Abas com viagem no tempo ligada: o badge leva ⏱ (antes da contagem) e fica azul-petróleo. */
const timeTravelBadgeTabIds = new Set<number>();
/** Abas cujo badge ficou azul-petróleo (para voltar à cor padrão quando a viagem desliga). */
const timeTravelColorTabIds = new Set<number>();
const BADGE_COLOR_TIME_TRAVEL = '#0e7490';

/** Prioridade do badge: ⏸ (pausa) > ✕N (asserção falhando) > ⏱ + contagem (viagem no tempo) > contagem. */
export async function setBadgeForTab(tabId: number): Promise<void> {
  const count = hitCountByTab.get(tabId) ?? 0;
  const failures = assertionFailureCountByTab.get(tabId) ?? 0;
  const isTimeTravel = timeTravelBadgeTabIds.has(tabId);
  const countText = count > 0 ? String(count) : '';
  const text = pausedBadgeTabIds.has(tabId) ? '⏸' : failures > 0 ? `✕${failures}` : isTimeTravel ? `⏱${countText}` : countText;
  const isRed = failures > 0 && !pausedBadgeTabIds.has(tabId);
  const isTimeTravelColor = isTimeTravel && !isRed;
  // Com a viagem ligada, a cor vai sempre (barato), caso o navegador tenha zerado o badge da aba.
  if (isTimeTravelColor || isRed !== redBadgeTabIds.has(tabId) || isTimeTravelColor !== timeTravelColorTabIds.has(tabId)) {
    if (isRed) redBadgeTabIds.add(tabId);
    else redBadgeTabIds.delete(tabId);
    if (isTimeTravelColor) timeTravelColorTabIds.add(tabId);
    else timeTravelColorTabIds.delete(tabId);
    const color = isRed ? BADGE_COLOR_FAILURE : isTimeTravelColor ? BADGE_COLOR_TIME_TRAVEL : BADGE_COLOR_DEFAULT;
    await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => undefined);
  }
  await chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
}

/** Liga/desliga o ⏱ do badge da aba (viagem no tempo). */
export async function setBadgeTimeTravelForTab(tabId: number, isActive: boolean): Promise<void> {
  if (isActive) timeTravelBadgeTabIds.add(tabId);
  else timeTravelBadgeTabIds.delete(tabId);
  await setBadgeForTab(tabId);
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

/** Acertos ainda não gravados: vão juntos na próxima gravação. */
let queuedHits: HitLogEntry[] = [];
let isHitWriteQueued = false;
/** Momento das últimas gravações (no máximo HIT_LOG_WRITES_PER_SECOND). */
const recentHitWriteTimes: number[] = [];
/**
 * Gravações do log por segundo antes de começar a juntar acertos. Cada gravação regrava o log
 * inteiro (até 300 entradas, 50 com bodies) e custava cerca de 1 ms do service worker por acerto,
 * o que atrasava a próxima requisição pausada do CDP numa rajada. Uso normal (poucos acertos)
 * continua gravando na hora; numa rajada, os acertos vão juntos, cerca de 10 gravações por segundo.
 */
const HIT_LOG_WRITES_PER_SECOND = 10;

/** Quanto esperar para gravar sem passar do limite de gravações por segundo (0 = já). */
function getHitWriteWaitMs(now: number): number {
  if (recentHitWriteTimes.length < HIT_LOG_WRITES_PER_SECOND) return 0;
  return Math.max(0, recentHitWriteTimes[0] + 1000 - now);
}

/**
 * Registra no log da sessão (fila serial para não perder entradas concorrentes). Os acertos que
 * chegam enquanto uma gravação espera vão juntos, numa só leitura e gravação (mesmo conteúdo e
 * ordem de antes).
 */
export function saveRuleHit(entry: HitLogEntry): void {
  hitCountByTab.set(entry.tabId, (hitCountByTab.get(entry.tabId) ?? 0) + 1);
  void setBadgeForTab(entry.tabId);
  // Acerto do modo caos ou do Map Remote não é de uma regra salva: não entra no uso das regras
  // (o do caos vai para o contador do caos).
  if (isChaosRuleId(entry.ruleId)) addChaosHitToStats(entry);
  else if (!isMapRemoteRuleId(entry.ruleId)) addRuleUsageHit(entry.ruleId, entry.at);
  queuedHits.push(entry);
  if (isHitWriteQueued) return;
  isHitWriteQueued = true;
  pendingWrite = pendingWrite
    .then(async () => {
      const waitMs = getHitWriteWaitMs(Date.now());
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      recentHitWriteTimes.push(Date.now());
      if (recentHitWriteTimes.length > HIT_LOG_WRITES_PER_SECOND) recentHitWriteTimes.shift();
      // Os que chegarem a partir daqui entram na gravação seguinte.
      const batch = queuedHits;
      queuedHits = [];
      isHitWriteQueued = false;
      await saveHitLog(dropOldHitBodies([...(await getHitLog()), ...batch]));
    })
    .catch(() => undefined);
}
