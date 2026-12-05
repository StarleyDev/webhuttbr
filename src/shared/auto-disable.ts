/**
 * "Ligar por X minutos": regra, grupo ou modo caos que desliga sozinho. Os prazos ficam numa chave
 * própria (`STORAGE_KEYS.autoDisableTimers`), fora da regra: o rascunho do editor e a exportação
 * não levam o prazo, e o salvamento automático não o apaga. Quem desliga é o service worker
 * (auto-disable-timers.ts), com chrome.alarms quando permitido e um setTimeout de reserva.
 */
import { STORAGE_KEYS } from './storage';

/** Prazo (epoch ms) de cada alvo ligado com tempo. */
export interface AutoDisableTimers {
  rules: Record<string, number>;
  groups: Record<string, number>;
  /** Modo caos. */
  chaos?: number;
}

export type AutoDisableTarget = { kind: 'rule'; id: string } | { kind: 'group'; id: string } | { kind: 'chaos' };

/** Atalhos do menu "Ligar por…" (minutos). */
export const AUTO_DISABLE_PRESET_MINUTES = [5, 15, 30, 60] as const;
/** Limite do "Personalizado" (24 h). */
export const AUTO_DISABLE_MAX_MINUTES = 24 * 60;

export function createEmptyAutoDisableTimers(): AutoDisableTimers {
  return { rules: {}, groups: {} };
}

export function sanitizeAutoDisableTimers(value: unknown): AutoDisableTimers {
  const data = (value && typeof value === 'object' ? value : {}) as Partial<AutoDisableTimers>;
  const sanitizeMap = (map: unknown) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {})
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])));
  return {
    rules: sanitizeMap(data.rules),
    groups: sanitizeMap(data.groups),
    ...(typeof data.chaos === 'number' && Number.isFinite(data.chaos) ? { chaos: data.chaos } : {}),
  };
}

export function getAutoDisableExpiry(timers: AutoDisableTimers, target: AutoDisableTarget): number | undefined {
  if (target.kind === 'chaos') return timers.chaos;
  return target.kind === 'rule' ? timers.rules[target.id] : timers.groups[target.id];
}

/** Grava (ou tira, com `expiresAt` undefined) o prazo do alvo. Não altera o objeto recebido. */
export function setAutoDisableExpiry(timers: AutoDisableTimers, target: AutoDisableTarget, expiresAt: number | undefined): AutoDisableTimers {
  if (target.kind === 'chaos') {
    const { chaos: _old, ...rest } = timers;
    return expiresAt === undefined ? rest : { ...rest, chaos: expiresAt };
  }
  const key = target.kind === 'rule' ? 'rules' : 'groups';
  const map = { ...timers[key] };
  if (expiresAt === undefined) delete map[target.id];
  else map[target.id] = expiresAt;
  return { ...timers, [key]: map };
}

/** Alvos com prazo vencido em `now`. */
export function getExpiredAutoDisableTargets(timers: AutoDisableTimers, now: number): AutoDisableTarget[] {
  return [
    ...Object.entries(timers.rules).filter(([, at]) => at <= now).map(([id]) => ({ kind: 'rule', id }) as const),
    ...Object.entries(timers.groups).filter(([, at]) => at <= now).map(([id]) => ({ kind: 'group', id }) as const),
    ...(timers.chaos !== undefined && timers.chaos <= now ? [{ kind: 'chaos' } as const] : []),
  ];
}

/** Próximo prazo a vencer (undefined = nenhum). */
export function getNextAutoDisableExpiry(timers: AutoDisableTimers): number | undefined {
  const all = [...Object.values(timers.rules), ...Object.values(timers.groups), ...(timers.chaos !== undefined ? [timers.chaos] : [])];
  return all.length ? Math.min(...all) : undefined;
}

/**
 * Tira os prazos de alvos que não existem mais ou já foram desligados à mão (o tempo não vale
 * para a próxima vez que forem ligados).
 */
export function removeStaleAutoDisableTimers(
  timers: AutoDisableTimers,
  enabledRuleIds: ReadonlySet<string>,
  enabledGroupIds: ReadonlySet<string>,
  isChaosEnabled: boolean,
): AutoDisableTimers {
  const keep = (map: Record<string, number>, ids: ReadonlySet<string>) => Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
  return {
    rules: keep(timers.rules, enabledRuleIds),
    groups: keep(timers.groups, enabledGroupIds),
    ...(timers.chaos !== undefined && isChaosEnabled ? { chaos: timers.chaos } : {}),
  };
}

export function isSameAutoDisableTimers(a: AutoDisableTimers, b: AutoDisableTimers): boolean {
  const same = (x: Record<string, number>, y: Record<string, number>) =>
    Object.keys(x).length === Object.keys(y).length && Object.entries(x).every(([id, at]) => y[id] === at);
  return same(a.rules, b.rules) && same(a.groups, b.groups) && a.chaos === b.chaos;
}

/** Tempo restante para o selo: "12 min", "45 s" (arredonda minutos para cima). */
export function formatAutoDisableRemaining(expiresAt: number, now: number): string {
  const remainingMs = Math.max(0, expiresAt - now);
  if (remainingMs < 60_000) return `${Math.ceil(remainingMs / 1000)} s`;
  const minutes = Math.ceil(remainingMs / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** Minutos digitados no "Personalizado": inteiro de 1 a 24 h. undefined = inválido. */
export function parseAutoDisableMinutes(text: string): number | undefined {
  const value = Number(text.trim().replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0 || value > AUTO_DISABLE_MAX_MINUTES) return undefined;
  return Math.max(1, Math.round(value));
}

// ───────────────────────────── storage ─────────────────────────────

export async function getAutoDisableTimers(): Promise<AutoDisableTimers> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.autoDisableTimers);
  return sanitizeAutoDisableTimers(data[STORAGE_KEYS.autoDisableTimers]);
}

const AUTO_DISABLE_LOCK = 'webhutt.autoDisableTimers';

/** Lê, altera e grava os prazos sob a trava (painel, popup e service worker gravam). */
export async function updateAutoDisableTimers(change: (timers: AutoDisableTimers) => AutoDisableTimers): Promise<AutoDisableTimers> {
  let next = createEmptyAutoDisableTimers();
  await navigator.locks.request(AUTO_DISABLE_LOCK, async () => {
    const current = await getAutoDisableTimers();
    next = change(current);
    if (!isSameAutoDisableTimers(current, next)) await chrome.storage.local.set({ [STORAGE_KEYS.autoDisableTimers]: next });
  });
  return next;
}
