/**
 * Importa regras exportadas do Requestly (Share → Download, arquivo JSON). Versões suportadas:
 * o formato atual de regras (`objectType: "rule"`, `ruleType`, `pairs[]`, versão 2 dos pares de
 * Headers com `modifications.Request/Response`) e o antigo (pares de Headers com `target`).
 * Aceita a lista solta, `{ data: [...] }` ou `{ rules, groups }`.
 *
 * Mapeamento:
 * - Redirect → alteração de requisição "redirecionar" (curinga e regex mantêm $1, $2…);
 * - Modify Headers → headers da requisição (set/remove) e da resposta (set);
 * - Modify Response (estático) → body e status; "serve without request" vira mock;
 * - Modify Request Body (estático) → body da requisição;
 * - Query Param → query da requisição (set/remove);
 * - Delay → atraso; Cancel → falha de rede `blocked`; User-Agent → `request.userAgent`.
 * Grupos do Requestly viram grupos (desligados); o resto vai para um grupo novo desligado.
 */
import type { HeaderEntry, NameValueOperation, Rule } from '../types';
import {
  addValidatedRule, convertWildcardToCapturingRegex, createImportedGroup, createImportedRule, escapeRegex, getString,
  isRecord, stripRegexLiteral, type ExternalImportResult, type ImportSkippedItem, type UnknownRecord,
} from './import-result';

function getRequestlyRecords(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (!isRecord(data)) return undefined;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.rules)) return [...data.rules, ...(Array.isArray(data.groups) ? data.groups : [])];
  return undefined;
}

function isRequestlyRule(record: unknown): record is UnknownRecord {
  return isRecord(record) && typeof record.ruleType === 'string' && Array.isArray(record.pairs)
    && (record.objectType === undefined || record.objectType === 'rule');
}

function isRequestlyGroup(record: unknown): record is UnknownRecord {
  return isRecord(record) && record.objectType === 'group' && typeof record.id === 'string';
}

export function isRequestlyExport(data: unknown): boolean {
  const records = getRequestlyRecords(data);
  return !!records && records.length > 0 && records.some(isRequestlyRule);
}

const URL_PREFIX = '^[a-z][a-z0-9+.-]*://';

/** Casamento da regra a partir do `source` do Requestly (chave Url/host/path + operador). */
function convertRequestlySource(source: unknown, forRedirect: boolean): Pick<Rule['match'], 'url' | 'matchType'> | undefined {
  if (!isRecord(source)) return undefined;
  const key = getString(source.key, 'Url').toLowerCase();
  const operator = getString(source.operator, 'Contains');
  const value = getString(source.value).trim();
  if (!value) return undefined;
  if (key === 'host') {
    switch (operator) {
      case 'Equals': return { url: `${URL_PREFIX}${escapeRegex(value)}(?::\\d+)?(?:[/?#]|$)`, matchType: 'regex' };
      case 'Contains': return { url: `${URL_PREFIX}[^/?#]*${escapeRegex(value)}`, matchType: 'regex' };
      case 'Wildcard_Matches': return { url: `${URL_PREFIX}${convertWildcardToCapturingRegex(value)}(?::\\d+)?(?:[/?#].*)?$`, matchType: 'regex' };
      default: return { url: stripRegexLiteral(value), matchType: 'regex' };
    }
  }
  if (key === 'path') {
    switch (operator) {
      case 'Equals': return { url: `${URL_PREFIX}[^/?#]*${escapeRegex(value)}(?:[?#]|$)`, matchType: 'regex' };
      case 'Contains': return { url: value, matchType: 'contains' };
      case 'Wildcard_Matches': return { url: `${URL_PREFIX}[^/?#]*${convertWildcardToCapturingRegex(value)}(?:[?#].*)?$`, matchType: 'regex' };
      default: return { url: stripRegexLiteral(value), matchType: 'regex' };
    }
  }
  switch (operator) {
    case 'Equals': return { url: value, matchType: 'equals' };
    case 'Contains': return { url: value, matchType: 'contains' };
    case 'Wildcard_Matches': return { url: `^${convertWildcardToCapturingRegex(value)}$`, matchType: 'regex' };
    default: {
      const pattern = stripRegexLiteral(value);
      // O Requestly troca a URL inteira pelo destino; o motor troca só o trecho que casou.
      return { url: forRedirect ? `^[\\s\\S]*?(?:${pattern})[\\s\\S]*$` : pattern, matchType: 'regex' };
    }
  }
}

