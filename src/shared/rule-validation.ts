import { t } from './i18n';
import type { BodyAction, CurlRequest, HeaderEntry, JsonPatchOperation, Rule } from './types';

/** Lista os problemas que impedem salvar a regra (vazia = válida). */
export function getRuleValidationErrors(rule: Rule): string[] {
  const errors: string[] = [];
  if (!rule.name.trim()) errors.push(t('validation.nameRequired'));
  if (!rule.match.url.trim()) errors.push(t('validation.urlRequired'));

  if (rule.match.matchType === 'regex') {
    try {
      new RegExp(rule.match.url);
    } catch (error) {
      errors.push(t('validation.urlRegexInvalid', { error: (error as Error).message }));
    }
  }

  const status = rule.response.status;
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) {
    errors.push(t('validation.statusRange'));
  }
  if (rule.delayMs < 0 || rule.delayMs > 120_000) errors.push(t('validation.delayRange'));

  if (rule.response.headers.some((h) => h.name.trim() && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(h.name.trim()))) {
    errors.push(t('validation.headerNameInvalid'));
  }

  const body = rule.response.body;
  if (body.type === 'regex') {
    try {
      new RegExp(body.pattern, body.flags);
    } catch (error) {
      errors.push(t('validation.bodyRegexInvalid', { error: (error as Error).message }));
    }
  }
  if (body.type === 'jsonPatch') {
    if (body.operations.length === 0) {
      errors.push(t('validation.jsonPatchRequired'));
    }
  }
  if (rule.scope.type === 'tab' && rule.scope.tabId < 0 && rule.enabled) {
    errors.push(t('validation.tabClosed'));
  }
  return errors;
}

// ───────────────────────────── importação de JSON ─────────────────────────────

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function convertToHeaderEntries(value: unknown): HeaderEntry[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter((h): h is HeaderEntry => isRecord(h) && isString(h.name) && isString(h.value));
  return entries.length === value.length ? entries.map((h) => ({ name: h.name, value: h.value })) : undefined;
}

function convertToBodyAction(value: unknown): BodyAction | undefined {
  if (value === undefined) return { type: 'none' };
  if (!isRecord(value)) return undefined;
  switch (value.type) {
    case 'none':
      return { type: 'none' };
    case 'replace':
      return isString(value.content) ? { type: 'replace', content: value.content } : undefined;
    case 'regex':
      return isString(value.pattern) && isString(value.replacement)
        ? { type: 'regex', pattern: value.pattern, flags: isString(value.flags) ? value.flags : 'g', replacement: value.replacement }
        : undefined;
    case 'jsonPatch': {
      if (!Array.isArray(value.operations)) return undefined;
      const operations = value.operations.filter((op): op is JsonPatchOperation =>
        isRecord(op) && (op.op === 'set' || op.op === 'remove') && isString(op.path) && (op.value === undefined || isString(op.value)));
      return operations.length === value.operations.length ? { type: 'jsonPatch', operations } : undefined;
    }
    default:
      return undefined;
  }
}

function convertToCurlRequest(value: unknown): CurlRequest | undefined {
  if (!isRecord(value) || !isString(value.url) || !isString(value.method)) return undefined;
  const headers = convertToHeaderEntries(value.headers);
  if (!headers) return undefined;
  return { url: value.url, method: value.method, headers, ...(isString(value.body) ? { body: value.body } : {}) };
}

/**
 * Converte uma regra lida de um JSON importado. Devolve undefined se faltar um campo que os
 * motores usam: uma regra malformada aplicada pelo motor página quebraria o fetch dos sites.
 * Campos opcionais ausentes recebem o padrão de uma regra nova.
 */
export function convertImportedDataToRule(data: unknown): Rule | undefined {
  if (!isRecord(data) || !isRecord(data.match) || !isRecord(data.response)) return undefined;
  const { match, response } = data;
  if (!isString(match.url)) return undefined;
  const matchType = match.matchType ?? 'contains';
  if (matchType !== 'contains' && matchType !== 'equals' && matchType !== 'wildcard' && matchType !== 'regex') return undefined;
  const methods = match.methods ?? [];
  if (!Array.isArray(methods) || !methods.every(isString)) return undefined;

  const headers = convertToHeaderEntries(response.headers);
  const body = convertToBodyAction(response.body);
  if (!headers || !body) return undefined;
  if (response.status !== undefined && typeof response.status !== 'number') return undefined;

  const engine = data.engine ?? 'page';
  const mode = data.mode ?? 'modify';
  if ((engine !== 'page' && engine !== 'cdp') || (mode !== 'modify' && mode !== 'mock')) return undefined;
  const delayMs = data.delayMs ?? 0;
  if (typeof delayMs !== 'number') return undefined;

  const scope = isRecord(data.scope) && data.scope.type === 'tab'
    ? { type: 'tab' as const, tabId: -1, ...(isString(data.scope.tabTitle) ? { tabTitle: data.scope.tabTitle } : {}) }
    : { type: 'global' as const };
  const now = Date.now();
  const rule: Rule = {
    id: crypto.randomUUID(),
    name: isString(data.name) && data.name.trim() ? data.name : t('rule.importedName'),
    // Regra de aba chega desvinculada (o id de aba de outro navegador não vale aqui).
    enabled: scope.type === 'tab' ? false : data.enabled !== false,
    ...(isString(data.groupId) ? { groupId: data.groupId } : {}),
    scope,
    engine,
    match: { url: match.url, matchType, methods: methods.map((m) => m.toUpperCase()) },
    mode,
    response: { ...(response.status !== undefined ? { status: response.status } : {}), headers, body },
    delayMs,
    ...(convertToCurlRequest(data.curl) ? { curl: convertToCurlRequest(data.curl) } : {}),
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : now,
    updatedAt: now,
  };
  return getRuleValidationErrors(rule).length === 0 ? rule : undefined;
}
