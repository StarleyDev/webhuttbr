import { t } from './i18n';
import { isUrlMatchType } from './match';
import { BREAKPOINT_TIMEOUT_MAX_SECONDS } from './breakpoint-edit';
import { parseStatusFilter } from './response-sequence';
import { THROTTLE_KBPS_MAX, THROTTLE_KBPS_MIN } from './throttle';
import type {
  BodyAction, CurlRequest, HeaderEntry, JsonPatchOperation, NameValueCondition, NameValueOperation, NetworkFailureReason,
  RequestChanges, ResponseSequence, ResponseSequenceStep, Rule, RuleBreakpoint, RuleMode,
} from './types';

export const NETWORK_FAILURE_REASONS: NetworkFailureReason[] = ['failed', 'offline', 'timeout', 'refused', 'blocked', 'hang'];

/** Limite do "só nas N primeiras chamadas". */
export const HIT_LIMIT_MAX = 10_000;

/** Respostas extras da sequência (além da própria regra). */
export const SEQUENCE_STEPS_MAX = 20;

const DELAY_MAX_MS = 120_000;

function isStatusInRange(status: number | undefined): boolean {
  return status === undefined || (Number.isInteger(status) && status >= 100 && status <= 599);
}

function isDelayInRange(delayMs: number): boolean {
  return Number.isFinite(delayMs) && delayMs >= 0 && delayMs <= DELAY_MAX_MS;
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const GRAPHQL_NAME_PATTERN = /^[_A-Za-z][_0-9A-Za-z]*$/;

function getBodyActionErrors(body: BodyAction): string[] {
  const errors: string[] = [];
  if (body.type === 'regex') {
    try {
      new RegExp(body.pattern, body.flags);
    } catch (error) {
      errors.push(t('validation.bodyRegexInvalid', { error: (error as Error).message }));
    }
  }
  if (body.type === 'jsonPatch' && body.operations.length === 0) errors.push(t('validation.jsonPatchRequired'));
  return errors;
}

function getRequestChangesErrors(rule: Rule, changes: RequestChanges): string[] {
  const errors: string[] = [];
  const target = changes.redirectUrl.trim();
  // Com regex o destino é só o trecho trocado; com variáveis {{…}} a URL só existe na hora.
  if (target && rule.match.matchType !== 'regex' && !(rule.templatesEnabled && target.includes('{{'))) {
    let isValid = false;
    try {
      isValid = /^https?:$/.test(new URL(target).protocol);
    } catch {
      isValid = false;
    }
    if (!isValid) errors.push(t('validation.redirectUrlInvalid'));
  }
  if (changes.headers.some((op) => op.name.trim() && !HEADER_NAME_PATTERN.test(op.name.trim()))) {
    errors.push(t('validation.requestHeaderNameInvalid'));
  }
  return [...errors, ...getBodyActionErrors(changes.body)];
}

function getSequenceErrors(sequence: ResponseSequence): string[] {
  const errors: string[] = [];
  if (sequence.steps.length > SEQUENCE_STEPS_MAX) errors.push(t('validation.sequenceTooLong', { max: SEQUENCE_STEPS_MAX }));
  sequence.steps.forEach((step, index) => {
    const position = index + 2;
    if (!isStatusInRange(step.status)) errors.push(t('validation.sequenceStatusRange', { position }));
    if (!isDelayInRange(step.delayMs)) errors.push(t('validation.sequenceDelayRange', { position }));
    if (step.mode === 'fail' && !NETWORK_FAILURE_REASONS.includes(step.failureReason ?? 'failed')) {
      errors.push(t('validation.failureReasonInvalid'));
    }
    errors.push(...getBodyActionErrors(step.body));
  });
  return errors;
}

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

  if (!isStatusInRange(rule.response.status)) errors.push(t('validation.statusRange'));
  if (!isDelayInRange(rule.delayMs)) errors.push(t('validation.delayRange'));

  if (rule.response.headers.some((h) => h.name.trim() && !HEADER_NAME_PATTERN.test(h.name.trim()))) {
    errors.push(t('validation.headerNameInvalid'));
  }
  errors.push(...getBodyActionErrors(rule.response.body));

  const operation = rule.match.graphqlOperation?.trim();
  if (operation && !GRAPHQL_NAME_PATTERN.test(operation)) errors.push(t('validation.graphqlOperationInvalid'));
  const hitLimit = rule.match.hitLimit;
  if (hitLimit !== undefined && (!Number.isInteger(hitLimit) || hitLimit < 1 || hitLimit > HIT_LIMIT_MAX)) {
    errors.push(t('validation.hitLimitRange', { max: HIT_LIMIT_MAX }));
  }
  if (rule.mode === 'fail' && !NETWORK_FAILURE_REASONS.includes(rule.failureReason ?? 'failed')) {
    errors.push(t('validation.failureReasonInvalid'));
  }
  if (rule.mode === 'modify' && rule.request) errors.push(...getRequestChangesErrors(rule, rule.request));

  if (rule.match.requestHeaders?.some((c) => c.name.trim() && !HEADER_NAME_PATTERN.test(c.name.trim()))) {
    errors.push(t('validation.conditionHeaderNameInvalid'));
  }
  const probability = rule.match.probability;
  if (probability !== undefined && (!Number.isInteger(probability) || probability < 1 || probability > 99)) {
    errors.push(t('validation.probabilityRange'));
  }
  if (rule.response.whenStatus !== undefined && !parseStatusFilter(rule.response.whenStatus)) {
    errors.push(t('validation.whenStatusInvalid'));
  }
  if (rule.sequence) errors.push(...getSequenceErrors(rule.sequence));
  const throttleKbps = rule.response.throttleKbps;
  if (throttleKbps !== undefined && (!Number.isInteger(throttleKbps) || throttleKbps < THROTTLE_KBPS_MIN || throttleKbps > THROTTLE_KBPS_MAX)) {
    errors.push(t('validation.throttleRange', { max: THROTTLE_KBPS_MAX }));
  }
  const timeoutSeconds = rule.breakpoint?.timeoutSeconds;
  if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > BREAKPOINT_TIMEOUT_MAX_SECONDS)) {
    errors.push(t('validation.breakpointTimeoutRange', { max: BREAKPOINT_TIMEOUT_MAX_SECONDS }));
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

function convertToNameValueOperations(value: unknown): NameValueOperation[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const operations = value.filter((op): op is NameValueOperation =>
    isRecord(op) && (op.op === 'set' || op.op === 'remove') && isString(op.name) && (op.value === undefined || isString(op.value)));
  return operations.length === value.length
    ? operations.map((op) => ({ op: op.op, name: op.name, value: op.value ?? '' }))
    : undefined;
}

function isRuleMode(value: unknown): value is RuleMode {
  return value === 'modify' || value === 'mock' || value === 'fail';
}

/** undefined = ausente; null = malformado (a regra é recusada). */
function convertToNameValueConditions(value: unknown): NameValueCondition[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const conditions = value.filter((c): c is NameValueCondition => isRecord(c) && isString(c.name) && (c.value === undefined || isString(c.value)));
  if (conditions.length !== value.length) return null;
  const named = conditions.filter((c) => c.name.trim()).map((c) => ({ name: c.name.trim(), value: c.value ?? '' }));
  return named.length ? named : undefined;
}

/** undefined = ausente; null = malformado (a regra é recusada). */
function convertToResponseSequence(value: unknown): ResponseSequence | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !Array.isArray(value.steps)) return null;
  const steps: ResponseSequenceStep[] = [];
  for (const raw of value.steps) {
    if (!isRecord(raw) || !isRuleMode(raw.mode)) return null;
    const body = convertToBodyAction(raw.body);
    if (!body) return null;
    if ((raw.status !== undefined && typeof raw.status !== 'number') || (raw.delayMs !== undefined && typeof raw.delayMs !== 'number')) return null;
    if (raw.failureReason !== undefined && !NETWORK_FAILURE_REASONS.includes(raw.failureReason as NetworkFailureReason)) return null;
    steps.push({
      mode: raw.mode,
      ...(raw.mode === 'fail' ? { failureReason: (raw.failureReason as NetworkFailureReason | undefined) ?? 'failed' } : {}),
      ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
      body,
      delayMs: typeof raw.delayMs === 'number' ? raw.delayMs : 0,
    });
  }
  return steps.length ? { steps, loop: value.loop === true } : undefined;
}

