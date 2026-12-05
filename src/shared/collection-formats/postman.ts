/**
 * Coleção do Postman (Collection v2.1; a v2.0 tem o mesmo formato) ↔ coleção do WebHuttBr, pela
 * aba Coleções. Diferente do importador de regras (importers/postman.ts, que troca as variáveis e
 * vira mocks), aqui as pastas e as variáveis são mantidas:
 *
 * - pastas → `SavedRequest.folder`; variáveis da coleção (e de pastas) → `ApiCollection.variables`;
 * - `{{x}}` → `{{vars.x}}` (definida na coleção) ou `{{env.x}}` (de um ambiente do Postman);
 * - auth Bearer/Basic/API Key (herdada de pasta/coleção) → header; body raw, urlencoded, form-data
 *   (campos de texto), GraphQL → body em texto com o Content-Type.
 * - O que fica de fora (scripts, arquivo, OAuth…) vai para o relatório.
 */
import { createSavedRequest } from '../api-collections';
import type { ApiCollection, CurlRequest, HeaderEntry, SavedRequest } from '../types';
import {
  RAW_LANGUAGE_CONTENT_TYPES, SkipReport, buildBasicAuthHeader, buildFolderTree, convertToExternalVariableReferences, convertVariableReferences,
  decodeMultipartBody, decodeUrlEncodedBody, encodeMultipartBody, encodeUrlEncodedBody, getHeaderValue,
  getRawLanguage, getString, hasHeader, isCollectionVariableName, isRecord, parseAuthorizationHeader, prepareCollectionForExport,
  type CollectionImportResult, type FolderNode, type UnknownRecord,
} from './common';

export const POSTMAN_SCHEMA_V21 = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

export function isPostmanCollectionData(data: unknown): boolean {
  if (!isRecord(data) || !isRecord(data.info) || !Array.isArray(data.item)) return false;
  const schema = getString(data.info.schema);
  return schema.includes('postman') || typeof data.info._postman_id === 'string' || typeof data.info.name === 'string';
}

// ───────────────────────────── importar ─────────────────────────────

interface ImportContext {
  variableNames: Set<string>;
  /** Valores conhecidos (para o Basic auth, que precisa do valor para codificar). */
  variableValues: Map<string, string>;
  auth?: UnknownRecord;
  folder: string[];
  report: SkipReport;
}

function readVariableList(list: unknown, into: HeaderEntry[], report: SkipReport, owner: string): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!isRecord(item) || item.disabled === true) continue;
    const name = getString(item.key ?? item.id).trim();
    if (!name) continue;
    if (!isCollectionVariableName(name)) {
      report.add({ name: owner, reason: 'unsupportedVariable', detail: name });
      continue;
    }
    if (!into.some((v) => v.name === name)) into.push({ name, value: getString(item.value) });
  }
}

/** Junta as variáveis da coleção e das pastas (o Postman deixa pasta ter variáveis em algumas versões). */
function collectVariables(items: unknown[], into: HeaderEntry[], report: SkipReport): void {
  for (const item of items) {
    if (!isRecord(item) || !Array.isArray(item.item)) continue;
    readVariableList(item.variable, into, report, getString(item.name, 'folder'));
    collectVariables(item.item, into, report);
  }
}

function convertText(text: string, context: ImportContext, itemName: string): string {
  return convertVariableReferences(text, context.variableNames, (reference) => {
    context.report.add({ name: itemName, reason: 'unsupportedVariable', detail: reference });
  });
}

function readKeyValues(list: unknown, context: ImportContext, itemName: string): Array<HeaderEntry & { type?: string }> {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is UnknownRecord => isRecord(item) && item.disabled !== true && getString(item.key).trim() !== '')
    .map((item) => ({
      name: convertText(getString(item.key).trim(), context, itemName),
      value: convertText(getString(item.value), context, itemName),
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
    }));
}

