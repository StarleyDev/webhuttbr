/**
 * Partes da ação "Código JS" que o motor página (mundo MAIN) também usa. Sem i18n nem chrome.*:
 * o bundle do MAIN fica pequeno e não depende de APIs da extensão.
 */
import type { HeaderEntry } from './types';

/** Tempo máximo do código do usuário; depois disso a resposta segue como estava. */
export const SCRIPT_TIMEOUT_MS = 2000;

/** Headers que o código devolveu por cima dos da resposta (mesmo nome = troca). */
export function mergeScriptHeaders(headers: HeaderEntry[], scriptHeaders: HeaderEntry[] | undefined): HeaderEntry[] {
  if (!scriptHeaders?.length) return headers;
  const names = new Set(scriptHeaders.map((h) => h.name.toLowerCase()));
  return [...headers.filter((h) => !names.has(h.name.toLowerCase())), ...scriptHeaders.filter((h) => h.name.trim())];
}

/** Ação de body sem o código (vai assim para o mundo da página: o site não lê o código). */
export function hideScriptCode<T extends { type: string }>(action: T): T {
  return action.type === 'script' ? { ...action, code: '' } : action;
}