/** Filtros do `source` (método, operação GraphQL); o que não tem equivalente vira aviso. */
function applyRequestlyFilters(source: UnknownRecord, rule: Rule, ruleName: string, skipped: ImportSkippedItem[]): void {
  const filters = Array.isArray(source.filters) ? source.filters : isRecord(source.filters) ? [source.filters] : [];
  for (const filter of filters) {
    if (!isRecord(filter)) continue;
    const methods = Array.isArray(filter.requestMethod) ? filter.requestMethod.map((m) => getString(m).toUpperCase()).filter(Boolean) : [];
    if (methods.length) rule.match.methods = methods;
    const payload = filter.requestPayload;
    if (isRecord(payload) && getString(payload.key) === 'operationName' && getString(payload.value)) {
      rule.match.graphqlOperation = getString(payload.value);
    } else if (isRecord(payload) && getString(payload.key)) {
      rule.match.bodyContains = getString(payload.value) || undefined;
      if (!rule.match.bodyContains) delete rule.match.bodyContains;
    }
    const ignored = ['pageUrl', 'resourceType', 'pageDomains'].filter((name) => {
      const value = filter[name];
      return Array.isArray(value) ? value.length > 0 : isRecord(value) ? !!getString(value.value) : !!value;
    });
    if (ignored.length) skipped.push({ name: ruleName, reason: 'pageFilter', detail: ignored.join(', ') });
  }
}

interface HeaderModification {
  target: 'request' | 'response';
  type: string;
  header: string;
  value: string;
}

/** Pares de Headers nas duas versões: `modifications.Request/Response` (v2) ou `target` (v1). */
function getHeaderModifications(pair: UnknownRecord): HeaderModification[] {
  const result: HeaderModification[] = [];
  const read = (list: unknown, target: HeaderModification['target']) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!isRecord(item)) continue;
      result.push({ target, type: getString(item.type, 'Add'), header: getString(item.header).trim(), value: getString(item.value) });
    }
  };
  if (isRecord(pair.modifications)) {
    read(pair.modifications.Request ?? pair.modifications.request, 'request');
    read(pair.modifications.Response ?? pair.modifications.response, 'response');
  } else if (typeof pair.header === 'string') {
    read([pair], getString(pair.target).toLowerCase() === 'response' ? 'response' : 'request');
  }
  return result;
}

function upsertResponseHeader(headers: HeaderEntry[], name: string, value: string): void {
  const index = headers.findIndex((h) => h.name.toLowerCase() === name.toLowerCase());
  if (index >= 0) headers[index] = { name, value };
  else headers.push({ name, value });
}

function upsertOperation(operations: NameValueOperation[], operation: NameValueOperation): void {
  const index = operations.findIndex((op) => op.name.toLowerCase() === operation.name.toLowerCase());
  if (index >= 0) operations[index] = operation;
  else operations.push(operation);
}

/**
 * Aplica um par do Requestly na regra. Devolve false quando o par inteiro não tem equivalente
 * (o motivo já foi para `skipped`).
 */
function applyRequestlyPair(ruleType: string, pair: UnknownRecord, rule: Rule, ruleName: string, skipped: ImportSkippedItem[]): boolean {
  const request = rule.request!;
  switch (ruleType) {
    case 'Redirect': {
      const destinationType = getString(pair.destinationType, 'url');
      if (destinationType !== 'url') {
        skipped.push({ name: ruleName, reason: 'redirectToFile', detail: destinationType });
        return false;
      }
      request.redirectUrl = getString(pair.destination).trim();
      return true;
    }
    case 'Headers': {
      let applied = 0;
      for (const modification of getHeaderModifications(pair)) {
        if (!modification.header) continue;
        const isRemove = modification.type.toLowerCase() === 'remove';
        if (modification.target === 'response') {
          if (isRemove) {
            skipped.push({ name: ruleName, reason: 'responseHeaderRemoval', detail: modification.header });
            continue;
          }
          upsertResponseHeader(rule.response.headers, modification.header, modification.value);
        } else {
          upsertOperation(request.headers, { op: isRemove ? 'remove' : 'set', name: modification.header, value: isRemove ? '' : modification.value });
        }
        applied++;
      }
      return applied > 0;
    }
    case 'Response': {
      const response = isRecord(pair.response) ? pair.response : {};
      const type = getString(response.type, 'static');
      if (type === 'code') {
        skipped.push({ name: ruleName, reason: 'codeResponse' });
        return false;
      }
      if (type !== 'static') {
        skipped.push({ name: ruleName, reason: 'redirectToFile', detail: type });
        return false;
      }
      const status = Number(getString(response.statusCode));
      if (getString(response.statusCode) && Number.isInteger(status)) rule.response.status = status;
      rule.response.body = { type: 'replace', content: getString(response.value) };
      if (response.serveWithoutRequest === true) rule.mode = 'mock';
      return true;
    }
    case 'Request': {
      const requestBody = isRecord(pair.request) ? pair.request : {};
      if (getString(requestBody.type, 'static') !== 'static') {
        skipped.push({ name: ruleName, reason: 'codeResponse' });
        return false;
      }
      request.body = { type: 'replace', content: getString(requestBody.value) };
      return true;
    }
    case 'QueryParam': {
      let applied = 0;
      for (const item of Array.isArray(pair.modifications) ? pair.modifications : []) {
        if (!isRecord(item)) continue;
        const type = getString(item.type, 'Add');
        if (type === 'Remove All') {
          skipped.push({ name: ruleName, reason: 'removeAllParams' });
          continue;
        }
        const name = getString(item.param).trim();
        if (!name) continue;
        upsertOperation(request.queryParams, type === 'Remove' ? { op: 'remove', name, value: '' } : { op: 'set', name, value: getString(item.value) });
        applied++;
      }
      return applied > 0;
    }
    case 'Delay': {
      rule.delayMs = Number(getString(pair.delay, '0')) || 0;
      return rule.delayMs > 0;
    }
    case 'UserAgent': {
      const userAgent = getString(pair.userAgent).trim();
      if (!userAgent) return false;
      request.userAgent = userAgent;
      return true;
    }
    case 'Cancel':
      rule.mode = 'fail';
      rule.failureReason = 'blocked';
      return true;
    default:
      return false;
  }
}

