/**
 * Importa coleções do Postman (Export → Collection v2.1; a v2.0 tem o mesmo formato e também
 * serve). A v1 (`requests[]` sem `item`) não é suportada.
 *
 * - Variáveis da coleção (`variable`) e da URL (`:id` com valor) são trocadas; as que ficarem
 *   (`{{baseUrl}}` de um ambiente que não veio no arquivo) seguem no texto.
 * - Autenticação Bearer, Basic e API Key (no header ou na query), herdada de pasta/coleção, vira
 *   header/param.
 * - Body raw, urlencoded e GraphQL; form-data e arquivo ficam de fora (aviso).
 * - Pela importação de regras, cada requisição com exemplo de resposta salvo vira uma regra de
 *   mock (o primeiro exemplo) e as outras entram numa coleção de API. Pela aba Coleções, tudo
 *   entra na coleção.
 */
import { buildRulePartialFromExchange, getUrlWithoutQuery } from '../capture-to-rule';
import { encodeTextToBase64 } from '../base64';
import { createSavedRequest } from '../api-collections';
import type { ApiCollection, CurlRequest, HeaderEntry, Rule, SavedRequest } from '../types';
import {
  addValidatedRule, createImportedGroup, escapeRegex, getString, isRecord,
  type ExternalImportResult, type UnknownRecord,
} from './import-result';
import { createEmptyRule } from '../storage';

export function isPostmanCollection(data: unknown): boolean {
  if (!isRecord(data) || !isRecord(data.info) || !Array.isArray(data.item)) return false;
  const schema = getString(data.info.schema);
  return schema.includes('postman') || typeof data.info._postman_id === 'string' || typeof data.info.name === 'string';
}

type Variables = Map<string, string>;

function readVariables(list: unknown, into: Variables = new Map()): Variables {
  if (!Array.isArray(list)) return into;
  for (const item of list) {
    if (!isRecord(item) || item.disabled === true) continue;
    const key = getString(item.key ?? item.id).trim();
    if (key) into.set(key, getString(item.value));
  }
  return into;
}

function resolveVariables(text: string, variables: Variables): string {
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, name: string) => variables.get(name) ?? whole);
}

/** Pares chave/valor do Postman (`header`, `query`, `urlencoded`), sem os desligados. */
function readKeyValues(list: unknown, variables: Variables): HeaderEntry[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is UnknownRecord => isRecord(item) && item.disabled !== true && getString(item.key).trim() !== '')
    .map((item) => ({ name: resolveVariables(getString(item.key).trim(), variables), value: resolveVariables(getString(item.value), variables) }));
}

/** Header em texto (v2.0 aceita `"Content-Type: application/json\n..."`). */
function readHeaders(value: unknown, variables: Variables): HeaderEntry[] {
  if (typeof value === 'string') {
    return value.split('\n').map((line) => line.split(/:(.*)/s)).filter(([name]) => name?.trim())
      .map(([name, rest]) => ({ name: name.trim(), value: resolveVariables((rest ?? '').trim(), variables) }));
  }
  return readKeyValues(value, variables);
}

/** URL da requisição: `raw` (com as variáveis da URL trocadas) ou montada das partes. */
function readUrl(value: unknown, variables: Variables): string {
  if (typeof value === 'string') return resolveVariables(value, variables).trim();
  if (!isRecord(value)) return '';
  let raw = getString(value.raw);
  if (!raw) {
    const host = Array.isArray(value.host) ? value.host.map((part) => getString(part)).join('.') : getString(value.host);
    const path = Array.isArray(value.path) ? value.path.map((part) => getString(part)).join('/') : getString(value.path);
    const protocol = getString(value.protocol);
    const port = getString(value.port);
    const query = readKeyValues(value.query, new Map()).map((q) => `${q.name}=${q.value}`).join('&');
    raw = `${protocol ? `${protocol}://` : ''}${host}${port ? `:${port}` : ''}${path ? `/${path.replace(/^\//, '')}` : ''}${query ? `?${query}` : ''}`;
  }
  // `:id` no caminho com valor salvo na aba Params do Postman.
  const pathVariables = readVariables(value.variable);
  raw = raw.replace(/(?<=\/):([A-Za-z_][\w-]*)/g, (whole, name: string) => (pathVariables.get(name) ? encodeURIComponent(pathVariables.get(name)!) : whole));
  return resolveVariables(raw, variables).trim();
}

