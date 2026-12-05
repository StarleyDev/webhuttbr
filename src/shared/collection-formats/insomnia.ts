/**
 * Exportação do Insomnia (Export Data → Insomnia v4, JSON) ↔ coleção do WebHuttBr.
 *
 * - Cada workspace vira uma coleção; `request_group` vira pasta (`SavedRequest.folder`).
 * - O ambiente base do workspace (e o de cada pasta) vira variáveis da coleção; sub-ambientes
 *   (Dev, Prod…) ficam de fora, no relatório (cadastre-os em Configurações → Ambientes).
 * - `{{ _.x }}`/`{{x}}` → `{{vars.x}}` ou `{{env.x}}`; template tags (`{% … %}`) ficam no relatório.
 * - Auth Basic/Bearer → header; body JSON/texto, urlencoded e multipart (campos de texto).
 */
import { createSavedRequest } from '../api-collections';
import type { ApiCollection, CurlRequest, HeaderEntry, SavedRequest } from '../types';
import {
  SkipReport, buildBasicAuthHeader, buildFolderTree, convertToExternalVariableReferences, convertVariableReferences, decodeMultipartBody,
  decodeUrlEncodedBody, encodeMultipartBody, encodeUrlEncodedBody, getHeaderValue, getString, hasHeader,
  isCollectionVariableName, isRecord, parseAuthorizationHeader, prepareCollectionForExport,
  type CollectionImportResult, type FolderNode, type UnknownRecord,
} from './common';

export function isInsomniaExport(data: unknown): boolean {
  return isRecord(data) && data._type === 'export' && Array.isArray(data.resources)
    && (data.__export_format === 4 || data.__export_format === '4');
}

interface Resource extends UnknownRecord {
  _id: string;
  _type: string;
  parentId: string | null;
}

function isResource(value: unknown): value is Resource {
  return isRecord(value) && typeof value._id === 'string' && typeof value._type === 'string'
    && (value.parentId === null || value.parentId === undefined || typeof value.parentId === 'string');
}

/** Variáveis de um ambiente (só valores simples no 1º nível; objetos aninhados vão para o relatório). */
function readEnvironmentData(data: unknown, into: HeaderEntry[], report: SkipReport, owner: string): void {
  if (!isRecord(data)) return;
  for (const [name, value] of Object.entries(data)) {
    if (!isCollectionVariableName(name)) {
      report.add({ name: owner, reason: 'unsupportedVariable', detail: name });
      continue;
    }
    if (typeof value === 'object' && value !== null) {
      report.add({ name: owner, reason: 'nestedVariable', detail: name });
      continue;
    }
    if (!into.some((v) => v.name === name)) into.push({ name, value: getString(value) });
  }
}

interface ImportContext {
  variableNames: Set<string>;
  variableValues: Map<string, string>;
  report: SkipReport;
}

function convertText(text: string, context: ImportContext, itemName: string): string {
  if (/\{%[\s\S]*?%\}/.test(text)) context.report.add({ name: itemName, reason: 'templateTag', detail: /\{%\s*(\w+)/.exec(text)?.[1] ?? '' });
  return convertVariableReferences(text, context.variableNames, (reference) => {
    context.report.add({ name: itemName, reason: 'unsupportedVariable', detail: reference });
  });
}

function readPairs(list: unknown, context: ImportContext, itemName: string): Array<HeaderEntry & { type?: string }> {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is UnknownRecord => isRecord(item) && item.disabled !== true && getString(item.name).trim() !== '')
    .map((item) => ({
      name: convertText(getString(item.name).trim(), context, itemName),
      value: convertText(getString(item.value), context, itemName),
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
    }));
}

function setContentType(request: CurlRequest, value: string): void {
  if (!hasHeader(request.headers, 'Content-Type')) request.headers.push({ name: 'Content-Type', value });
}

function applyBody(request: CurlRequest, body: unknown, context: ImportContext, itemName: string): void {
  if (!isRecord(body)) return;
  const mimeType = getString(body.mimeType);
  if (mimeType === 'application/x-www-form-urlencoded') {
    const fields = readPairs(body.params, context, itemName);
    if (!fields.length) return;
    request.body = encodeUrlEncodedBody(fields);
    setContentType(request, mimeType);
  } else if (mimeType === 'multipart/form-data') {
    const fields = readPairs(body.params, context, itemName);
    for (const file of fields.filter((field) => field.type === 'file')) context.report.add({ name: itemName, reason: 'formDataFile', detail: file.name });
    const textFields = fields.filter((field) => field.type !== 'file').map(({ name, value }) => ({ name, value }));
    if (!textFields.length) return;
    const multipart = encodeMultipartBody(textFields);
    request.body = multipart.body;
    request.headers = request.headers.filter((h) => h.name.toLowerCase() !== 'content-type');
    request.headers.push({ name: 'Content-Type', value: multipart.contentType });
  } else if (mimeType === 'application/octet-stream' || typeof body.fileName === 'string') {
    context.report.add({ name: itemName, reason: 'unsupportedBody', detail: 'file' });
  } else if (typeof body.text === 'string' && body.text !== '') {
    request.body = convertText(body.text, context, itemName);
    // GraphQL do Insomnia guarda {query, variables} em JSON e manda como application/json.
    if (mimeType) setContentType(request, mimeType === 'application/graphql' ? 'application/json' : mimeType);
  }
}