function readUrl(value: unknown, context: ImportContext, itemName: string): string {
  if (typeof value === 'string') return convertText(value.trim(), context, itemName);
  if (!isRecord(value)) return '';
  let raw = getString(value.raw);
  if (!raw) {
    const host = Array.isArray(value.host) ? value.host.map((part) => getString(part)).join('.') : getString(value.host);
    const path = Array.isArray(value.path) ? value.path.map((part) => getString(part)).join('/') : getString(value.path);
    const protocol = getString(value.protocol);
    const port = getString(value.port);
    const query = (Array.isArray(value.query) ? value.query : [])
      .filter((q): q is UnknownRecord => isRecord(q) && q.disabled !== true && getString(q.key) !== '')
      .map((q) => `${getString(q.key)}=${getString(q.value)}`).join('&');
    raw = `${protocol ? `${protocol}://` : ''}${host}${port ? `:${port}` : ''}${path ? `/${path.replace(/^\//, '')}` : ''}${query ? `?${query}` : ''}`;
  }
  // `:id` no caminho com o valor da aba Params do Postman.
  const pathVariables = new Map<string, string>();
  for (const item of Array.isArray(value.variable) ? value.variable : []) {
    if (isRecord(item) && getString(item.key) && getString(item.value)) pathVariables.set(getString(item.key), getString(item.value));
  }
  raw = raw.replace(/(?<=\/):([A-Za-z_][\w-]*)/g, (whole, name: string) => (pathVariables.has(name) ? encodeURIComponent(pathVariables.get(name)!) : whole));
  return convertText(raw.trim(), context, itemName);
}

function getAuthValue(auth: UnknownRecord, type: string, key: string): string {
  const fields = auth[type];
  if (Array.isArray(fields)) {
    const field = fields.find((item) => isRecord(item) && item.key === key);
    return isRecord(field) ? getString(field.value) : '';
  }
  return isRecord(fields) ? getString(fields[key]) : '';
}

