/**
 * Mock com memória (CRUD): lógica pura de um recurso REST guardado em memória. Quem guarda o estado é
 * o service worker (background/crud-store.ts); aqui só se decide a resposta e o próximo estado.
 *
 * Rotas, a partir do caminho base (`/api/users`):
 * - `GET base` lista (filtros `?campo=valor`, paginação `_page`/`_limit` e o total em `X-Total-Count`);
 * - `GET base/:id` devolve um item (404 se não existe);
 * - `POST base` cria (201; gera o id se ele não veio; 409 se o id já existe);
 * - `PUT base/:id` troca o item inteiro e `PATCH base/:id` mescla os campos (200; 404 se não existe);
 * - `DELETE base/:id` remove (204; 404 se não existe).
 */
import type { CrudHttpRequest, CrudHttpResponse, CrudItem, CrudResource, CrudResourceState, HeaderEntry } from './types';

export const CRUD_DEFAULT_ID_FIELD = 'id';

/** Métodos aceitos no recurso (vai no `Allow` do 405 e no preflight). */
const COLLECTION_METHODS = ['GET', 'HEAD', 'POST', 'OPTIONS'];
const ITEM_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

const JSON_CONTENT_TYPE: HeaderEntry = { name: 'Content-Type', value: 'application/json; charset=utf-8' };

export interface CrudOutcome {
  response: CrudHttpResponse;
  state: CrudResourceState;
  /** Os dados mudaram (precisa gravar). */
  isChanged: boolean;
}

