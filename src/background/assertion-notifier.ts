/**
 * Notificação do sistema quando uma asserção da escuta falha (permissão opcional `notifications`).
 * Só as asserções marcadas para notificar, com a opção global ligada. No máximo uma notificação
 * por asserção a cada N segundos: as falhas no meio da janela saem juntas no fim dela. Clicar abre
 * a Escuta no painel, já na requisição.
 */
import {
  type AssertionNotificationSettings, buildAssertionNotificationId, getAssertionNotificationSettings, getAssertionNotifyState,
  parseAssertionNotificationId, registerAssertionFailure, saveAssertionNotifyState, takeDueGroupedAssertionFailures,
} from '../shared/assertion-notify';
import { t } from '../shared/i18n';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { STORAGE_KEYS, getTrafficAssertions } from '../shared/storage';
import type { AssertionResult, CapturedExchange, TrafficAssertion } from '../shared/types';
import { openPanelWithTarget } from './panel-opener';
import { waitForSavedLanguage } from './service-worker-language';
import { showSystemNotification } from './system-notification';

let cachedSettings: AssertionNotificationSettings | undefined;
let queue: Promise<void> = Promise.resolve();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
/** Nome e requisição de cada asserção agrupada (para o texto da notificação no fim da janela). */
const lastFailureByAssertion = new Map<string, { name: string; method: string; url: string }>();

async function getCachedNotificationSettings(): Promise<AssertionNotificationSettings> {
  cachedSettings ??= await getAssertionNotificationSettings();
  return cachedSettings;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && STORAGE_KEYS.assertionNotifications in changes) cachedSettings = undefined;
});

async function showAssertionNotification(assertionId: string, count: number, exchangeId: string | undefined): Promise<void> {
  // Worker reiniciado no meio da janela: sem a última requisição na memória, usa o nome e a URL da asserção.
  const assertion = lastFailureByAssertion.has(assertionId) ? undefined : (await getTrafficAssertions()).find((item) => item.id === assertionId);
  const failure = lastFailureByAssertion.get(assertionId)
    ?? (assertion ? { name: assertion.name || assertion.match.url, method: '', url: assertion.match.url } : undefined);
  if (!failure) return;
  await waitForSavedLanguage();
  const request = `${failure.method} ${failure.url}`.trim();
  const message = count > 1 ? t('assertionNotify.notificationMessageMany', { count, request }) : t('assertionNotify.notificationMessageOne', { request });
  await showSystemNotification(buildAssertionNotificationId(assertionId, exchangeId, Date.now()), t('assertionNotify.notificationTitle', { name: failure.name }), message);
}

/** Fim de janela: as falhas agrupadas viram uma notificação por asserção. */
async function flushGroupedFailures(): Promise<void> {
  flushTimer = undefined;
  const settings = await getCachedNotificationSettings();
  const intervalMs = settings.minIntervalSeconds * 1000;
  const { due, state } = takeDueGroupedAssertionFailures(await getAssertionNotifyState(), Date.now(), intervalMs);
  if (due.length === 0) return;
  await saveAssertionNotifyState(state);
  if (!settings.enabled || !(await hasOptionalPermission('notifications'))) return;
  for (const item of due) await showAssertionNotification(item.assertionId, item.count, item.exchangeId);
}

function scheduleFlush(atMs: number): void {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    queue = queue.then(flushGroupedFailures).catch(() => undefined);
  }, Math.max(0, atMs - Date.now()) + 50);
}

async function processAssertionFailures(exchange: CapturedExchange, failing: Array<{ assertion: TrafficAssertion }>): Promise<void> {
  const settings = await getCachedNotificationSettings();
  if (!settings.enabled || !(await hasOptionalPermission('notifications'))) return;
  const intervalMs = settings.minIntervalSeconds * 1000;
  let state = await getAssertionNotifyState();
  const toShow: Array<{ assertionId: string; count: number }> = [];
  const now = Date.now();
  for (const { assertion } of failing) {
    lastFailureByAssertion.set(assertion.id, { name: assertion.name || assertion.match.url, method: exchange.request.method, url: exchange.request.url });
    const result = registerAssertionFailure(state, assertion.id, exchange.id, now, intervalMs);
    state = result.state;
    if (result.decision.action === 'notify') toShow.push({ assertionId: assertion.id, count: result.decision.count });
    else scheduleFlush(result.decision.flushAt);
  }
  await saveAssertionNotifyState(state);
  for (const item of toShow) await showAssertionNotification(item.assertionId, item.count, exchange.id);
}

/**
 * A troca gravada falhou em asserções: notifica as marcadas (com a opção global e a permissão).
 * Barato quando ninguém pediu notificação: só filtra a lista em memória.
 */
export function notifyAssertionFailures(exchange: CapturedExchange, results: AssertionResult[], assertions: TrafficAssertion[]): void {
  const failing = results
    .filter((result) => result.failedCount > 0)
    .map((result) => ({ assertion: assertions.find((assertion) => assertion.id === result.assertionId) }))
    .filter((item): item is { assertion: TrafficAssertion } => !!item.assertion?.notify);
  if (failing.length === 0) return;
  queue = queue.then(() => processAssertionFailures(exchange, failing)).catch(() => undefined);
}

// Clique na notificação: abre a Escuta na requisição (o painel já aberto só troca de área).
let isClickListenerAdded = false;
function addNotificationClickListener(): void {
  if (isClickListenerAdded || !chrome.notifications?.onClicked) return;
  isClickListenerAdded = true;
  chrome.notifications.onClicked.addListener((notificationId) => {
    const target = parseAssertionNotificationId(notificationId);
    if (!target) return;
    void chrome.notifications.clear(notificationId);
    void openPanelWithTarget({ view: 'listen', ...(target.exchangeId ? { exchange: target.exchangeId } : {}) });
  });
}

addNotificationClickListener();
watchOptionalPermissionChanges(({ permission, isGranted }) => {
  if (permission === 'notifications' && isGranted) addNotificationClickListener();
});