function applyAuth(request: CurlRequest, auth: UnknownRecord | undefined, context: ImportContext, itemName: string): void {
  const type = auth ? getString(auth.type) : '';
  if (!auth || !type || type === 'noauth') return;
  const resolveKnownValue = (text: string) => text.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (whole, name: string) => context.variableValues.get(name) ?? whole);
  if (type === 'bearer') {
    const token = convertText(getAuthValue(auth, 'bearer', 'token'), context, itemName);
    if (token && !hasHeader(request.headers, 'Authorization')) request.headers.push({ name: 'Authorization', value: `Bearer ${token}` });
  } else if (type === 'basic') {
    const header = buildBasicAuthHeader(resolveKnownValue(getAuthValue(auth, 'basic', 'username')), resolveKnownValue(getAuthValue(auth, 'basic', 'password')));
    if (!header) context.report.add({ name: itemName, reason: 'basicAuthVariable' });
    else if (!hasHeader(request.headers, 'Authorization')) request.headers.push({ name: 'Authorization', value: header });
  } else if (type === 'apikey') {
    const name = convertText(getAuthValue(auth, 'apikey', 'key'), context, itemName);
    const value = convertText(getAuthValue(auth, 'apikey', 'value'), context, itemName);
    if (!name) return;
    if (getAuthValue(auth, 'apikey', 'in') === 'query') {
      request.url += `${request.url.includes('?') ? '&' : '?'}${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
    } else if (!hasHeader(request.headers, name)) {
      request.headers.push({ name, value });
    }
  } else {
    context.report.add({ name: itemName, reason: 'unsupportedAuth', detail: type });
  }
}

function setContentType(request: CurlRequest, value: string): void {
  if (!hasHeader(request.headers, 'Content-Type')) request.headers.push({ name: 'Content-Type', value });
}

function applyBody(request: CurlRequest, value: unknown, context: ImportContext, itemName: string): void {
  if (!isRecord(value) || value.disabled === true) return;
  const mode = getString(value.mode);
  switch (mode) {
    case '': return;
    case 'raw': {
      const raw = convertText(getString(value.raw), context, itemName);
      if (!raw) return;
      request.body = raw;
      const options = isRecord(value.options) && isRecord(value.options.raw) ? value.options.raw : {};
      const language = getString(options.language);
      if (RAW_LANGUAGE_CONTENT_TYPES[language] && language !== 'text') setContentType(request, RAW_LANGUAGE_CONTENT_TYPES[language]);
      return;
    }
    case 'urlencoded': {
      const fields = readKeyValues(value.urlencoded, context, itemName);
      if (!fields.length) return;
      request.body = encodeUrlEncodedBody(fields);
      setContentType(request, 'application/x-www-form-urlencoded');
      return;
    }
    case 'formdata': {
      const fields = readKeyValues(value.formdata, context, itemName);
      const files = fields.filter((field) => field.type === 'file');
      for (const file of files) context.report.add({ name: itemName, reason: 'formDataFile', detail: file.name });
      const textFields = fields.filter((field) => field.type !== 'file').map(({ name, value: fieldValue }) => ({ name, value: fieldValue }));
      if (!textFields.length) return;
      const multipart = encodeMultipartBody(textFields);
      request.body = multipart.body;
      request.headers = request.headers.filter((h) => h.name.toLowerCase() !== 'content-type');
      request.headers.push({ name: 'Content-Type', value: multipart.contentType });
      return;
    }
    case 'graphql': {
      const graphql = isRecord(value.graphql) ? value.graphql : {};
      let variables: unknown;
      try {
        const text = convertText(getString(graphql.variables), context, itemName).trim();
        variables = text ? JSON.parse(text) : undefined;
      } catch {
        variables = undefined;
      }
      request.body = JSON.stringify({ query: convertText(getString(graphql.query), context, itemName), ...(variables ? { variables } : {}) });
      setContentType(request, 'application/json');
      return;
    }
    default:
      context.report.add({ name: itemName, reason: 'unsupportedBody', detail: mode });
  }
}

function convertRequest(value: unknown, context: ImportContext, itemName: string): CurlRequest | undefined {
  if (typeof value === 'string') return { url: convertText(value.trim(), context, itemName), method: 'GET', headers: [] };
  if (!isRecord(value)) return undefined;
  const headers = typeof value.header === 'string'
    ? value.header.split('\n').map((line) => line.split(/:(.*)/s)).filter(([name]) => name?.trim())
      .map(([name, rest]) => ({ name: name.trim(), value: convertText((rest ?? '').trim(), context, itemName) }))
    : readKeyValues(value.header, context, itemName).map(({ name, value: headerValue }) => ({ name, value: headerValue }));
  const request: CurlRequest = { url: readUrl(value.url, context, itemName), method: getString(value.method, 'GET').toUpperCase() || 'GET', headers };
  if (!request.url) return undefined;
  applyBody(request, value.body, context, itemName);
  const auth = isRecord(value.auth) ? (getString(value.auth.type) === 'inherit' ? context.auth : value.auth) : context.auth;
  applyAuth(request, auth, context, itemName);
  return request;
}

function hasScripts(item: UnknownRecord): boolean {
  return Array.isArray(item.event) && item.event.some((event) => isRecord(event) && isRecord(event.script)
    && (Array.isArray(event.script.exec) ? event.script.exec.some((line) => getString(line).trim()) : getString(event.script.exec).trim() !== ''));
}

/** Coleção do Postman → coleção do WebHuttBr (com pastas e variáveis) e o relatório. */
export function importPostmanCollection(data: unknown): CollectionImportResult {
  const report = new SkipReport();
  if (!isPostmanCollectionData(data)) return { collections: [], skipped: [] };
  const root = data as UnknownRecord & { info: UnknownRecord; item: unknown[] };
  const name = getString(root.info.name).trim() || 'Postman';
  const variables: HeaderEntry[] = [];
  readVariableList(root.variable, variables, report, name);
  collectVariables(root.item, variables, report);
  if (hasScripts(root)) report.add({ name, reason: 'scripts' });
  const requests: SavedRequest[] = [];

  const visit = (items: unknown[], context: ImportContext) => {
    for (const item of items) {
      if (!isRecord(item)) continue;
      const itemName = getString(item.name).trim();
      if (Array.isArray(item.item)) {
        if (hasScripts(item)) report.add({ name: itemName || 'folder', reason: 'scripts' });
        visit(item.item, {
          ...context,
          auth: isRecord(item.auth) && getString(item.auth.type) !== 'inherit' ? item.auth : context.auth,
          folder: itemName ? [...context.folder, itemName] : context.folder,
        });
        continue;
      }
      const fullName = [...context.folder, itemName || 'Request'].join(' / ');
      const request = convertRequest(item.request, context, fullName);
      if (!request) {
        report.add({ name: fullName, reason: 'invalidRule', detail: 'url' });
        continue;
      }
      if (hasScripts(item)) report.add({ name: fullName, reason: 'scripts' });
      const saved = createSavedRequest(itemName || 'Request', request);
      requests.push(context.folder.length ? { ...saved, folder: context.folder } : saved);
    }
  };
  visit(root.item, {
    variableNames: new Set(variables.map((v) => v.name)),
    variableValues: new Map(variables.map((v) => [v.name, v.value])),
    auth: isRecord(root.auth) ? root.auth : undefined,
    folder: [],
    report,
  });
  const collection: ApiCollection = { id: crypto.randomUUID(), name, requests, ...(variables.length ? { variables } : {}) };
  return { collections: requests.length || variables.length ? [collection] : [], skipped: report.items };
}

// ───────────────────────────── exportar ─────────────────────────────

const toPostmanText = (text: string) => convertToExternalVariableReferences(text, (name) => `{{${name}}}`);

function buildPostmanRequest(request: CurlRequest): UnknownRecord {
  const authorization = getHeaderValue(request.headers, 'Authorization');
  const auth = authorization ? parseAuthorizationHeader(toPostmanText(authorization)) : undefined;
  const headers = request.headers.filter((h) => !(auth && h.name.toLowerCase() === 'authorization'));
  const contentType = getHeaderValue(request.headers, 'Content-Type') ?? '';
  const result: UnknownRecord = {
    method: request.method || 'GET',
    header: headers.map((h) => ({ key: toPostmanText(h.name), value: toPostmanText(h.value), type: 'text' })),
    url: buildPostmanUrl(toPostmanText(request.url)),
  };
  if (auth?.type === 'bearer') result.auth = { type: 'bearer', bearer: [{ key: 'token', value: auth.token, type: 'string' }] };
  if (auth?.type === 'basic') {
    result.auth = { type: 'basic', basic: [{ key: 'username', value: auth.username, type: 'string' }, { key: 'password', value: auth.password, type: 'string' }] };
  }
  if (request.body !== undefined && request.body !== '') {
    const body = toPostmanText(request.body);
    const multipart = /multipart\/form-data/i.test(contentType) ? decodeMultipartBody(body, contentType) : undefined;
    if (/application\/x-www-form-urlencoded/i.test(contentType)) {
      result.body = { mode: 'urlencoded', urlencoded: decodeUrlEncodedBody(body).map((f) => ({ key: f.name, value: f.value, type: 'text' })) };
    } else if (multipart) {
      // O Postman monta a fronteira sozinho: o Content-Type com a fronteira antiga sai.
      result.header = (result.header as UnknownRecord[]).filter((h) => getString(h.key).toLowerCase() !== 'content-type');
      result.body = { mode: 'formdata', formdata: multipart.map((f) => ({ key: f.name, value: f.value, type: 'text' })) };
    } else {
      result.body = { mode: 'raw', raw: body, options: { raw: { language: getRawLanguage(contentType) } } };
    }
  }
  return result;
}

function buildPostmanUrl(raw: string): UnknownRecord {
  const url: UnknownRecord = { raw };
  const match = /^(?:(https?):\/\/)?([^/?#]*)([^?#]*)(?:\?([^#]*))?/.exec(raw);
  if (!match) return url;
  const [, protocol, hostPort, path, query] = match;
  const [host, port] = hostPort.startsWith('{{') ? [hostPort, ''] : hostPort.split(/:(?=\d+$)/);
  if (protocol) url.protocol = protocol;
  if (host) url.host = host.startsWith('{{') ? [host] : host.split('.');
  if (port) url.port = port;
  if (path) url.path = path.split('/').filter(Boolean);
  if (query) url.query = query.split('&').filter(Boolean).map((pair) => {
    const [key, ...rest] = pair.split('=');
    return { key, value: rest.join('=') };
  });
  return url;
}

function buildPostmanItems(node: FolderNode<SavedRequest>): UnknownRecord[] {
  return [
    ...node.folders.map((folder) => ({ name: folder.name, item: buildPostmanItems(folder) })),
    ...node.items.map((saved) => ({ name: saved.name, request: buildPostmanRequest(saved.request), response: [] })),
  ];
}

/**
 * Coleção do WebHuttBr → arquivo Collection v2.1 do Postman. Variáveis da coleção vão em
 * `variable`; as do ambiente (`{{env.x}}`) viram `{{x}}` e ficam para um ambiente do Postman
 * (uma variável vazia na coleção voltaria como variável da coleção e apagaria o valor do ambiente).
 */
export function exportPostmanCollection(source: ApiCollection, options: { isMaskEnabled: boolean }): UnknownRecord {
  const collection = prepareCollectionForExport(source, options.isMaskEnabled);
  const variables = collection.variables ?? [];
  return {
    info: { _postman_id: crypto.randomUUID(), name: collection.name, schema: POSTMAN_SCHEMA_V21 },
    item: buildPostmanItems(buildFolderTree(collection.requests)),
    ...(variables.length ? { variable: variables.map((v) => ({ key: v.name, value: v.value, type: 'string' })) } : {}),
  };
}
