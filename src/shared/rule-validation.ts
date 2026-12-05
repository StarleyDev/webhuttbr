import { isDomainPatternValid, normalizeDomainPattern } from './domain-scope';
import { convertToCrudResource, convertToRuleRateLimit, getCrudErrors, getRateLimitErrors } from './crud-rate-limit-validation';
import { isCookieNameValid, isCookieValueValid } from './cookies';
import { FILE_BODY_MAX_BYTES, getBase64ByteLength, isBase64Text } from './file-body';
import { GRAPHQL_OVERRIDE_PATH_PATTERN } from './graphql-mock';
import { t } from './i18n';
import { isUrlMatchType } from './match';
import { BREAKPOINT_TIMEOUT_MAX_SECONDS } from './breakpoint-edit';
import { parseStatusFilter } from './response-sequence';
import { THROTTLE_KBPS_MAX, THROTTLE_KBPS_MIN } from './throttle';
import { isStreamEventNameValid, STREAM_MESSAGES_MAX } from './stream-mock';
import type {
  BodyAction, CookieSameSite, CurlRequest, GraphqlMockOverride, HeaderEntry, JsonPatchOperation, NameValueCondition, NameValueOperation, NetworkFailureReason,
  RequestChanges, ResponseCookie, ResponseSequence, ResponseSequenceStep, Rule, RuleBreakpoint, RuleMode, RuleScope, StreamMessage, StreamMock,
} from './types';

const COOKIE_SAME_SITE_VALUES: CookieSameSite[] = ['Strict', 'Lax', 'None'];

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
  if (body.type === 'script' && !body.code.trim()) errors.push(t('validation.scriptRequired'));
  if (body.type === 'graphqlSchema') {
    if (!body.schemaId) errors.push(t('validation.graphqlSchemaRequired'));
    if (body.overrides?.some((override) => override.path.trim() && !GRAPHQL_OVERRIDE_PATH_PATTERN.test(override.path.trim()))) {
      errors.push(t('validation.graphqlOverridePathInvalid'));
    }
  }
  if (body.type === 'file') {
    // Arquivo local vazio no disco é válido (o conteúdo vem do arquivo a cada requisição).
    if (!body.dataBase64 && !body.liveFileId) errors.push(t('validation.fileBodyRequired'));
    else if (getBase64ByteLength(body.dataBase64) > FILE_BODY_MAX_BYTES) {
      errors.push(t('validation.fileBodyTooLarge', { max: FILE_BODY_MAX_BYTES / (1024 * 1024) }));
    }
  }
  return errors;
}

function getResponseCookiesErrors(cookies: ResponseCookie[]): string[] {
  const named = cookies.filter((c) => c.name.trim());
  const errors: string[] = [];
  if (named.some((c) => !isCookieNameValid(c.name.trim()) || !isCookieValueValid(c.value))) errors.push(t('validation.cookieInvalid'));
  if (named.some((c) => c.maxAge !== undefined && (!Number.isInteger(c.maxAge) || c.maxAge < 0))) errors.push(t('validation.cookieMaxAgeInvalid'));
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
  // Código JS precisa da resposta (e roda de forma assíncrona): só no body da resposta.
  if (changes.body.type === 'script') errors.push(t('validation.scriptOnlyResponse'));
  if (changes.cookies?.some((op) => op.name.trim() && (!isCookieNameValid(op.name.trim()) || (op.op === 'set' && !isCookieValueValid(op.value))))) {
    errors.push(t('validation.cookieInvalid'));
  }
  // O body da requisição é texto (vai como postData/BodyInit): arquivo só no body da resposta.
  if (changes.body.type === 'file') errors.push(t('validation.fileBodyRequestUnsupported'));
  // O mock de GraphQL monta a resposta inteira: não vale no body da requisição.
  if (changes.body.type === 'graphqlSchema') errors.push(t('validation.graphqlSchemaOnlyMock'));
  // Biblioteca de respostas por referência: só no body da resposta (no da requisição, cole como cópia).
  if (changes.body.type === 'replace' && changes.body.libraryEntryId) errors.push(t('validation.libraryOnlyResponse'));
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
    if (step.mode === 'stream') errors.push(t('validation.sequenceStreamInvalid', { position }));
    if (step.body.type === 'graphqlSchema' && step.mode !== 'mock') errors.push(t('validation.graphqlSchemaOnlyMock'));
    errors.push(...getBodyActionErrors(step.body));
  });
  return errors;
}

