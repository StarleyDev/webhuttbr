/**
 * Asserções da escuta: verificações que o usuário cadastra e que rodam sobre cada troca gravada
 * (status, tempo, header, campo JSON, texto no body). Tudo puro, sem DOM nem i18n: o service
 * worker (badge) e o painel (lista e inspetor) usam as mesmas funções. O painel monta as frases.
 */
import { parseJsonPath, parsePatchValue } from './body-transform';
import { getUrlWithoutQuery } from './capture-to-rule';
import { compareJsonWithShape, copyJsonShape, getContractUrlPattern, inferJsonShape, isJsonShapeValid, mergeJsonShapes } from './json-shape';
import { isNameValueConditionMatching, isUrlMatching, isUrlMatchType } from './match';
import { parseStatusFilter } from './response-sequence';
import { stringifyWithSortedKeys } from './stable-json';
import type {
  AssertionCheck, AssertionCheckResult, AssertionResult, CapturedExchange, CapturedExchangeBodies, JsonShape, JsonValueType, TrafficAssertion,
} from './types';

export const JSON_VALUE_TYPES: readonly JsonValueType[] = ['string', 'number', 'boolean', 'object', 'array', 'null'];
export const ASSERTION_CHECK_TYPES: readonly AssertionCheck['type'][] = ['status', 'duration', 'header', 'jsonField', 'bodyContains'];
const JSON_FIELD_CONDITIONS: readonly string[] = ['exists', 'type', 'equals'];

/** "Criar asserção desta requisição": o tempo máximo sugerido é este fator × o tempo gravado. */
export const SUGGESTED_DURATION_FACTOR = 2;
/** Máximo de campos JSON de primeiro nível sugeridos (uma resposta grande viraria uma lista enorme). */
export const SUGGESTED_JSON_FIELDS_MAX = 20;

export function createEmptyTrafficAssertion(partial: Partial<TrafficAssertion> = {}): TrafficAssertion {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: '',
    enabled: true,
    match: { url: '', matchType: 'contains', methods: [] },
    checks: [{ type: 'status', statuses: '2xx' }],
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

/** Check novo de um tipo, com valores de partida (o editor troca o tipo por aqui). */
export function createAssertionCheck(type: AssertionCheck['type']): AssertionCheck {
  switch (type) {
    case 'status': return { type, statuses: '2xx' };
    case 'duration': return { type, maxMs: 1000 };
    case 'header': return { type, name: '', value: '' };
    case 'jsonField': return { type, path: '', condition: 'exists' };
    case 'bodyContains': return { type, text: '' };
    // Contrato só nasce de uma resposta gravada ("Salvar como referência de contrato"): vazio fica incompleto.
    case 'jsonShape': return { type, shape: { types: [] }, sampleCount: 0, urlPattern: '' };
  }
}

/** Conexões WebSocket/SSE não entram: as asserções são sobre requisição e resposta HTTP. */
export function isAssertionMatchingExchange(assertion: TrafficAssertion, exchange: CapturedExchange): boolean {
  if (!assertion.enabled || exchange.stream) return false;
  if (!isUrlMatching(exchange.request.url, assertion.match.url.trim(), assertion.match.matchType)) return false;
  const methods = assertion.match.methods.map((method) => method.toUpperCase());
  return methods.length === 0 || methods.includes(exchange.request.method.toUpperCase());
}

/** Algum check precisa do body da resposta (o painel só carrega o body quando precisa). */
export function hasBodyCheck(assertion: TrafficAssertion): boolean {
  return assertion.checks.some((check) => check.type === 'jsonField' || check.type === 'bodyContains' || check.type === 'jsonShape');
}

export function getJsonValueType(value: unknown): JsonValueType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? type : 'object';
}

