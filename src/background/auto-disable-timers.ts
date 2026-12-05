/**
 * "Ligar por X minutos" no service worker: no fim do prazo desliga a regra, o grupo ou o modo caos
 * e avisa (toast no painel aberto; notificação do sistema, se permitida).
 *
 * O prazo é acordado por chrome.alarms (permissão opcional `alarms`, concedida sem pergunta no
 * clique que liga o tempo): funciona com o service worker dormindo. Sem ela, um setTimeout cobre
 * enquanto o worker está acordado e, ao acordar por qualquer evento, o que venceu é desligado.
 */
import {
  type AutoDisableTarget, getAutoDisableTimers, getExpiredAutoDisableTargets, getNextAutoDisableExpiry, removeStaleAutoDisableTimers,
  setAutoDisableExpiry, updateAutoDisableTimers,
} from '../shared/auto-disable';
import { getChaosConfig, turnOffChaos } from '../shared/chaos';
import { t } from '../shared/i18n';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { STORAGE_KEYS, getGroups, getRules, updateGroups, updateRules } from '../shared/storage';
import type { RuntimeMessage } from '../shared/types';
import { waitForSavedLanguage } from './service-worker-language';
import { showSystemNotification } from './system-notification';

export const AUTO_DISABLE_ALARM_NAME = 'webhutt-auto-disable';
/** setTimeout aceita no máximo ~24,8 dias; prazos maiores são reavaliados nesse limite. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
let syncQueue: Promise<void> = Promise.resolve();

/** Desliga os alvos vencidos e devolve os nomes (para o aviso). */
async function turnOffExpiredTargets(targets: AutoDisableTarget[]): Promise<string[]> {
  const ruleIds = new Set(targets.filter((target) => target.kind === 'rule').map((target) => (target as { id: string }).id));
  const groupIds = new Set(targets.filter((target) => target.kind === 'group').map((target) => (target as { id: string }).id));
  const names: string[] = [];
  if (ruleIds.size > 0) {
    const rules = await updateRules((current) => current.map((rule) => (ruleIds.has(rule.id) && rule.enabled ? { ...rule, enabled: false } : rule)));
    names.push(...rules.filter((rule) => ruleIds.has(rule.id)).map((rule) => rule.name));
  }
  if (groupIds.size > 0) {
    const groups = await updateGroups((current) => current.map((group) => (groupIds.has(group.id) && group.enabled ? { ...group, enabled: false } : group)));
    names.push(...groups.filter((group) => groupIds.has(group.id)).map((group) => group.name));
  }
  if (targets.some((target) => target.kind === 'chaos')) {
    await turnOffChaos();
    await waitForSavedLanguage();
    names.push(t('chaos.title'));
  }
  return names;
}

/** Avisa o painel (toast) e, com a permissão, o sistema. */
async function announceTurnedOff(names: string[]): Promise<void> {
  if (names.length === 0) return;
  const message: RuntimeMessage = { type: 'autoDisableTimersFired', names };
  await chrome.runtime.sendMessage(message).catch(() => undefined);
  if (!(await hasOptionalPermission('notifications'))) return;
  await waitForSavedLanguage();
  await showSystemNotification(`webhutt-auto-disable|${Date.now()}`, t('autoDisable.notificationTitle'), t('autoDisable.notificationMessage', { names: names.join(', ') }));
}

/** Agenda o próximo prazo (alarme, se permitido, e setTimeout de reserva). */
async function scheduleNextExpiry(nextAt: number | undefined): Promise<void> {
  if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
  fallbackTimer = undefined;
  const hasAlarms = await hasOptionalPermission('alarms') && !!chrome.alarms;
  if (nextAt === undefined) {
    if (hasAlarms) await chrome.alarms.clear(AUTO_DISABLE_ALARM_NAME).catch(() => undefined);
    return;
  }
  if (hasAlarms) await chrome.alarms.create(AUTO_DISABLE_ALARM_NAME, { when: Math.max(nextAt, Date.now() + 100) }).catch(() => undefined);
  fallbackTimer = setTimeout(() => void syncAutoDisableTimers(), Math.min(MAX_TIMEOUT_MS, Math.max(0, nextAt - Date.now()) + 50));
}

async function runAutoDisableSync(): Promise<void> {
  const now = Date.now();
  const timers = await getAutoDisableTimers();
  // Nenhum prazo: nada a ler (é o caso comum, a cada regra salva).
  if (getNextAutoDisableExpiry(timers) === undefined) {
    await scheduleNextExpiry(undefined);
    return;
  }
  const expired = getExpiredAutoDisableTargets(timers, now);
  const names = expired.length ? await turnOffExpiredTargets(expired) : [];
  // Tira os vencidos e os de alvos já desligados à mão ou apagados.
  const [rules, groups, chaos] = await Promise.all([getRules(), getGroups(), getChaosConfig()]);
  const next = await updateAutoDisableTimers((current) => {
    let cleaned = current;
    for (const target of expired) cleaned = setAutoDisableExpiry(cleaned, target, undefined);
    return removeStaleAutoDisableTimers(
      cleaned,
      new Set(rules.filter((rule) => rule.enabled).map((rule) => rule.id)),
      new Set(groups.filter((group) => group.enabled).map((group) => group.id)),
      chaos.enabled,
    );
  });
  await scheduleNextExpiry(getNextAutoDisableExpiry(next));
  await announceTurnedOff(names);
}

/** Desliga o que venceu e agenda o próximo prazo. Chamadas em fila, uma por vez. */
export function syncAutoDisableTimers(): Promise<void> {
  syncQueue = syncQueue.then(runAutoDisableSync).catch((error) => console.warn('[WebHuttBr] tempo de desligar:', error));
  return syncQueue;
}

/** Alarme: registrado no topo quando a API existe (permissão já concedida) ou assim que for concedida. */
let isAlarmListenerAdded = false;
function addAlarmListener(): void {
  if (isAlarmListenerAdded || !chrome.alarms?.onAlarm) return;
  isAlarmListenerAdded = true;
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === AUTO_DISABLE_ALARM_NAME) void syncAutoDisableTimers();
  });
}

addAlarmListener();
watchOptionalPermissionChanges(({ permission, isGranted }) => {
  if (permission !== 'alarms' || !isGranted) return;
  addAlarmListener();
  void syncAutoDisableTimers();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (STORAGE_KEYS.autoDisableTimers in changes || STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes
    || STORAGE_KEYS.chaosConfig in changes) {
    void syncAutoDisableTimers();
  }
});

// Subida do worker (inclusive acordado pelo alarme ou por outro evento): o que venceu dormindo desliga já.
void syncAutoDisableTimers();