/** undefined = ausente; null = malformado (a regra é recusada). */
function convertToRequestChanges(value: unknown): RequestChanges | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const headers = convertToNameValueOperations(value.headers);
  const queryParams = convertToNameValueOperations(value.queryParams);
  const body = convertToBodyAction(value.body);
  if (!headers || !queryParams || !body || (value.redirectUrl !== undefined && !isString(value.redirectUrl))) return null;
  return { redirectUrl: isString(value.redirectUrl) ? value.redirectUrl : '', headers, queryParams, body };
}

/** undefined = ausente ou sem nenhuma pausa marcada; null = malformado (a regra é recusada). */
function convertToRuleBreakpoint(value: unknown): RuleBreakpoint | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { onRequest, onResponse, timeoutSeconds } = value;
  if ((onRequest !== undefined && typeof onRequest !== 'boolean') || (onResponse !== undefined && typeof onResponse !== 'boolean')
    || (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number')) return null;
  if (!onRequest && !onResponse) return undefined;
  return {
    onRequest: onRequest === true,
    onResponse: onResponse === true,
    ...(typeof timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
  };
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
  if (!isUrlMatchType(matchType)) return undefined;
  const methods = match.methods ?? [];
  if (!Array.isArray(methods) || !methods.every(isString)) return undefined;

  const headers = convertToHeaderEntries(response.headers);
  const body = convertToBodyAction(response.body);
  if (!headers || !body) return undefined;
  if (response.status !== undefined && typeof response.status !== 'number') return undefined;

  const engine = data.engine ?? 'page';
  const mode = data.mode ?? 'modify';
  if ((engine !== 'page' && engine !== 'cdp') || !isRuleMode(mode)) return undefined;
  const delayMs = data.delayMs ?? 0;
  if (typeof delayMs !== 'number') return undefined;
  if ((match.graphqlOperation !== undefined && !isString(match.graphqlOperation))
    || (match.bodyContains !== undefined && !isString(match.bodyContains))
    || (match.hitLimit !== undefined && typeof match.hitLimit !== 'number')) return undefined;
  const failureReason = data.failureReason;
  if (failureReason !== undefined && !NETWORK_FAILURE_REASONS.includes(failureReason as NetworkFailureReason)) return undefined;
  const request = convertToRequestChanges(data.request);
  if (request === null) return undefined;
  const requestHeaders = convertToNameValueConditions(match.requestHeaders);
  const queryParams = convertToNameValueConditions(match.queryParams);
  const sequence = convertToResponseSequence(data.sequence);
  const breakpoint = convertToRuleBreakpoint(data.breakpoint);
  if (requestHeaders === null || queryParams === null || sequence === null || breakpoint === null) return undefined;
  if (response.throttleKbps !== undefined && typeof response.throttleKbps !== 'number') return undefined;
  if ((match.probability !== undefined && typeof match.probability !== 'number')
    || (response.whenStatus !== undefined && !isString(response.whenStatus))) return undefined;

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
    match: {
      url: match.url,
      matchType,
      methods: methods.map((m) => m.toUpperCase()),
      ...(isString(match.graphqlOperation) && match.graphqlOperation.trim() ? { graphqlOperation: match.graphqlOperation.trim() } : {}),
      ...(isString(match.bodyContains) && match.bodyContains ? { bodyContains: match.bodyContains } : {}),
      ...(typeof match.hitLimit === 'number' ? { hitLimit: match.hitLimit } : {}),
      ...(requestHeaders ? { requestHeaders } : {}),
      ...(queryParams ? { queryParams } : {}),
      ...(typeof match.probability === 'number' ? { probability: match.probability } : {}),
    },
    mode,
    ...(mode === 'fail' ? { failureReason: (failureReason as NetworkFailureReason | undefined) ?? 'failed' } : {}),
    ...(request ? { request } : {}),
    ...(data.templatesEnabled === true ? { templatesEnabled: true } : {}),
    response: {
      ...(response.status !== undefined ? { status: response.status } : {}),
      headers,
      body,
      ...(mode === 'modify' && isString(response.whenStatus) && response.whenStatus.trim() ? { whenStatus: response.whenStatus.trim() } : {}),
      ...(mode !== 'fail' && typeof response.throttleKbps === 'number' && response.throttleKbps > 0 ? { throttleKbps: response.throttleKbps } : {}),
    },
    delayMs,
    ...(sequence ? { sequence } : {}),
    ...(breakpoint ? { breakpoint } : {}),
    ...(convertToCurlRequest(data.curl) ? { curl: convertToCurlRequest(data.curl) } : {}),
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : now,
    updatedAt: now,
  };
  return getRuleValidationErrors(rule).length === 0 ? rule : undefined;
}
