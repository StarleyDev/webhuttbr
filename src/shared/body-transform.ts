import { getFileBodyBytes, getFileBodyContentType } from './file-body';
import type { BodyAction, HeaderEntry, JsonPatchOperation, Rule } from './types';

/** `data.items[0].price`, `$.data.items.0.price` → ['data', 'items', '0', 'price'] */
export function parseJsonPath(path: string): string[] {
  const normalized = path.trim().replace(/^\$\.?/, '');
  if (!normalized) return [];
  return normalized
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/\[["']([^"']+)["']\]/g, '.$1')
    .split('.')
    .filter((segment) => segment.length > 0);
}

/** Texto que é JSON válido vira o valor tipado; o resto vira string. */
export function parsePatchValue(raw: string | undefined): unknown {
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

type Container = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null;
}

function setJsonValue(root: unknown, segments: string[], value: unknown): unknown {
  if (segments.length === 0) return value;
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i];
    const container = current as Record<string, unknown>;
    if (!isContainer(container[key])) {
      container[key] = /^\d+$/.test(segments[i + 1]) ? [] : {};
    }
    current = container[key];
  }
  (current as Record<string, unknown>)[segments[segments.length - 1]] = value;
  return root;
}

function removeJsonValue(root: unknown, segments: string[]): unknown {
  if (segments.length === 0) return null;
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!isContainer(current)) return root;
    current = (current as Record<string, unknown>)[segments[i]];
  }
  const lastKey = segments[segments.length - 1];
  if (Array.isArray(current) && /^\d+$/.test(lastKey)) {
    current.splice(Number(lastKey), 1);
  } else if (isContainer(current)) {
    delete (current as Record<string, unknown>)[lastKey];
  }
  return root;
}

export function applyJsonPatch(body: string, operations: JsonPatchOperation[]): string {
  let json: unknown = body.trim() ? JSON.parse(body) : {};
  for (const operation of operations) {
    // Linha em branco no editor não é "trocar a raiz": para isso o caminho precisa ser "$".
    if (!operation.path.trim()) continue;
    const segments = parseJsonPath(operation.path);
    if (operation.op === 'remove') {
      json = removeJsonValue(json, segments);
    } else {
      if (segments.length > 0 && !isContainer(json)) json = {};
      json = setJsonValue(json, segments, parsePatchValue(operation.value));
    }
  }
  return JSON.stringify(json);
}

/**
 * Aplica a ação de body sobre a resposta original. Lança erro se o body não for JSON no jsonPatch
 * e no código JS (que roda pela sandbox, de forma assíncrona: veja script-action.ts).
 */
export function applyBodyAction(body: string, action: BodyAction): string {
  switch (action.type) {
    case 'none':
      return body;
    case 'replace':
      return action.content;
    case 'jsonPatch':
      return applyJsonPatch(body, action.operations);
    case 'regex':
      return body.replace(new RegExp(action.pattern, action.flags), action.replacement);
    case 'script':
      // Código JS é assíncrono e roda na sandbox: os motores tratam antes de chegar aqui.
      throw new Error('código JS só roda pela sandbox');
    case 'file':
      // Texto do arquivo. Os motores servem os bytes direto (getFileBodyBytes), o que vale para binário.
      return new TextDecoder().decode(getFileBodyBytes(action));
    case 'graphqlSchema':
      // Precisa da query da requisição e do schema anexado à regra: os motores tratam no mock
      // (buildGraphqlSchemaMockBody). Fora do mock, a validação não deixa salvar.
      throw new Error('mock de GraphQL só no modo mock');
  }
}

export function isTextBodyAction(action: BodyAction): boolean {
  return action.type !== 'none';
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Headers que deixam de valer quando o body é reescrito. */
const HEADERS_INVALIDATED_BY_NEW_BODY = new Set(['content-length', 'content-encoding', 'transfer-encoding']);

/**
 * Monta a lista final de headers: os originais (sem os invalidados, se o body mudou)
 * sobrescritos pelos da regra. No mock, garante um content-type coerente.
 */
export function mergeResponseHeaders(
  original: HeaderEntry[],
  rule: Pick<Rule, 'mode' | 'response'>,
  options: { bodyChanged: boolean; finalBody?: string; requestOrigin?: string },
): HeaderEntry[] {
  const overrideNames = new Set(rule.response.headers.map((h) => h.name.toLowerCase()));
  const body = rule.response.body;
  // Arquivo local: o Content-Type é o do arquivo, a menos que a regra defina outro.
  const fileContentType = body.type === 'file' && !overrideNames.has('content-type') ? getFileBodyContentType(body) : undefined;
  const result = original.filter((h) => {
    const name = h.name.toLowerCase();
    if (overrideNames.has(name)) return false;
    if (fileContentType && name === 'content-type') return false;
    return !(options.bodyChanged && HEADERS_INVALIDATED_BY_NEW_BODY.has(name));
  });
  result.push(...rule.response.headers.filter((h) => h.name.trim()));
  if (fileContentType) result.push({ name: 'Content-Type', value: fileContentType });

  const hasContentType = result.some((h) => h.name.toLowerCase() === 'content-type');
  if (!hasContentType && rule.mode === 'mock' && options.finalBody !== undefined) {
    result.push({
      name: 'Content-Type',
      value: isJsonText(options.finalBody) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    });
  }
  if (rule.mode === 'mock' && !result.some((h) => h.name.toLowerCase() === 'access-control-allow-origin')) {
    // Mock não passa pelo servidor; sem isso, chamadas cross-origin falham no CORS.
    // Com credenciais o navegador recusa '*', então devolve a própria origem quando ela é conhecida.
    if (options.requestOrigin) {
      result.push({ name: 'Access-Control-Allow-Origin', value: options.requestOrigin });
      result.push({ name: 'Access-Control-Allow-Credentials', value: 'true' });
    } else {
      result.push({ name: 'Access-Control-Allow-Origin', value: '*' });
    }
  }
  return result;
}

/** Body do mock: aplica a ação sobre um body vazio ({} no jsonPatch). */
export function buildMockBody(action: BodyAction): string {
  if (action.type === 'jsonPatch') return applyJsonPatch('{}', action.operations);
  return applyBodyAction('', action);
}

/** Status que, pela especificação do fetch, não podem ter body. */
export const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export function getStatusText(status: number): string {
  const texts: Record<number, string> = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently',
    302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden',
    404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Entity', 429: 'Too Many Requests',
    500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
  };
  return texts[status] ?? '';
}