function applyAuth(request: CurlRequest, auth: unknown, context: ImportContext, itemName: string): void {
  if (!isRecord(auth) || auth.disabled === true) return;
  const type = getString(auth.type);
  if (!type || type === 'none') return;
  const resolveKnownValue = (text: string) => text.replace(/\{\{\s*(?:_\.)?([\w-]+)\s*\}\}/g, (whole, name: string) => context.variableValues.get(name) ?? whole);
  if (type === 'bearer') {
    const token = convertText(getString(auth.token), context, itemName);
    const prefix = getString(auth.prefix).trim() || 'Bearer';
    if (token && !hasHeader(request.headers, 'Authorization')) request.headers.push({ name: 'Authorization', value: `${prefix} ${token}` });
  } else if (type === 'basic') {
    const header = buildBasicAuthHeader(resolveKnownValue(getString(auth.username)), resolveKnownValue(getString(auth.password)));
    if (!header) context.report.add({ name: itemName, reason: 'basicAuthVariable' });
    else if (!hasHeader(request.headers, 'Authorization')) request.headers.push({ name: 'Authorization', value: header });
  } else if (type === 'apikey') {
    const name = convertText(getString(auth.key), context, itemName);
    const value = convertText(getString(auth.value), context, itemName);
    if (!name) return;
    if (getString(auth.addTo) === 'queryParams') request.url += `${request.url.includes('?') ? '&' : '?'}${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
    else if (!hasHeader(request.headers, name)) request.headers.push({ name, value });
  } else {
    context.report.add({ name: itemName, reason: 'unsupportedAuth', detail: type });
  }
}

function convertRequest(resource: Resource, context: ImportContext, itemName: string): CurlRequest | undefined {
  const url = convertText(getString(resource.url).trim(), context, itemName);
  if (!url) return undefined;
  const request: CurlRequest = {
    url, method: getString(resource.method, 'GET').toUpperCase() || 'GET',
    headers: readPairs(resource.headers, context, itemName).map(({ name, value }) => ({ name, value })),
  };
  const query = readPairs(resource.parameters, context, itemName);
  if (query.length) request.url += `${request.url.includes('?') ? '&' : '?'}${query.map((q) => `${q.name}=${q.value}`).join('&')}`;
  applyBody(request, resource.body, context, itemName);
  applyAuth(request, resource.authentication, context, itemName);
  return request;
}

/** Exportação do Insomnia → uma coleção por workspace (com pastas e variáveis) e o relatório. */
export function importInsomniaExport(data: unknown): CollectionImportResult {
  if (!isInsomniaExport(data)) return { collections: [], skipped: [] };
  const report = new SkipReport();
  const resources = (data as { resources: unknown[] }).resources.filter(isResource);
  const childrenOf = (parentId: string) => resources.filter((resource) => resource.parentId === parentId);
  const collections: ApiCollection[] = [];
  const workspaces = resources.filter((resource) => resource._type === 'workspace');
  for (const workspace of workspaces) {
    const name = getString(workspace.name).trim() || 'Insomnia';
    const variables: HeaderEntry[] = [];
    for (const environment of childrenOf(workspace._id).filter((resource) => resource._type === 'environment')) {
      readEnvironmentData(environment.data, variables, report, getString(environment.name, name));
      for (const subEnvironment of childrenOf(environment._id).filter((resource) => resource._type === 'environment')) {
        report.add({ name: getString(subEnvironment.name, 'environment'), reason: 'subEnvironment' });
      }
    }
    // Ambientes das pastas (Insomnia guarda em `environment` do request_group) também viram variáveis.
    const collectFolderVariables = (parentId: string) => {
      for (const folder of childrenOf(parentId).filter((resource) => resource._type === 'request_group')) {
        readEnvironmentData(folder.environment, variables, report, getString(folder.name, 'folder'));
        collectFolderVariables(folder._id);
      }
    };
    collectFolderVariables(workspace._id);
    const context: ImportContext = {
      variableNames: new Set(variables.map((v) => v.name)), variableValues: new Map(variables.map((v) => [v.name, v.value])), report,
    };
    const requests: SavedRequest[] = [];
    const visit = (parentId: string, folder: string[]) => {
      const children = childrenOf(parentId).sort((a, b) => Number(a.metaSortKey ?? 0) - Number(b.metaSortKey ?? 0));
      for (const child of children) {
        const childName = getString(child.name).trim();
        if (child._type === 'request_group') {
          visit(child._id, childName ? [...folder, childName] : folder);
          continue;
        }
        const fullName = [...folder, childName || 'Request'].join(' / ');
        if (child._type === 'grpc_request' || child._type === 'websocket_request') {
          report.add({ name: fullName, reason: 'unsupportedType', detail: child._type });
          continue;
        }
        if (child._type !== 'request') continue;
        const request = convertRequest(child, context, fullName);
        if (!request) {
          report.add({ name: fullName, reason: 'invalidRule', detail: 'url' });
          continue;
        }
        const saved = createSavedRequest(childName || 'Request', request);
        requests.push(folder.length ? { ...saved, folder } : saved);
      }
    };
    visit(workspace._id, []);
    if (requests.length || variables.length) {
      collections.push({ id: crypto.randomUUID(), name, requests, ...(variables.length ? { variables } : {}) });
    }
  }
  return { collections, skipped: report.items };
}

// ───────────────────────────── exportar ─────────────────────────────

const toInsomniaText = (text: string) => convertToExternalVariableReferences(text, (name) => `{{ _.${name} }}`);

function createResourceId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

function buildInsomniaRequest(saved: SavedRequest, parentId: string, sortKey: number): UnknownRecord {
  const request = saved.request;
  const authorizationHeader = getHeaderValue(request.headers, 'Authorization');
  const auth = authorizationHeader ? parseAuthorizationHeader(toInsomniaText(authorizationHeader)) : undefined;
  const contentType = getHeaderValue(request.headers, 'Content-Type') ?? '';
  const multipart = request.body && /multipart\/form-data/i.test(contentType) ? decodeMultipartBody(toInsomniaText(request.body), contentType) : undefined;
  const headers = request.headers
    .filter((h) => !(auth && h.name.toLowerCase() === 'authorization'))
    .map((h) => (multipart && h.name.toLowerCase() === 'content-type' ? { name: h.name, value: 'multipart/form-data' } : h))
    .map((h) => ({ name: toInsomniaText(h.name), value: toInsomniaText(h.value) }));
  let body: UnknownRecord = {};
  if (request.body !== undefined && request.body !== '') {
    const text = toInsomniaText(request.body);
    if (/application\/x-www-form-urlencoded/i.test(contentType)) {
      body = { mimeType: 'application/x-www-form-urlencoded', params: decodeUrlEncodedBody(text).map((f) => ({ name: f.name, value: f.value })) };
    } else if (multipart) {
      body = { mimeType: 'multipart/form-data', params: multipart.map((f) => ({ name: f.name, value: f.value })) };
    } else {
      body = { mimeType: contentType.split(';')[0].trim() || 'text/plain', text };
    }
  }
  return {
    _id: createResourceId('req'), _type: 'request', parentId, name: saved.name, method: request.method || 'GET', url: toInsomniaText(request.url),
    headers, parameters: [], body, metaSortKey: sortKey,
    authentication: auth?.type === 'bearer' ? { type: 'bearer', token: auth.token, prefix: 'Bearer' }
      : auth?.type === 'basic' ? { type: 'basic', username: auth.username, password: auth.password } : {},
  };
}

function appendFolderResources(node: FolderNode<SavedRequest>, parentId: string, resources: UnknownRecord[]): void {
  node.folders.forEach((folder, index) => {
    const id = createResourceId('fld');
    resources.push({ _id: id, _type: 'request_group', parentId, name: folder.name, environment: {}, metaSortKey: index });
    appendFolderResources(folder, id, resources);
  });
  node.items.forEach((saved, index) => resources.push(buildInsomniaRequest(saved, parentId, node.folders.length + index)));
}

/**
 * Coleção do WebHuttBr → exportação Insomnia v4 (um workspace). As variáveis da coleção vão no
 * ambiente base; as do ambiente (`{{env.x}}`) viram `{{ _.x }}` e ficam para um sub-ambiente.
 */
export function exportInsomniaCollection(source: ApiCollection, options: { isMaskEnabled: boolean; now?: Date }): UnknownRecord {
  const collection = prepareCollectionForExport(source, options.isMaskEnabled);
  const workspaceId = createResourceId('wrk');
  const data: Record<string, string> = {};
  for (const variable of collection.variables ?? []) data[variable.name] = variable.value;
  const resources: UnknownRecord[] = [
    { _id: workspaceId, _type: 'workspace', parentId: null, name: collection.name, description: '', scope: 'collection' },
    { _id: createResourceId('env'), _type: 'environment', parentId: workspaceId, name: 'Base Environment', data },
  ];
  appendFolderResources(buildFolderTree(collection.requests), workspaceId, resources);
  return {
    _type: 'export', __export_format: 4, __export_date: (options.now ?? new Date()).toISOString(), __export_source: 'webhuttbr', resources,
  };
}
