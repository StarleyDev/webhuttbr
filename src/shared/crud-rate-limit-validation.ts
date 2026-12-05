/**
 * Validação, importação e limpeza dos campos `crud` (mock com memória) e `rateLimit` (429) da regra.
 * Fica fora de crud-mock.ts/rate-limit.ts para a lógica pura não puxar o i18n.
 */
import { getCrudIdField, normalizeCrudBasePath, parseCrudSeed } from './crud-mock';
import { t } from './i18n';
import { RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MAX_SECONDS } from './rate-limit';
import type { CrudResource, Rule, RuleRateLimit } from './types';

const CRUD_ID_FIELD_PATTERN = /^[A-Za-z_$][\w$-]*$/;

function isInteger(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Problemas do mock com memória (vazio = válido ou ausente). */
export function getCrudErrors(rule: Rule): string[] {
  const crud = rule.crud;
  if (!crud) return [];
  const errors: string[] = [];
  if (rule.mode !== 'mock') errors.push(t('validation.crudOnlyMock'));
  if (normalizeCrudBasePath(crud.basePath) === '') errors.push(t('validation.crudBasePathRequired'));
  if (!CRUD_ID_FIELD_PATTERN.test(getCrudIdField(crud))) errors.push(t('validation.crudIdFieldInvalid'));
  if (!parseCrudSeed(crud.seed)) errors.push(t('validation.crudSeedInvalid'));
  if (rule.sequence?.steps.length) errors.push(t('validation.crudWithSequence'));
  return errors;
}

/** Problemas do limite de chamadas (vazio = válido ou ausente). */
export function getRateLimitErrors(rule: Rule): string[] {
  const limit = rule.rateLimit;
  if (!limit) return [];
  const errors: string[] = [];
  if (rule.mode === 'stream') errors.push(t('validation.rateLimitStream'));
  if (!isInteger(limit.maxRequests, 1, RATE_LIMIT_MAX_REQUESTS)) errors.push(t('validation.rateLimitMaxRange', { max: RATE_LIMIT_MAX_REQUESTS }));
  if (!isInteger(limit.windowSeconds, 1, RATE_LIMIT_WINDOW_MAX_SECONDS)) {
    errors.push(t('validation.rateLimitWindowRange', { max: RATE_LIMIT_WINDOW_MAX_SECONDS }));
  }
  if (limit.retryAfterSeconds !== undefined && !isInteger(limit.retryAfterSeconds, 0, RATE_LIMIT_WINDOW_MAX_SECONDS)) {
    errors.push(t('validation.rateLimitRetryAfterRange', { max: RATE_LIMIT_WINDOW_MAX_SECONDS }));
  }
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Importação: undefined = ausente; null = malformado (a regra é recusada). */
export function convertToCrudResource(value: unknown): CrudResource | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.basePath !== 'string') return null;
  if ((value.idField !== undefined && typeof value.idField !== 'string')
    || (value.idType !== undefined && value.idType !== 'number' && value.idType !== 'uuid')
    || (value.seed !== undefined && typeof value.seed !== 'string')) return null;
  return {
    basePath: value.basePath.trim(),
    ...(typeof value.idField === 'string' && value.idField.trim() ? { idField: value.idField.trim() } : {}),
    ...(value.idType === 'uuid' ? { idType: 'uuid' as const } : {}),
    seed: typeof value.seed === 'string' ? value.seed : '[]',
  };
}

/** Importação: undefined = ausente; null = malformado (a regra é recusada). */
export function convertToRuleRateLimit(value: unknown): RuleRateLimit | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.maxRequests !== 'number' || typeof value.windowSeconds !== 'number') return null;
  if ((value.retryAfterSeconds !== undefined && typeof value.retryAfterSeconds !== 'number')
    || (value.body !== undefined && typeof value.body !== 'string')
    || (value.isPerOrigin !== undefined && typeof value.isPerOrigin !== 'boolean')) return null;
  return {
    maxRequests: value.maxRequests,
    windowSeconds: value.windowSeconds,
    ...(typeof value.retryAfterSeconds === 'number' ? { retryAfterSeconds: value.retryAfterSeconds } : {}),
    ...(typeof value.body === 'string' && value.body ? { body: value.body } : {}),
    ...(value.isPerOrigin === true ? { isPerOrigin: true } : {}),
  };
}

/** Limpeza antes de salvar: CRUD só no mock, limite fora do stream, campos opcionais vazios saem. */
export function trimCrudAndRateLimit(rule: Rule): void {
  if (rule.mode !== 'mock') delete rule.crud;
  else if (rule.crud) {
    rule.crud.basePath = rule.crud.basePath.trim();
    if (!rule.crud.idField?.trim() || rule.crud.idField.trim() === 'id') delete rule.crud.idField;
    else rule.crud.idField = rule.crud.idField.trim();
    if (rule.crud.idType !== 'uuid') delete rule.crud.idType;
  }
  if (rule.mode === 'stream') delete rule.rateLimit;
  else if (rule.rateLimit) {
    if (!rule.rateLimit.body) delete rule.rateLimit.body;
    if (!rule.rateLimit.isPerOrigin) delete rule.rateLimit.isPerOrigin;
    if (rule.rateLimit.retryAfterSeconds === undefined || Number.isNaN(rule.rateLimit.retryAfterSeconds)) delete rule.rateLimit.retryAfterSeconds;
  }
}