/** Valor de um campo da autenticação: v2.1 é lista `[{key, value}]`; v2.0, objeto. */
function getAuthValue(auth: UnknownRecord, type: string, key: string, variables: Variables): string {
  const fields = auth[type];
  if (Array.isArray(fields)) {
    const field = fields.find((item) => isRecord(item) && item.key === key);
    return isRecord(field) ? resolveVariables(getString(field.value), variables) : '';
  }
  return isRecord(fields) ? resolveVariables(getString(fields[key]), variables) : '';
}

interface Context {
  variables: Variables;
  /** Autenticação herdada (pasta ou coleção). */
  auth?: UnknownRecord;
  /** Caminho das pastas, para o nome da requisição. */
  path: string[];
}

function applyAuth(request: CurlRequest, auth: UnknownRecord | undefined, variables: Variables): void {
  if (!auth) return;
  const type = getString(auth.type);
  const hasHeader = (name: string) => request.headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
  if (type === 'bearer') {
    const token = getAuthValue(auth, 'bearer', 'token', variables);
    if (token && !hasHeader('Authorization')) request.headers.push({ name: 'Authorization', value: `Bearer ${token}` });
  } else if (type === 'basic') {
    const username = getAuthValue(auth, 'basic', 'username', variables);
    const password = getAuthValue(auth, 'basic', 'password', variables);
    if ((username || password) && !hasHeader('Authorization')) {
      request.headers.push({ name: 'Authorization', value: `Basic ${encodeTextToBase64(`${username}:${password}`)}` });
    }
  } else if (type === 'apikey') {
    const name = getAuthValue(auth, 'apikey', 'key', variables);
    const value = getAuthValue(auth, 'apikey', 'value', variables);
    if (!name) return;
    if (getAuthValue(auth, 'apikey', 'in', variables) === 'query') {
      try {
        const url = new URL(request.url);
        url.searchParams.set(name, value);
        request.url = url.toString();
      } catch {
        request.url += `${request.url.includes('?') ? '&' : '?'}${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
      }
    } else if (!hasHeader(name)) {
      request.headers.push({ name, value });
    }
  }
}

interface ConvertedRequest {
  request: CurlRequest;
  /** O body era form-data/arquivo e ficou de fora. */
  isBodyDropped: boolean;
}

function convertPostmanRequest(value: unknown, context: Context): ConvertedRequest | undefined {
  const variables = context.variables;
  if (typeof value === 'string') return { request: { url: resolveVariables(value, variables), method: 'GET', headers: [] }, isBodyDropped: false };
  if (!isRecord(value)) return undefined;
  const request: CurlRequest = {
    url: readUrl(value.url, variables),
    method: getString(value.method, 'GET').toUpperCase() || 'GET',
    headers: readHeaders(value.header, variables),
  };
  if (!request.url) return undefined;
  let isBodyDropped = false;
  const body = isRecord(value.body) && value.body.disabled !== true ? value.body : undefined;
  const setContentType = (type: string) => {
    if (!request.headers.some((h) => h.name.toLowerCase() === 'content-type')) request.headers.push({ name: 'Content-Type', value: type });
  };
  switch (body ? getString(body.mode) : '') {
    case 'raw': {
      const raw = resolveVariables(getString(body!.raw), variables);
      if (raw) {
        request.body = raw;
        const options = isRecord(body!.options) && isRecord(body!.options.raw) ? body!.options.raw : {};
        if (getString(options.language) === 'json') setContentType('application/json');
      }
      break;
    }
    case 'urlencoded': {
      const fields = readKeyValues(body!.urlencoded, variables);
      if (fields.length) {
        request.body = fields.map((f) => `${encodeURIComponent(f.name)}=${encodeURIComponent(f.value)}`).join('&');
        setContentType('application/x-www-form-urlencoded');
      }
      break;
    }
    case 'graphql': {
      const graphql = isRecord(body!.graphql) ? body!.graphql : {};
      let graphqlVariables: unknown;
      try {
        graphqlVariables = getString(graphql.variables).trim() ? JSON.parse(resolveVariables(getString(graphql.variables), variables)) : undefined;
      } catch {
        graphqlVariables = undefined;
      }
      request.body = JSON.stringify({ query: resolveVariables(getString(graphql.query), variables), ...(graphqlVariables ? { variables: graphqlVariables } : {}) });
      setContentType('application/json');
      break;
    }
    case 'formdata': case 'file':
      isBodyDropped = true;
      break;
  }
  const auth = isRecord(value.auth) ? (getString(value.auth.type) === 'inherit' ? context.auth : value.auth) : context.auth;
  applyAuth(request, auth && getString(auth.type) !== 'noauth' ? auth : undefined, variables);
  return { request, isBodyDropped };
}

/**
 * Casamento da regra de mock. URL concreta: "contém" a URL sem query (como o HAR). Com variável
 * que sobrou (`{{baseUrl}}`) ou parâmetro de caminho (`:id`): regex com curinga no lugar deles.
 */
function buildMockMatch(url: string): Pick<Rule['match'], 'url' | 'matchType'> {
  const base = url.split(/[?#]/)[0];
  if (!/\{\{[^}]+\}\}|(?<=\/):[A-Za-z_]/.test(base)) return { url: getUrlWithoutQuery(url), matchType: 'contains' };
  let regex = '';
  let lastIndex = 0;
  for (const match of base.matchAll(/\{\{[^}]+\}\}|(?<=\/):[A-Za-z_][\w-]*/g)) {
    regex += escapeRegex(base.slice(lastIndex, match.index)) + (match[0].startsWith('{{') ? '.*?' : '[^/?#]+');
    lastIndex = match.index! + match[0].length;
  }
  regex += escapeRegex(base.slice(lastIndex));
  return { url: `^${regex}(?:[?#].*)?$`, matchType: 'regex' };
}

function buildMockRule(name: string, request: CurlRequest, example: UnknownRecord, variables: Variables, groupId: string): Rule {
  const headers = readHeaders(example.header, variables);
  const contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  const status = typeof example.code === 'number' ? example.code : 200;
  const partial = buildRulePartialFromExchange(
    {
      id: '', tabId: -1, source: 'page', resourceType: 'fetch', startedAt: 0,
      request: { url: request.url, method: request.method, headers: request.headers, hasBody: request.body !== undefined },
      response: { status, statusText: getString(example.status), headers, mimeType: contentType, hasBody: true, isBinary: false, bodyTruncated: false },
    },
    { id: '', requestBody: request.body, responseBody: getString(example.body) },
    { mode: 'mock', scope: { type: 'global' } },
  );
  return createEmptyRule({ ...partial, name, groupId, match: { ...buildMockMatch(request.url), methods: [request.method] } });
}

export interface PostmanImportOptions {
  /** Requisições com exemplo de resposta viram regras de mock (importação de regras). */
  examplesAsRules: boolean;
  /** Nome do grupo das regras de mock. */
  groupName: string;
}

/** Converte a coleção do Postman em regras de mock (opcional) e numa coleção de API. */
export function convertPostmanCollection(data: unknown, options: PostmanImportOptions): ExternalImportResult {
  const result: ExternalImportResult = { format: 'postman', groups: [], rules: [], collections: [], skipped: [] };
  if (!isPostmanCollection(data)) return result;
  const root = data as UnknownRecord & { info: UnknownRecord; item: unknown[] };
  const collection: ApiCollection = { id: crypto.randomUUID(), name: getString(root.info.name).trim() || 'Postman', requests: [] };
  const group = createImportedGroup(options.groupName);
  const mockRules: Rule[] = [];

  const visit = (items: unknown[], context: Context) => {
    for (const item of items) {
      if (!isRecord(item)) continue;
      const name = getString(item.name).trim();
      if (Array.isArray(item.item)) {
        visit(item.item, {
          variables: readVariables(item.variable, new Map(context.variables)),
          auth: isRecord(item.auth) && getString(item.auth.type) !== 'inherit' ? item.auth : context.auth,
          path: name ? [...context.path, name] : context.path,
        });
        continue;
      }
      const converted = convertPostmanRequest(item.request, context);
      const fullName = [...context.path, name || 'Request'].join(' / ');
      if (!converted) {
        result.skipped.push({ name: fullName, reason: 'invalidRule', detail: 'url' });
        continue;
      }
      if (converted.isBodyDropped) result.skipped.push({ name: fullName, reason: 'formDataBody' });
      const examples = (Array.isArray(item.response) ? item.response : []).filter(isRecord);
      if (options.examplesAsRules && examples.length > 0) {
        mockRules.push(buildMockRule(fullName, converted.request, examples[0], context.variables, group.id));
        if (examples.length > 1) result.skipped.push({ name: fullName, reason: 'extraExample', detail: String(examples.length - 1) });
      } else {
        const saved: SavedRequest = createSavedRequest(fullName, converted.request);
        collection.requests.push(saved);
      }
    }
  };
  visit(root.item, { variables: readVariables(root.variable), auth: isRecord(root.auth) ? root.auth : undefined, path: [] });

  // Como no HAR: URLs mais longas (mais específicas) primeiro, já que vale a primeira que casa.
  mockRules.sort((a, b) => b.match.url.length - a.match.url.length).forEach((rule) => addValidatedRule(rule, result));
  if (result.rules.length) result.groups.push(group);
  if (collection.requests.length) result.collections.push(collection);
  return result;
}