/** Modo `stream`: o WebSocket/SSE precisa estar descrito e as mensagens dentro dos limites. */
function getStreamErrors(stream: StreamMock | undefined): string[] {
  if (!stream) return [t('validation.streamRequired')];
  const errors: string[] = [];
  if (stream.messages.length > STREAM_MESSAGES_MAX) errors.push(t('validation.streamTooManyMessages', { max: STREAM_MESSAGES_MAX }));
  stream.messages.forEach((message, index) => {
    if (!isDelayInRange(message.delayMs)) errors.push(t('validation.streamDelayRange', { position: index + 1 }));
    if (message.event && !isStreamEventNameValid(message.event)) errors.push(t('validation.streamEventInvalid', { position: index + 1 }));
  });
  if (stream.incoming) errors.push(...getBodyActionErrors(stream.incoming));
  if (stream.incoming?.type === 'graphqlSchema') errors.push(t('validation.graphqlSchemaOnlyMock'));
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
  if (rule.response.body.type === 'graphqlSchema' && rule.mode !== 'mock') errors.push(t('validation.graphqlSchemaOnlyMock'));
  if (rule.response.setCookies) errors.push(...getResponseCookiesErrors(rule.response.setCookies));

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
  if (rule.mode === 'stream') errors.push(...getStreamErrors(rule.stream));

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
  if (rule.scope.type === 'domain' && !isDomainPatternValid(rule.scope.pattern)) {
    errors.push(t(rule.scope.pattern.trim() ? 'validation.domainPatternInvalid' : 'validation.domainPatternEmpty'));
  }
  errors.push(...getCrudErrors(rule), ...getRateLimitErrors(rule));
  return errors;
}

// ───────────────────────────── importação de JSON ─────────────────────────────

/**
 * Escopo importado: aba chega desvinculada (tabId -1); domínio precisa de `pattern` em texto (vazio
 * ou inválido reprova a regra na validação); o resto vira global. `undefined` = malformado.
 */
function convertToRuleScope(value: unknown): RuleScope | undefined {
  if (!isRecord(value)) return { type: 'global' };
  if (value.type === 'tab') {
    return { type: 'tab', tabId: -1, ...(isString(value.tabTitle) ? { tabTitle: value.tabTitle } : {}) };
  }
  if (value.type === 'domain') {
    return isString(value.pattern) ? { type: 'domain', pattern: normalizeDomainPattern(value.pattern) } : undefined;
  }
  return { type: 'global' };
}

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

/** Id de entrada da biblioteca ou de arquivo local: texto curto sem espaços. */
function isLibraryOrFileId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
}