const SUPPORTED_RULE_TYPES = new Set(['Redirect', 'Headers', 'Response', 'Request', 'QueryParam', 'Delay', 'Cancel', 'UserAgent']);

/** Regras e grupos do arquivo do Requestly; `defaultGroupName` = grupo das regras sem grupo. */
export function convertRequestlyExport(data: unknown, defaultGroupName: string): ExternalImportResult {
  const result: ExternalImportResult = { format: 'requestly', groups: [], rules: [], collections: [], skipped: [] };
  const records = getRequestlyRecords(data) ?? [];
  const groupIdMap = new Map<string, string>();
  for (const record of records.filter(isRequestlyGroup)) {
    const group = createImportedGroup(getString(record.name, 'Requestly'));
    groupIdMap.set(record.id as string, group.id);
    result.groups.push(group);
  }
  let defaultGroupId: string | undefined;
  const getGroupId = (requestlyGroupId: string): string => {
    const mapped = groupIdMap.get(requestlyGroupId);
    if (mapped) return mapped;
    if (!defaultGroupId) {
      const group = createImportedGroup(defaultGroupName);
      result.groups.push(group);
      defaultGroupId = group.id;
    }
    return defaultGroupId;
  };

  for (const record of records.filter(isRequestlyRule)) {
    const ruleType = getString(record.ruleType);
    const baseName = getString(record.name, ruleType).trim() || ruleType;
    if (!SUPPORTED_RULE_TYPES.has(ruleType)) {
      result.skipped.push({ name: baseName, reason: 'unsupportedType', detail: ruleType });
      continue;
    }
    const pairs = (record.pairs as unknown[]).filter(isRecord);
    // Headers v1: um par por header, cada um com a sua URL; pares com a mesma URL viram uma regra só.
    const rulesBySource = new Map<string, Rule>();
    pairs.forEach((pair) => {
      const name = rulesBySource.size === 0 ? baseName : `${baseName} (${rulesBySource.size + 1})`;
      const sourceKey = JSON.stringify(pair.source ?? null);
      let rule = rulesBySource.get(sourceKey);
      if (!rule) {
        const match = convertRequestlySource(pair.source, ruleType === 'Redirect');
        if (!match) {
          result.skipped.push({ name, reason: 'invalidRule', detail: 'source' });
          return;
        }
        rule = createImportedRule({
          name, enabled: getString(record.status) === 'Active', groupId: getGroupId(getString(record.groupId)),
          match: { ...match, methods: [] },
        });
        applyRequestlyFilters(pair.source as UnknownRecord, rule, name, result.skipped);
        if (!applyRequestlyPair(ruleType, pair, rule, name, result.skipped)) return;
        rulesBySource.set(sourceKey, rule);
      } else {
        applyRequestlyPair(ruleType, pair, rule, rule.name, result.skipped);
      }
    });
    rulesBySource.forEach((rule) => addValidatedRule(rule, result));
  }
  // Só os grupos que ficaram com regras (um arquivo do Requestly pode trazer grupos vazios).
  result.groups = result.groups.filter((group) => result.rules.some((rule) => rule.groupId === group.id));
  return result;
}
