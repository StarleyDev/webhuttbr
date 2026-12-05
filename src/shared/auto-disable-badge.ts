/**
 * Selo "⏱ 12 min" do "ligar por X minutos" (lista de regras, grupos, popup, modo caos). O selo se
 * atualiza sozinho: lê os prazos do storage, segue as mudanças e conta o tempo enquanto houver
 * algum prazo. Elementos guardados em cache (linhas da lista) voltam certos no próximo tique.
 */
import { type AutoDisableTarget, type AutoDisableTimers, createEmptyAutoDisableTimers, formatAutoDisableRemaining, getAutoDisableExpiry, getAutoDisableTimers } from './auto-disable';
import { createElement } from './dom';
import { t } from './i18n';
import { STORAGE_KEYS } from './storage';

const BADGE_CLASS = 'auto-disable-badge';
const TICK_MS = 5000;

let timers: AutoDisableTimers = createEmptyAutoDisableTimers();
let isWatching = false;
let tickTimer: ReturnType<typeof setInterval> | undefined;
const changeListeners = new Set<(timers: AutoDisableTimers) => void>();

function getBadgeTarget(element: HTMLElement): AutoDisableTarget | undefined {
  const kind = element.dataset.autoDisableKind;
  const id = element.dataset.autoDisableId ?? '';
  if (kind === 'chaos') return { kind: 'chaos' };
  if (kind === 'rule' || kind === 'group') return { kind, id };
  return undefined;
}

function updateBadge(element: HTMLElement, now: number): void {
  const target = getBadgeTarget(element);
  const expiresAt = target ? getAutoDisableExpiry(timers, target) : undefined;
  if (expiresAt === undefined) {
    element.hidden = true;
    element.textContent = '';
    return;
  }
  const remaining = formatAutoDisableRemaining(expiresAt, now);
  element.hidden = false;
  element.textContent = `⏱ ${remaining}`;
  element.title = t('autoDisable.badgeTitle', { remaining });
}

/** Redesenha todos os selos na tela. */
export function updateAutoDisableBadges(root: ParentNode = document): void {
  const now = Date.now();
  root.querySelectorAll<HTMLElement>(`.${BADGE_CLASS}`).forEach((element) => updateBadge(element, now));
}

function hasAnyTimer(): boolean {
  return Object.keys(timers.rules).length > 0 || Object.keys(timers.groups).length > 0 || timers.chaos !== undefined;
}

function setTimers(next: AutoDisableTimers): void {
  timers = next;
  updateAutoDisableBadges();
  if (hasAnyTimer() && tickTimer === undefined) tickTimer = setInterval(() => updateAutoDisableBadges(), TICK_MS);
  if (!hasAnyTimer() && tickTimer !== undefined) {
    clearInterval(tickTimer);
    tickTimer = undefined;
  }
  for (const listener of changeListeners) listener(timers);
}

/** Começa a seguir os prazos (uma vez por página). */
export function watchAutoDisableTimers(): void {
  if (isWatching) return;
  isWatching = true;
  void getAutoDisableTimers().then(setTimers);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.autoDisableTimers in changes) void getAutoDisableTimers().then(setTimers);
  });
}

/** Prazos atuais (já lidos por watchAutoDisableTimers). */
export function getCurrentAutoDisableTimers(): AutoDisableTimers {
  return timers;
}

/** Avisa quando os prazos mudam (ex.: o menu "Ligar por…" mostra "Cancelar tempo"). */
export function addAutoDisableTimersListener(listener: (timers: AutoDisableTimers) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Selo do alvo (escondido sem prazo). */
export function createAutoDisableBadge(target: AutoDisableTarget): HTMLElement {
  watchAutoDisableTimers();
  const badge = createElement('span', {
    class: `badge ${BADGE_CLASS}`,
    'data-auto-disable-kind': target.kind,
    ...(target.kind === 'chaos' ? {} : { 'data-auto-disable-id': target.id }),
  });
  updateBadge(badge, Date.now());
  return badge;
}