function convertToBodyAction(value: unknown): BodyAction | undefined {
  if (value === undefined) return { type: 'none' };
  if (!isRecord(value)) return undefined;
  switch (value.type) {
    case 'none':
      return { type: 'none' };
    case 'replace':
      if (!isString(value.content)) return undefined;
      // Referência à biblioteca de respostas: id em texto (a entrada vem junto no export).
      return isLibraryOrFileId(value.libraryEntryId)
        ? { type: 'replace', content: value.content, libraryEntryId: value.libraryEntryId }
        : { type: 'replace', content: value.content };
    case 'regex':
      return isString(value.pattern) && isString(value.replacement)
        ? { type: 'regex', pattern: value.pattern, flags: isString(value.flags) ? value.flags : 'g', replacement: value.replacement }
        : undefined;
    case 'file':
      if (!(isString(value.name) && isString(value.mimeType) && isString(value.dataBase64) && isBase64Text(value.dataBase64))) return undefined;
      // Arquivo local sempre atualizado: o handle não vem no export (fica a cópia até escolher o arquivo de novo).
      return isLibraryOrFileId(value.liveFileId)
        ? { type: 'file', name: value.name, mimeType: value.mimeType, dataBase64: value.dataBase64, liveFileId: value.liveFileId }
        : { type: 'file', name: value.name, mimeType: value.mimeType, dataBase64: value.dataBase64 };
    case 'jsonPatch': {
      if (!Array.isArray(value.operations)) return undefined;
      const operations = value.operations.filter((op): op is JsonPatchOperation =>
        isRecord(op) && (op.op === 'set' || op.op === 'remove') && isString(op.path) && (op.value === undefined || isString(op.value)));
      return operations.length === value.operations.length ? { type: 'jsonPatch', operations } : undefined;
    }
    case 'script':
      return isString(value.code) ? { type: 'script', code: value.code } : undefined;
    case 'graphqlSchema': {
      if (!isString(value.schemaId)) return undefined;
      if (value.overrides === undefined) return { type: 'graphqlSchema', schemaId: value.schemaId };
      if (!Array.isArray(value.overrides)) return undefined;
      const overrides = value.overrides.filter((o): o is GraphqlMockOverride => isRecord(o) && isString(o.path) && isString(o.value));
      if (overrides.length !== value.overrides.length) return undefined;
      return {
        type: 'graphqlSchema', schemaId: value.schemaId,
        ...(overrides.length ? { overrides: overrides.map((o) => ({ path: o.path, value: o.value })) } : {}),
      };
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

/** Modos de um passo da sequência (`stream` não tem sequência). */
function isSequenceStepMode(value: unknown): value is ResponseSequenceStep['mode'] {
  return value === 'modify' || value === 'mock' || value === 'fail';
}

function isRuleMode(value: unknown): value is RuleMode {
  return isSequenceStepMode(value) || value === 'stream';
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
    if (!isRecord(raw) || !isSequenceStepMode(raw.mode)) return null;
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
  const cookies = value.cookies === undefined ? undefined : convertToNameValueOperations(value.cookies);
  if ((value.cookies !== undefined && !cookies) || (value.userAgent !== undefined && !isString(value.userAgent))) return null;
  return {
    redirectUrl: isString(value.redirectUrl) ? value.redirectUrl : '', headers, queryParams, body,
    ...(cookies?.length ? { cookies } : {}),
    ...(isString(value.userAgent) && value.userAgent.trim() ? { userAgent: value.userAgent.trim() } : {}),
  };
}

/** undefined = ausente; null = malformado (a regra é recusada). */
function convertToResponseCookies(value: unknown): ResponseCookie[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const cookies: ResponseCookie[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || !isString(raw.name) || !isString(raw.value)) return null;
    if ((raw.path !== undefined && !isString(raw.path))
      || (raw.maxAge !== undefined && typeof raw.maxAge !== 'number')
      || (raw.sameSite !== undefined && !COOKIE_SAME_SITE_VALUES.includes(raw.sameSite as CookieSameSite))) return null;
    if (!raw.name.trim()) continue;
    cookies.push({
      name: raw.name.trim(),
      value: raw.value,
      ...(isString(raw.path) && raw.path.trim() ? { path: raw.path.trim() } : {}),
      ...(typeof raw.maxAge === 'number' ? { maxAge: raw.maxAge } : {}),
      ...(raw.sameSite !== undefined ? { sameSite: raw.sameSite as CookieSameSite } : {}),
    });
  }
  return cookies.length ? cookies : undefined;
}

/** undefined = ausente; null = malformado (a regra é recusada). */
function convertToStreamMock(value: unknown): StreamMock | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || (value.protocol !== 'websocket' && value.protocol !== 'sse')) return null;
  const behavior = value.behavior ?? 'mock';
  if (behavior !== 'mock' && behavior !== 'modify') return null;
  const rawMessages = value.messages ?? [];
  if (!Array.isArray(rawMessages)) return null;
  const messages: StreamMessage[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw) || !isString(raw.data)) return null;
    if ((raw.delayMs !== undefined && typeof raw.delayMs !== 'number') || (raw.event !== undefined && !isString(raw.event))) return null;
    messages.push({
      delayMs: typeof raw.delayMs === 'number' ? raw.delayMs : 0,
      data: raw.data,
      ...(value.protocol === 'sse' && isString(raw.event) && raw.event.trim() ? { event: raw.event.trim() } : {}),
    });
  }
  const incoming = value.incoming === undefined ? undefined : convertToBodyAction(value.incoming);
  if (value.incoming !== undefined && !incoming) return null;
  return {
    protocol: value.protocol,
    behavior,
    messages,
    loop: value.loop === true,
    ...(value.closeAfter === true ? { closeAfter: true } : {}),
    ...(incoming && incoming.type !== 'none' ? { incoming } : {}),
  };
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
  const stream = convertToStreamMock(data.stream);
  const setCookies = convertToResponseCookies(response.setCookies);
  if (requestHeaders === null || queryParams === null || sequence === null || stream === null || setCookies === null
    || breakpoint === null) return undefined;
  const crud = convertToCrudResource(data.crud);
  const rateLimit = convertToRuleRateLimit(data.rateLimit);
  if (crud === null || rateLimit === null) return undefined;
  if (response.throttleKbps !== undefined && typeof response.throttleKbps !== 'number') return undefined;
  if ((match.probability !== undefined && typeof match.probability !== 'number')
    || (response.whenStatus !== undefined && !isString(response.whenStatus))) return undefined;

  const scope = convertToRuleScope(data.scope);
  if (!scope) return undefined;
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
      ...(setCookies ? { setCookies } : {}),
      // Limite de banda só onde há resposta HTTP (modify/mock).
      ...((mode === 'modify' || mode === 'mock') && typeof response.throttleKbps === 'number' && response.throttleKbps > 0
        ? { throttleKbps: response.throttleKbps } : {}),
    },
    delayMs,
    ...(sequence && mode !== 'stream' ? { sequence } : {}),
    ...(stream && mode === 'stream' ? { stream } : {}),
    ...(breakpoint ? { breakpoint } : {}),
    ...(crud && mode === 'mock' ? { crud } : {}),
    ...(rateLimit && mode !== 'stream' ? { rateLimit } : {}),
    ...(convertToCurlRequest(data.curl) ? { curl: convertToCurlRequest(data.curl) } : {}),
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : now,
    updatedAt: now,
  };
  return getRuleValidationErrors(rule).length === 0 ? rule : undefined;
}