/** Valor no caminho (`data.items[0].id`); `found` false quando algum trecho não existe. */
export function getJsonValueAtPath(root: unknown, path: string): { found: boolean; value?: unknown } {
  let current: unknown = root;
  for (const segment of parseJsonPath(path)) {
    if (typeof current !== 'object' || current === null || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

/** Valor como aparece no motivo da falha (curto: um objeto grande não cabe na linha). */
function describeJsonValue(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

interface ResponseBodyView {
  text?: string;
  isTruncated: boolean;
  json?: { ok: true; value: unknown } | { ok: false };
}

function getParsedJson(body: ResponseBodyView): { ok: true; value: unknown } | { ok: false } {
  if (!body.json) {
    try {
      body.json = { ok: true, value: JSON.parse(body.text ?? '') };
    } catch {
      body.json = { ok: false };
    }
  }
  return body.json;
}

function evaluateJsonFieldCheck(check: Extract<AssertionCheck, { type: 'jsonField' }>, body: ResponseBodyView): AssertionCheckResult {
  if (body.text === undefined) return { passed: false, reason: 'noBody' };
  const parsed = getParsedJson(body);
  if (!parsed.ok) return { passed: false, reason: body.isTruncated ? 'truncated' : 'notJson' };
  const { found, value } = getJsonValueAtPath(parsed.value, check.path);
  if (!found) return { passed: false, reason: 'missing' };
  if (check.condition === 'type') {
    const actualType = getJsonValueType(value);
    return actualType === check.valueType ? { passed: true } : { passed: false, actual: actualType };
  }
  if (check.condition === 'equals') {
    const isEqual = stringifyWithSortedKeys(value) === stringifyWithSortedKeys(parsePatchValue(check.value ?? ''));
    return isEqual ? { passed: true } : { passed: false, actual: describeJsonValue(value) };
  }
  return { passed: true };
}

function evaluateJsonShapeCheck(check: Extract<AssertionCheck, { type: 'jsonShape' }>, body: ResponseBodyView): AssertionCheckResult {
  if (body.text === undefined) return { passed: false, reason: 'noBody' };
  const parsed = getParsedJson(body);
  if (!parsed.ok) return { passed: false, reason: body.isTruncated ? 'truncated' : 'notJson' };
  const diffs = compareJsonWithShape(parsed.value, check.shape);
  return diffs.length === 0 ? { passed: true } : { passed: false, actual: String(diffs.length), diffs };
}

function evaluateAssertionCheck(check: AssertionCheck, exchange: CapturedExchange, body: ResponseBodyView): AssertionCheckResult {
  const response = exchange.response;
  switch (check.type) {
    case 'status': {
      if (!response) return { passed: false, reason: 'noResponse' };
      const ranges = parseStatusFilter(check.statuses) ?? [];
      const passed = ranges.length === 0 || ranges.some((range) => response.status >= range.min && response.status <= range.max);
      return passed ? { passed } : { passed, actual: String(response.status) };
    }
    case 'duration': {
      if (exchange.durationMs === undefined) return { passed: false, reason: 'noResponse' };
      const passed = exchange.durationMs < check.maxMs;
      return passed ? { passed } : { passed, actual: String(exchange.durationMs) };
    }
    case 'header': {
      if (!response) return { passed: false, reason: 'noResponse' };
      const condition = { name: check.name, value: check.value };
      if (isNameValueConditionMatching(response.headers, [condition], true)) return { passed: true };
      const header = response.headers.find((entry) => entry.name.trim().toLowerCase() === check.name.trim().toLowerCase());
      return header ? { passed: false, actual: header.value } : { passed: false, reason: 'missing' };
    }
    case 'jsonField':
      if (!response) return { passed: false, reason: 'noResponse' };
      return evaluateJsonFieldCheck(check, body);
    case 'bodyContains': {
      if (!response) return { passed: false, reason: 'noResponse' };
      if (body.text === undefined) return { passed: false, reason: 'noBody' };
      if (body.text.includes(check.text)) return { passed: true };
      return body.isTruncated ? { passed: false, reason: 'truncated' } : { passed: false };
    }
    case 'jsonShape':
      if (!response) return { passed: false, reason: 'noResponse' };
      return evaluateJsonShapeCheck(check, body);
  }
}

/**
 * Roda as asserções ligadas que casam com a troca. `bodies` só é necessário quando alguma tem
 * check de body (sem ele, esses checks falham com `noBody`).
 */
export function evaluateTrafficAssertions(
  assertions: TrafficAssertion[],
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
): AssertionResult[] {
  const response = exchange.response;
  const body: ResponseBodyView = {
    text: response && !response.isBinary ? bodies?.responseBody : undefined,
    isTruncated: !!response?.bodyTruncated,
  };
  return assertions.filter((assertion) => isAssertionMatchingExchange(assertion, exchange)).map((assertion) => {
    const checks = assertion.checks.map((check) => evaluateAssertionCheck(check, exchange, body));
    return {
      assertionId: assertion.id,
      assertionName: assertion.name,
      checks,
      failedCount: checks.filter((result) => !result.passed).length,
    };
  });
}

/** Total de checks que falharam (o selo "✕ N" da lista). */
export function getFailedCheckCount(results: AssertionResult[]): number {
  return results.reduce((total, result) => total + result.failedCount, 0);
}

/**
 * Asserção sugerida a partir de uma requisição gravada: mesma URL (sem query) e método, status
 * igual, tempo menor que 2× o atual e os campos JSON de primeiro nível presentes.
 */
export function buildTrafficAssertionFromExchange(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): TrafficAssertion {
  const checks: AssertionCheck[] = [];
  const response = exchange.response;
  if (response) checks.push({ type: 'status', statuses: String(response.status) });
  if (exchange.durationMs !== undefined) {
    checks.push({ type: 'duration', maxMs: Math.max(1, Math.ceil(exchange.durationMs * SUGGESTED_DURATION_FACTOR)) });
  }
  const responseBody = response && !response.isBinary && !response.bodyTruncated ? bodies?.responseBody : undefined;
  if (responseBody !== undefined) {
    try {
      const json: unknown = JSON.parse(responseBody);
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        // Chave com ponto, colchete ou espaço não cabe no caminho simples: fica de fora.
        const keys = Object.keys(json).filter((key) => /^[\w$-]+$/.test(key)).slice(0, SUGGESTED_JSON_FIELDS_MAX);
        for (const key of keys) checks.push({ type: 'jsonField', path: key, condition: 'exists' });
      }
    } catch {
      // Body que não é JSON: só status e tempo.
    }
  }
  let path = exchange.request.url;
  try {
    path = new URL(exchange.request.url).pathname;
  } catch {
    // URL inválida: usa como veio.
  }
  return createEmptyTrafficAssertion({
    name: `${exchange.request.method} ${path}`,
    match: { url: getUrlWithoutQuery(exchange.request.url), matchType: 'startsWith', methods: [exchange.request.method.toUpperCase()] },
    checks,
  });
}

/** O check está completo (dá para conferir)? Usado na importação e no aviso do editor. */
export function isAssertionCheckValid(check: AssertionCheck): boolean {
  switch (check.type) {
    case 'status': {
      const ranges = parseStatusFilter(check.statuses);
      return !!ranges && ranges.length > 0;
    }
    case 'duration':
      return Number.isFinite(check.maxMs) && check.maxMs > 0;
    case 'header':
      return check.name.trim().length > 0;
    case 'jsonField':
      return parseJsonPath(check.path).length > 0
        && (check.condition !== 'type' || JSON_VALUE_TYPES.includes(check.valueType as JsonValueType));
    case 'bodyContains':
      return check.text.length > 0;
    case 'jsonShape':
      return check.shape.types.length > 0 && check.sampleCount > 0;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Check lido de um JSON importado, campo a campo. undefined = malformado. */
function convertImportedDataToAssertionCheck(data: unknown): AssertionCheck | undefined {
  if (!isRecord(data)) return undefined;
  let check: AssertionCheck | undefined;
  switch (data.type) {
    case 'status':
      if (typeof data.statuses === 'string') check = { type: 'status', statuses: data.statuses };
      break;
    case 'duration':
      if (typeof data.maxMs === 'number') check = { type: 'duration', maxMs: data.maxMs };
      break;
    case 'header':
      if (typeof data.name === 'string' && (data.value === undefined || typeof data.value === 'string')) {
        check = { type: 'header', name: data.name, value: data.value ?? '' };
      }
      break;
    case 'jsonField':
      if (typeof data.path === 'string' && JSON_FIELD_CONDITIONS.includes(data.condition as string)) {
        const condition = data.condition as 'exists' | 'type' | 'equals';
        if (condition === 'type' && JSON_VALUE_TYPES.includes(data.valueType as JsonValueType)) {
          check = { type: 'jsonField', path: data.path, condition, valueType: data.valueType as JsonValueType };
        } else if (condition === 'equals' && typeof data.value === 'string') {
          check = { type: 'jsonField', path: data.path, condition, value: data.value };
        } else if (condition === 'exists') {
          check = { type: 'jsonField', path: data.path, condition };
        }
      }
      break;
    case 'bodyContains':
      if (typeof data.text === 'string') check = { type: 'bodyContains', text: data.text };
      break;
    case 'jsonShape':
      if (isJsonShapeValid(data.shape) && typeof data.sampleCount === 'number' && Number.isInteger(data.sampleCount)
        && typeof data.urlPattern === 'string') {
        check = { type: 'jsonShape', shape: copyJsonShape(data.shape), sampleCount: data.sampleCount, urlPattern: data.urlPattern };
      }
      break;
  }
  return check && isAssertionCheckValid(check) ? check : undefined;
}

/**
 * Asserção lida de um JSON importado, conferida campo a campo. Ganha id novo. undefined quando
 * falta algo, a URL (ou regex) é inválida ou algum check está malformado.
 */
export function convertImportedDataToTrafficAssertion(data: unknown): TrafficAssertion | undefined {
  if (!isRecord(data) || typeof data.name !== 'string' || !isRecord(data.match) || !Array.isArray(data.checks)) return undefined;
  const { url, matchType, methods } = data.match;
  if (typeof url !== 'string' || !url.trim() || !isUrlMatchType(matchType)) return undefined;
  if (methods !== undefined && (!Array.isArray(methods) || !methods.every((method) => typeof method === 'string'))) return undefined;
  if (matchType === 'regex') {
    try {
      new RegExp(url);
    } catch {
      return undefined;
    }
  }
  const checks = data.checks.map(convertImportedDataToAssertionCheck);
  if (checks.length === 0 || checks.some((check) => !check)) return undefined;
  return createEmptyTrafficAssertion({
    name: data.name,
    enabled: data.enabled !== false,
    match: { url, matchType, methods: ((methods as string[] | undefined) ?? []).map((method) => method.trim().toUpperCase()).filter(Boolean) },
    checks: checks as AssertionCheck[],
    ...(data.notify === true ? { notify: true } : {}),
  });
}

// ───────────────────────────── referência de contrato ─────────────────────────────

/** O JSON da resposta gravada (undefined quando não há body, é binário, truncado ou não é JSON). */
export function getExchangeResponseJson(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined): { value: unknown } | undefined {
  const response = exchange.response;
  if (!response || response.isBinary || response.bodyTruncated || bodies?.responseBody === undefined) return undefined;
  try {
    return { value: JSON.parse(bodies.responseBody) };
  } catch {
    return undefined;
  }
}

/** A asserção é a referência de contrato desta rota (mesmo método + padrão de URL)? */
function isContractReferenceForRoute(assertion: TrafficAssertion, regex: string, method: string): boolean {
  return assertion.match.matchType === 'regex' && assertion.match.url === regex
    && assertion.match.methods.length === 1 && assertion.match.methods[0] === method
    && assertion.checks.some((check) => check.type === 'jsonShape');
}

/**
 * "Salvar como referência de contrato": se já existe a referência desta rota (mesmo método e
 * padrão de URL com ids generalizados), a amostra é combinada nela; senão, nasce uma asserção nova
 * com o check `jsonShape`. Devolve a lista nova e a asserção criada/atualizada.
 */
export function saveContractSampleInAssertions(
  assertions: TrafficAssertion[],
  exchange: CapturedExchange,
  json: unknown,
): { assertions: TrafficAssertion[]; assertion: TrafficAssertion; isNew: boolean } {
  const method = exchange.request.method.toUpperCase();
  const { pattern, path, regex } = getContractUrlPattern(exchange.request.url);
  const sampleShape = inferJsonShape(json);
  const existing = assertions.find((assertion) => isContractReferenceForRoute(assertion, regex, method));
  if (existing) {
    const updated: TrafficAssertion = {
      ...existing,
      checks: existing.checks.map((check) => (check.type === 'jsonShape'
        ? { ...check, shape: mergeJsonShapes(check.shape, sampleShape), sampleCount: check.sampleCount + 1 }
        : check)),
      updatedAt: Date.now(),
    };
    return { assertions: assertions.map((assertion) => (assertion.id === existing.id ? updated : assertion)), assertion: updated, isNew: false };
  }
  const assertion = createEmptyTrafficAssertion({
    name: `${method} ${path}`,
    match: { url: regex, matchType: 'regex', methods: [method] },
    checks: [{ type: 'jsonShape', shape: sampleShape, sampleCount: 1, urlPattern: pattern }],
  });
  return { assertions: [...assertions, assertion], assertion, isNew: true };
}

/**
 * Formato para "Gerar tipos": a referência de contrato que casa com a troca (várias amostras),
 * combinada com a resposta atual; sem referência, só a resposta atual (`referenceSampleCount` 0).
 */
export function getJsonShapeForTypes(
  assertions: TrafficAssertion[],
  exchange: CapturedExchange,
  json: unknown,
): { shape: JsonShape; referenceSampleCount: number } {
  const sampleShape = inferJsonShape(json);
  const method = exchange.request.method.toUpperCase();
  for (const assertion of assertions) {
    const methods = assertion.match.methods.map((item) => item.toUpperCase());
    if (methods.length > 0 && !methods.includes(method)) continue;
    if (!isUrlMatching(exchange.request.url, assertion.match.url.trim(), assertion.match.matchType)) continue;
    const check = assertion.checks.find((item) => item.type === 'jsonShape');
    if (check?.type === 'jsonShape' && check.shape.types.length > 0) {
      return { shape: mergeJsonShapes(check.shape, sampleShape), referenceSampleCount: check.sampleCount };
    }
  }
  return { shape: sampleShape, referenceSampleCount: 0 };
}

/**
 * Edição do painel × amostra de contrato combinada por fora: o rascunho do editor foi copiado antes
 * da combinação, e salvá-lo inteiro apagaria a amostra nova. Os checks `jsonShape` do rascunho dão
 * lugar aos gravados quando estes têm mais amostras; o resto (nome, URL, outros checks) fica como o
 * usuário editou. Devolve o próprio `edited` quando não há nada a trazer.
 */
export function mergeStoredContractSamples(edited: TrafficAssertion, stored: TrafficAssertion | undefined): TrafficAssertion {
  if (!stored || stored.id !== edited.id) return edited;
  let hasChanged = false;
  const checks = edited.checks.map((check, index) => {
    if (check.type !== 'jsonShape') return check;
    const sameIndex = stored.checks[index];
    const storedCheck = sameIndex?.type === 'jsonShape' && sameIndex.urlPattern === check.urlPattern
      ? sameIndex
      : stored.checks.find((item) => item.type === 'jsonShape' && item.urlPattern === check.urlPattern);
    if (storedCheck?.type !== 'jsonShape' || storedCheck.sampleCount <= check.sampleCount) return check;
    hasChanged = true;
    return { ...check, shape: storedCheck.shape, sampleCount: storedCheck.sampleCount };
  });
  return hasChanged ? { ...edited, checks } : edited;
}
