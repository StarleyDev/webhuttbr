/**
 * Notificação do sistema quando uma asserção da escuta falha. Liga/desliga global (com o intervalo
 * mínimo) e por asserção (`TrafficAssertion.notify`). Para não inundar a tela, cada asserção
 * notifica no máximo uma vez a cada N segundos: as falhas no meio da janela são agrupadas e saem
 * numa notificação só ("falhou 5 vezes") quando a janela acaba.
 */
import { STORAGE_KEYS } from './storage';

export interface AssertionNotificationSettings {
  enabled: boolean;
  /** Intervalo mínimo entre notificações da mesma asserção, em segundos. */
  minIntervalSeconds: number;
}

export const DEFAULT_ASSERTION_NOTIFICATION_SETTINGS: AssertionNotificationSettings = { enabled: false, minIntervalSeconds: 60 };
export const ASSERTION_NOTIFY_MIN_INTERVAL_SECONDS = 5;
export const ASSERTION_NOTIFY_MAX_INTERVAL_SECONDS = 3600;

/** Estado da janela de uma asserção (`STORAGE_KEYS.assertionNotifyState`, sobrevive ao SW dormir). */
export interface AssertionNotifyWindow {
  /** Última notificação mostrada (epoch ms). */
  lastNotifiedAt: number;
  /** Falhas que chegaram depois dela e ainda não foram avisadas. */
  pendingCount: number;
  /** Troca mais recente dessas falhas (o clique abre nela). */
  pendingExchangeId?: string;
}

export type AssertionNotifyState = Record<string, AssertionNotifyWindow>;

export type AssertionFailureDecision =
  /** Notifica agora; `count` = falhas que a notificação resume (inclui as agrupadas antes). */
  | { action: 'notify'; count: number; exchangeId: string }
  /** Dentro da janela: agrupada; a notificação sai em `flushAt`. */
  | { action: 'group'; flushAt: number };

export function clampAssertionNotifyInterval(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_ASSERTION_NOTIFICATION_SETTINGS.minIntervalSeconds;
  return Math.min(ASSERTION_NOTIFY_MAX_INTERVAL_SECONDS, Math.max(ASSERTION_NOTIFY_MIN_INTERVAL_SECONDS, Math.round(seconds)));
}

/**
 * Uma falha da asserção chegou em `now`. Fora da janela: notifica (somando as que estavam
 * agrupadas). Dentro: agrupa. Devolve a decisão e o estado novo (não altera o recebido).
 */
export function registerAssertionFailure(
  state: AssertionNotifyState,
  assertionId: string,
  exchangeId: string,
  now: number,
  intervalMs: number,
): { decision: AssertionFailureDecision; state: AssertionNotifyState } {
  const current = state[assertionId];
  if (!current || now - current.lastNotifiedAt >= intervalMs) {
    const count = (current?.pendingCount ?? 0) + 1;
    return {
      decision: { action: 'notify', count, exchangeId },
      state: { ...state, [assertionId]: { lastNotifiedAt: now, pendingCount: 0 } },
    };
  }
  return {
    decision: { action: 'group', flushAt: current.lastNotifiedAt + intervalMs },
    state: { ...state, [assertionId]: { ...current, pendingCount: current.pendingCount + 1, pendingExchangeId: exchangeId } },
  };
}

/**
 * Janelas que acabaram com falhas agrupadas: viram uma notificação cada (e a janela recomeça em
 * `now`). Chamado pelo temporizador do service worker no fim da janela.
 */
export function takeDueGroupedAssertionFailures(
  state: AssertionNotifyState,
  now: number,
  intervalMs: number,
): { due: Array<{ assertionId: string; count: number; exchangeId?: string }>; state: AssertionNotifyState } {
  const due: Array<{ assertionId: string; count: number; exchangeId?: string }> = [];
  const next: AssertionNotifyState = { ...state };
  for (const [assertionId, window] of Object.entries(state)) {
    if (window.pendingCount > 0 && now - window.lastNotifiedAt >= intervalMs) {
      due.push({ assertionId, count: window.pendingCount, ...(window.pendingExchangeId ? { exchangeId: window.pendingExchangeId } : {}) });
      next[assertionId] = { lastNotifiedAt: now, pendingCount: 0 };
    }
  }
  return { due, state: next };
}

/** Id da notificação: leva a troca e a aba para o clique abrir a Escuta nela. */
const NOTIFICATION_ID_PREFIX = 'webhutt-assertion|';

export function buildAssertionNotificationId(assertionId: string, exchangeId: string | undefined, now: number): string {
  return `${NOTIFICATION_ID_PREFIX}${assertionId}|${exchangeId ?? ''}|${now}`;
}

export function parseAssertionNotificationId(notificationId: string): { assertionId: string; exchangeId?: string } | undefined {
  if (!notificationId.startsWith(NOTIFICATION_ID_PREFIX)) return undefined;
  const [assertionId, exchangeId] = notificationId.slice(NOTIFICATION_ID_PREFIX.length).split('|');
  if (!assertionId) return undefined;
  return { assertionId, ...(exchangeId ? { exchangeId } : {}) };
}

// ───────────────────────────── storage ─────────────────────────────

export async function getAssertionNotificationSettings(): Promise<AssertionNotificationSettings> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.assertionNotifications);
  const saved = data[STORAGE_KEYS.assertionNotifications] as Partial<AssertionNotificationSettings> | undefined;
  return {
    enabled: saved?.enabled === true,
    minIntervalSeconds: clampAssertionNotifyInterval(saved?.minIntervalSeconds ?? DEFAULT_ASSERTION_NOTIFICATION_SETTINGS.minIntervalSeconds),
  };
}

export async function saveAssertionNotificationSettings(settings: AssertionNotificationSettings): Promise<void> {
  await chrome.storage.local.set({
    [STORAGE_KEYS.assertionNotifications]: { enabled: settings.enabled, minIntervalSeconds: clampAssertionNotifyInterval(settings.minIntervalSeconds) },
  });
}

export async function getAssertionNotifyState(): Promise<AssertionNotifyState> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.assertionNotifyState);
  return (data[STORAGE_KEYS.assertionNotifyState] as AssertionNotifyState | undefined) ?? {};
}

export async function saveAssertionNotifyState(state: AssertionNotifyState): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.assertionNotifyState]: state });
}
