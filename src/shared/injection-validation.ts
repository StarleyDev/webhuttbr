/**
 * Validação e importação das injeções de JS/CSS (textos de erro no idioma da interface).
 * Separado de injections.ts para o service worker não levar os dicionários.
 */
import { t } from './i18n';
import { INJECTION_CODE_MAX_LENGTH, isInjectionKind, isInjectionRunAt } from './injections';
import { isUrlMatchType } from './match';
import type { PageInjection } from './types';

/** Lista os problemas que impedem salvar a injeção (vazia = válida). */
export function getInjectionValidationErrors(injection: PageInjection): string[] {
  const errors: string[] = [];
  if (!injection.name.trim()) errors.push(t('validation.nameRequired'));
  if (!injection.match.url.trim()) errors.push(t('validation.urlRequired'));
  if (injection.match.matchType === 'regex') {
    try {
      new RegExp(injection.match.url);
    } catch (error) {
      errors.push(t('validation.urlRegexInvalid', { error: (error as Error).message }));
    }
  }
  if (!injection.code.trim()) errors.push(t('injection.codeRequired'));
  if (injection.code.length > INJECTION_CODE_MAX_LENGTH) errors.push(t('injection.codeTooLong', { max: INJECTION_CODE_MAX_LENGTH }));
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Converte uma injeção lida de um JSON importado, campo a campo. Devolve undefined se faltar algo
 * ou se não passar na validação. Ganha id novo; `groupId` volta como veio (quem importa remapeia).
 */
export function convertImportedDataToInjection(data: unknown): PageInjection | undefined {
  if (!isRecord(data) || !isRecord(data.match) || !isString(data.match.url) || !isString(data.code)) return undefined;
  const matchType = data.match.matchType ?? 'contains';
  const runAt = data.runAt ?? 'document_idle';
  if (!isUrlMatchType(matchType) || !isInjectionKind(data.kind) || !isInjectionRunAt(runAt)) return undefined;
  const now = Date.now();
  const injection: PageInjection = {
    id: crypto.randomUUID(),
    name: isString(data.name) && data.name.trim() ? data.name.trim() : t('injection.importedName'),
    enabled: data.enabled !== false,
    ...(isString(data.groupId) ? { groupId: data.groupId } : {}),
    match: { url: data.match.url.trim(), matchType },
    kind: data.kind,
    code: data.code,
    runAt,
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : now,
    updatedAt: now,
  };
  return getInjectionValidationErrors(injection).length === 0 ? injection : undefined;
}

