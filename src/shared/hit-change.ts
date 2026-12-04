/**
 * "Antes × depois" de uma chamada alterada, para a comparação no Log. Os bodies são cortados:
 * o log fica no storage.session (limite de ~10 MB) e é regravado inteiro a cada entrada.
 */
import type { HitChange, HitLogEntry } from './types';

/** Caracteres guardados de cada body. */
export const HIT_BODY_LIMIT = 4000;
/** Só as entradas mais recentes guardam os bodies; as outras ficam com status e URL. */
export const HIT_ENTRIES_WITH_BODIES = 50;

function cutBody(body: string | undefined): { text?: string; isCut: boolean } {
  if (body === undefined) return { isCut: false };
  return body.length > HIT_BODY_LIMIT ? { text: body.slice(0, HIT_BODY_LIMIT), isCut: true } : { text: body, isCut: false };
}

export function buildHitChange(change: {
  originalStatus?: number;
  redirectedTo?: string;
  originalBody?: string;
  finalBody?: string;
}): HitChange {
  const original = cutBody(change.originalBody);
  const final = cutBody(change.finalBody);
  return {
    ...(change.originalStatus !== undefined ? { originalStatus: change.originalStatus } : {}),
    ...(change.redirectedTo ? { redirectedTo: change.redirectedTo } : {}),
    ...(original.text !== undefined ? { originalBody: original.text } : {}),
    ...(final.text !== undefined ? { finalBody: final.text } : {}),
    ...(original.isCut || final.isCut ? { isTruncated: true } : {}),
  };
}

/** Tira os bodies das entradas antigas (mantém as `HIT_ENTRIES_WITH_BODIES` mais recentes). */
export function dropOldHitBodies(entries: HitLogEntry[]): HitLogEntry[] {
  const firstWithBodies = Math.max(0, entries.length - HIT_ENTRIES_WITH_BODIES);
  return entries.map((entry, index) => {
    if (index >= firstWithBodies || !entry.change || (entry.change.originalBody === undefined && entry.change.finalBody === undefined)) {
      return entry;
    }
    const { originalBody: _original, finalBody: _final, ...rest } = entry.change;
    return { ...entry, change: rest };
  });
}

// ───────────────────────────── comparação por linha ─────────────────────────────

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

/** Acima disso a tabela da LCS fica pesada: mostra tudo como removido + adicionado. */
const DIFF_MAX_LINES = 600;

/** Diferença linha a linha (LCS). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return [...a.map((text) => ({ kind: 'removed' as const, text })), ...b.map((text) => ({ kind: 'added' as const, text }))];
  }
  const lengths: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      result.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      result.push({ kind: 'removed', text: a[i++] });
    } else {
      result.push({ kind: 'added', text: b[j++] });
    }
  }
  while (i < a.length) result.push({ kind: 'removed', text: a[i++] });
  while (j < b.length) result.push({ kind: 'added', text: b[j++] });
  return result;
}