function isPlainObject(value: unknown): value is CrudItem {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getCrudIdField(crud: Pick<CrudResource, 'idField'>): string {
  return crud.idField?.trim() || CRUD_DEFAULT_ID_FIELD;
}

/** Lista do seed; undefined se não é JSON de uma lista de objetos. Seed vazio = lista vazia. */
export function parseCrudSeed(seed: string): CrudItem[] | undefined {
  if (!seed.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(seed);
    return Array.isArray(parsed) && parsed.every(isPlainObject) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Maior id numérico da lista + 1 (1 se não há nenhum). */
function getNextNumericId(items: CrudItem[], idField: string): number {
  const numericIds = items.map((item) => Number(item[idField])).filter((id) => Number.isFinite(id));
  return numericIds.length ? Math.floor(Math.max(...numericIds)) + 1 : 1;
}

/** Estado novo a partir do seed (seed inválido vira lista vazia: a validação já não deixa salvar). */
export function createCrudState(crud: CrudResource): CrudResourceState {
  const items = parseCrudSeed(crud.seed) ?? [];
  return { seed: crud.seed, items: structuredClone(items), nextId: getNextNumericId(items, getCrudIdField(crud)) };
}

/** Estado guardado, ou um novo do seed quando não existe ou o seed da regra mudou. */
export function getCrudStateForRule(crud: CrudResource, stored: CrudResourceState | undefined): CrudResourceState {
  return stored && stored.seed === crud.seed ? stored : createCrudState(crud);
}

/** Estado com a lista trocada pelo painel (o próximo id acompanha os ids novos). */
export function replaceCrudItems(crud: CrudResource, state: CrudResourceState, items: CrudItem[]): CrudResourceState {
  return { seed: state.seed, items: structuredClone(items), nextId: Math.max(state.nextId, getNextNumericId(items, getCrudIdField(crud))) };
}

/** Caminho base normalizado: só o caminho (aceita URL completa), com `/` no começo e sem `/` no fim. */
export function normalizeCrudBasePath(basePath: string): string {
  let path = basePath.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      // Fica como está: a validação avisa.
    }
  }
  path = path.split(/[?#]/)[0];
  if (!path.startsWith('/')) path = `/${path}`;
  return path.replace(/\/+$/, '');
}

export type CrudTarget = { kind: 'collection' } | { kind: 'item'; id: string };

/**
 * A chamada é para a lista ou para um item? O caminho base pode estar em qualquer ponto do caminho
 * (`/v1/api/users/3`). undefined = fora do recurso (sub-rotas como `/api/users/3/posts` não existem).
 */
export function getCrudTarget(basePath: string, url: string): CrudTarget | undefined {
  let pathname: string;
  try {
    pathname = new URL(url, 'http://localhost').pathname.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
  const base = normalizeCrudBasePath(basePath);
  if (base === '') return undefined;
  if (pathname.endsWith(base)) return { kind: 'collection' };
  const index = pathname.lastIndexOf(`${base}/`);
  if (index < 0) return undefined;
  const rest = pathname.slice(index + base.length + 1);
  if (!rest || rest.includes('/')) return undefined;
  try {
    return { kind: 'item', id: decodeURIComponent(rest) };
  } catch {
    return { kind: 'item', id: rest };
  }
}

function buildJsonResponse(status: number, body: unknown, extraHeaders: HeaderEntry[] = []): CrudHttpResponse {
  return { status, headers: [JSON_CONTENT_TYPE, ...extraHeaders], body: body === undefined ? '' : JSON.stringify(body) };
}

function buildErrorResponse(status: number, message: string, extraHeaders: HeaderEntry[] = []): CrudHttpResponse {
  return buildJsonResponse(status, { error: message }, extraHeaders);
}

function getHeaderValue(headers: HeaderEntry[] | undefined, name: string): string | undefined {
  return headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

/** Filtros `?campo=valor` (vários valores do mesmo campo = qualquer um) e paginação `_page`/`_limit`. */
export function filterCrudItems(items: CrudItem[], searchParams: URLSearchParams): { items: CrudItem[]; total: number } {
  const filters = new Map<string, string[]>();
  for (const [name, value] of searchParams) {
    if (name.startsWith('_')) continue;
    filters.set(name, [...(filters.get(name) ?? []), value]);
  }
  const filtered = items.filter((item) => [...filters].every(([name, values]) => {
    const fieldValue = item[name];
    return fieldValue !== undefined && values.includes(typeof fieldValue === 'string' ? fieldValue : JSON.stringify(fieldValue));
  }));
  const limit = Number(searchParams.get('_limit'));
  if (!Number.isInteger(limit) || limit < 1) return { items: filtered, total: filtered.length };
  const page = Math.max(1, Math.floor(Number(searchParams.get('_page')) || 1));
  return { items: filtered.slice((page - 1) * limit, page * limit), total: filtered.length };
}

function findItemIndex(items: CrudItem[], idField: string, id: string): number {
  return items.findIndex((item) => item[idField] !== undefined && String(item[idField]) === id);
}

/** Body da requisição como objeto JSON; undefined se não for. */
function parseRequestObject(bodyText: string | undefined): CrudItem | undefined {
  if (!bodyText?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Responde a chamada e devolve o estado seguinte (o mesmo objeto, sem `isChanged`, quando só leu).
 * `createUuid` é injetável para os testes.
 */
export function applyCrudRequest(
  crud: CrudResource,
  state: CrudResourceState,
  request: CrudHttpRequest,
  createUuid: () => string = () => crypto.randomUUID(),
): CrudOutcome {
  const unchanged = (response: CrudHttpResponse): CrudOutcome => ({ response, state, isChanged: false });
  const target = getCrudTarget(crud.basePath, request.url);
  if (!target) return unchanged(buildErrorResponse(404, 'Not found'));
  const method = request.method.toUpperCase();
  const idField = getCrudIdField(crud);
  const allowed = target.kind === 'collection' ? COLLECTION_METHODS : ITEM_METHODS;

  if (method === 'OPTIONS') {
    return unchanged({
      status: 204,
      headers: [
        { name: 'Allow', value: allowed.join(', ') },
        { name: 'Access-Control-Allow-Methods', value: allowed.join(', ') },
        { name: 'Access-Control-Allow-Headers', value: getHeaderValue(request.headers, 'Access-Control-Request-Headers') || 'Content-Type' },
      ],
      body: '',
    });
  }
  if (!allowed.includes(method)) {
    return unchanged(buildErrorResponse(405, 'Method not allowed', [{ name: 'Allow', value: allowed.join(', ') }]));
  }

  if (target.kind === 'collection') {
    if (method === 'GET' || method === 'HEAD') {
      let searchParams: URLSearchParams;
      try {
        searchParams = new URL(request.url, 'http://localhost').searchParams;
      } catch {
        searchParams = new URLSearchParams();
      }
      const { items, total } = filterCrudItems(state.items, searchParams);
      return unchanged(buildJsonResponse(200, items, [
        { name: 'X-Total-Count', value: String(total) },
        { name: 'Access-Control-Expose-Headers', value: 'X-Total-Count, Location' },
      ]));
    }
    // POST
    const body = parseRequestObject(request.bodyText);
    if (!body) return unchanged(buildErrorResponse(400, 'Body must be a JSON object'));
    const providedId = body[idField];
    const hasProvidedId = providedId !== undefined && providedId !== null && providedId !== '';
    if (hasProvidedId && findItemIndex(state.items, idField, String(providedId)) >= 0) {
      return unchanged(buildErrorResponse(409, 'Id already exists'));
    }
    let nextId = state.nextId;
    let id: unknown = providedId;
    if (!hasProvidedId) {
      if (crud.idType === 'uuid') {
        id = createUuid();
      } else {
        id = nextId;
        nextId += 1;
      }
    } else if (typeof providedId === 'number' && Number.isFinite(providedId)) {
      nextId = Math.max(nextId, Math.floor(providedId) + 1);
    }
    const item: CrudItem = { ...body, [idField]: id };
    const location = `${normalizeCrudBasePath(crud.basePath)}/${encodeURIComponent(String(id))}`;
    return {
      response: buildJsonResponse(201, item, [
        { name: 'Location', value: location },
        { name: 'Access-Control-Expose-Headers', value: 'X-Total-Count, Location' },
      ]),
      state: { seed: state.seed, items: [...state.items, item], nextId },
      isChanged: true,
    };
  }

  const index = findItemIndex(state.items, idField, target.id);
  if (index < 0) return unchanged(buildErrorResponse(404, 'Not found'));
  const current = state.items[index];
  if (method === 'GET' || method === 'HEAD') return unchanged(buildJsonResponse(200, current));
  if (method === 'DELETE') {
    return {
      response: { status: 204, headers: [], body: '' },
      state: { ...state, items: state.items.filter((_, i) => i !== index) },
      isChanged: true,
    };
  }
  // PUT troca o item inteiro; PATCH mescla. O id é sempre o da URL (o item continua o mesmo).
  const body = parseRequestObject(request.bodyText);
  if (!body) return unchanged(buildErrorResponse(400, 'Body must be a JSON object'));
  const updated: CrudItem = method === 'PUT'
    ? { ...body, [idField]: current[idField] }
    : { ...current, ...body, [idField]: current[idField] };
  const items = state.items.slice();
  items[index] = updated;
  return { response: buildJsonResponse(200, updated), state: { ...state, items }, isChanged: true };
}
