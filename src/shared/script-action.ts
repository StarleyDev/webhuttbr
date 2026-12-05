/**
 * Ação de body "Código JS": monta os argumentos da função do usuário e converte o retorno dela
 * em body, status e headers. Só funções puras: quem roda o código é a sandbox (src/sandbox).
 */
import { t } from './i18n';
import { SCRIPT_TIMEOUT_MS } from './script-basics';
import type { HeaderEntry, Rule, ScriptArguments, ScriptOutcome, ScriptResult } from './types';

export { SCRIPT_TIMEOUT_MS, hideScriptCode, mergeScriptHeaders } from './script-basics';

/** Exemplo do editor e do placeholder. */
export const SCRIPT_EXAMPLE = [
  'const items = response.json?.items ?? [];',
  'const inStock = items.filter((item) => item.stock > 0);',
  'return {',
  '  ...response.json,',
  '  items: inStock,',
  '  total: inStock.reduce((sum, item) => sum + item.price, 0),',
  '};',
].join('\n');

/** JSON do texto, ou undefined quando o texto não é JSON. */
export function parseJsonOrUndefined(text: string | undefined): unknown {
  if (text === undefined || !text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Headers em objeto com nomes minúsculos (`headers['content-type']`); repetidos viram "a, b". */
export function convertHeaderEntriesToObject(entries: HeaderEntry[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const { name, value } of entries) {
    const key = name.trim().toLowerCase();
    if (!key) continue;
    result[key] = key in result ? `${result[key]}, ${value}` : value;
  }
  return result;
}

function convertVariablesToObject(variables: HeaderEntry[] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const { name, value } of variables ?? []) if (name.trim()) result[name.trim()] = value;
  return result;
}

export interface ScriptArgumentsInput {
  request: { url: string; method: string; headers: HeaderEntry[]; bodyText?: string };
  /** Ausente = mock (sem resposta do servidor): body vazio e json undefined. */
  response?: { status: number; headers: HeaderEntry[]; bodyText: string };
  hitCount: number;
  /** Variáveis só vão para o código quando a regra usa variáveis ("Usar variáveis"). */
  rule: Pick<Rule, 'templatesEnabled' | 'groupVariables' | 'environmentVariables' | 'response'>;
}

/** Monta `request`, `response` e `context` da função do usuário. */
export function buildScriptArguments(input: ScriptArgumentsInput): ScriptArguments {
  const { request, response, rule } = input;
  const requestBody = request.bodyText ?? '';
  const responseBody = response?.bodyText ?? '';
  return {
    request: {
      url: request.url,
      method: request.method,
      headers: convertHeaderEntriesToObject(request.headers),
      body: requestBody,
      json: parseJsonOrUndefined(requestBody),
    },
    response: {
      status: response?.status ?? rule.response.status ?? 200,
      headers: convertHeaderEntriesToObject(response?.headers ?? []),
      body: responseBody,
      json: response ? parseJsonOrUndefined(responseBody) : undefined,
    },
    context: {
      hit: input.hitCount,
      env: rule.templatesEnabled ? convertVariablesToObject(rule.environmentVariables) : {},
      vars: rule.templatesEnabled ? convertVariablesToObject(rule.groupVariables) : {},
    },
  };
}

/** Retorno inválido do código (status fora da faixa, headers malformados). */
export class ScriptReturnError extends Error {}

const ENVELOPE_KEYS = new Set(['status', 'headers', 'body']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `{ status, headers, body }`: objeto só com essas chaves (ao menos uma). Qualquer outra chave
 * faz o objeto inteiro virar o body em JSON.
 */
export function isScriptResponseEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => ENVELOPE_KEYS.has(key));
}

/** Texto do body: string fica como está; undefined = manter o original; o resto vira JSON. */
function convertValueToBody(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function convertScriptHeaders(value: unknown): HeaderEntry[] {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (!isPlainObject(entry) || typeof entry.name !== 'string') throw new ScriptReturnError(t('script.errorHeaders'));
      return { name: entry.name, value: String(entry.value ?? '') };
    });
  }
  if (isPlainObject(value)) return Object.entries(value).map(([name, headerValue]) => ({ name, value: String(headerValue ?? '') }));
  throw new ScriptReturnError(t('script.errorHeaders'));
}

/**
 * Converte o valor devolvido pelo código: string vira o body; objeto, array, número etc. viram
 * JSON; undefined mantém o body; `{ status, headers, body }` troca também status e headers.
 */
export function convertScriptReturnValue(value: unknown): ScriptResult {
  if (!isScriptResponseEnvelope(value)) {
    const body = convertValueToBody(value);
    return body === undefined ? {} : { body };
  }
  const result: ScriptResult = {};
  const body = convertValueToBody(value.body);
  if (body !== undefined) result.body = body;
  if (value.status !== undefined) {
    const status = value.status;
    // 200–599: o fetch montado pelo motor página não aceita outros.
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) {
      throw new ScriptReturnError(t('script.errorStatus', { status: String(status) }));
    }
    result.status = status;
  }
  if (value.headers !== undefined && value.headers !== null) result.headers = convertScriptHeaders(value.headers);
  return result;
}

/** Valor que o código devolveu, a partir do que a sandbox serializou. */
export function decodeScriptOutcomeValue(outcome: Extract<ScriptOutcome, { ok: true }>): unknown {
  if (outcome.kind === 'undefined') return undefined;
  if (outcome.kind === 'string') return outcome.text;
  return JSON.parse(outcome.text);
}

/** Resultado da sandbox → body/status/headers. Lança erro com a mensagem do código (ou do tempo esgotado). */
export function convertScriptOutcome(outcome: ScriptOutcome): ScriptResult {
  if (!outcome.ok) throw new Error(outcome.isTimeout ? t('script.errorTimeout', { ms: SCRIPT_TIMEOUT_MS }) : outcome.error);
  return convertScriptReturnValue(decodeScriptOutcomeValue(outcome));
}
