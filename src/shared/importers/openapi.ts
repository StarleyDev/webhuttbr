/**
 * Importa um contrato OpenAPI 3.0/3.1 ou Swagger 2.0 (JSON ou YAML já lido) como regras de mock:
 * cada operação (método + caminho) escolhida vira uma regra, num grupo novo DESLIGADO.
 *
 * - Padrão de URL: regex ancorada, com cada `{parâmetro}` do caminho trocado por `[^/?#]+` (um
 *   segmento). O curinga do editor (`*`) também casaria `/`, então `/pets/*` engoliria
 *   `/pets/1/fotos`; a regex mantém um segmento por parâmetro e aceita query/fragmento no fim.
 *   O começo é o host do `servers`/`host` (opção "host do contrato") ou `https?://[^/?#]+`
 *   (opção "qualquer host"); o caminho base do servidor (`/v1`, `basePath`) entra nos dois.
 * - Status: o primeiro 2xx (ou `default`, como 200).
 * - Body: `example`/`examples` do media type (JSON primeiro), depois o exemplo do schema; sem
 *   nenhum, um exemplo gerado do schema (tipos, `format`, `enum`, listas com 2 itens,
 *   profundidade limitada). Datas e uuids gerados usam `{{date}}`/`{{uuid}}` e ligam as
 *   variáveis da regra, para cada chamada receber um valor novo.
 * - `$ref` internos (`#/components/...`, `#/definitions/...`) são seguidos, com proteção contra
 *   ciclo. `$ref` para outro arquivo não dá para seguir (aviso no relatório).
 */
import type { HeaderEntry, Rule } from '../types';
import { getBrazilianVariableForFieldName } from '../br-data';
import {
  addValidatedRule, createImportedGroup, createImportedRule, getString, isRecord,
  type ExternalImportResult, type ImportSkippedItem, type UnknownRecord,
} from './import-result';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

/** Profundidade máxima do exemplo gerado (objetos/listas aninhados). */
const SCHEMA_MAX_DEPTH = 8;
/** A partir desta profundidade, o exemplo gerado só leva as propriedades obrigatórias (`required`). */
const SCHEMA_REQUIRED_ONLY_DEPTH = 4;
/** Itens das listas geradas. */
const GENERATED_ARRAY_LENGTH = 2;

export interface OpenApiOperation {
  /** Identificador estável da operação na lista (`GET /pets/{id}`). */
  key: string;
  /** Em maiúsculas. */
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  deprecated: boolean;
}

export interface OpenApiDocumentInfo {
  /** `OpenAPI 3.1.0` ou `Swagger 2.0`. */
  specVersion: string;
  title: string;
  version: string;
  /** Endereço absoluto do primeiro servidor (`https://api.loja.com/v1`); ausente = só caminho relativo. */
  serverUrl?: string;
  operations: OpenApiOperation[];
}

/** De onde vem o começo do padrão de URL: o host do contrato ou qualquer host. */
export type OpenApiHostMode = 'server' | 'any';

export interface OpenApiImportOptions {
  /** `key` das operações escolhidas na janela de seleção. */
  operationKeys: string[];
  hostMode: OpenApiHostMode;
  groupName: string;
}

export function isOpenApiDocument(data: unknown): boolean {
  if (!isRecord(data) || !isRecord(data.paths)) return false;
  return /^3(\.|$)/.test(getString(data.openapi)) || getString(data.swagger) === '2.0';
}

function isSwagger2(doc: UnknownRecord): boolean {
  return getString(doc.swagger) === '2.0';
}

// ───────────────────────────── $ref ─────────────────────────────

/** Segue um `$ref` interno (`#/components/schemas/Pet`). undefined = ref externa ou inexistente. */
function getRefTarget(doc: UnknownRecord, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined;
  let current: unknown = doc;
  for (const rawPart of ref.slice(1).split('/').slice(1)) {
    let part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    try {
      part = decodeURIComponent(part);
    } catch {
      // Mantém o pedaço como veio.
    }
    if (Array.isArray(current)) current = current[Number(part)];
    else if (isRecord(current)) current = current[part];
    else return undefined;
  }
  return current;
}

/** Objeto que pode ser um `$ref` (resposta, exemplo, path item): devolve o alvo, sem ciclo. */
function dereference(value: unknown, doc: UnknownRecord): UnknownRecord | undefined {
  let current = value;
  const seen = new Set<string>();
  while (isRecord(current) && typeof current.$ref === 'string') {
    if (seen.has(current.$ref)) return undefined;
    seen.add(current.$ref);
    current = getRefTarget(doc, current.$ref);
  }
  return isRecord(current) ? current : undefined;
}

// ───────────────────────────── lista de operações ─────────────────────────────

function getOperationKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

function getSpecVersion(doc: UnknownRecord): string {
  return isSwagger2(doc) ? 'Swagger 2.0' : `OpenAPI ${getString(doc.openapi)}`;
}

/** Título, versão, servidor e as operações do contrato, para a janela de seleção. */
export function getOpenApiDocumentInfo(data: unknown): OpenApiDocumentInfo {
  const doc = isRecord(data) ? data : {};
  const info = isRecord(doc.info) ? doc.info : {};
  const operations: OpenApiOperation[] = [];
  const paths = isRecord(doc.paths) ? doc.paths : {};
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = dereference(rawItem, doc);
    if (!item) continue;
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const tags = Array.isArray(operation.tags) ? operation.tags.map((tag) => getString(tag)).filter(Boolean) : [];
      operations.push({
        key: getOperationKey(method, path),
        method: method.toUpperCase(),
        path,
        ...(getString(operation.operationId).trim() ? { operationId: getString(operation.operationId).trim() } : {}),
        ...(getString(operation.summary).trim() ? { summary: getString(operation.summary).trim() } : {}),
        tags,
        deprecated: operation.deprecated === true,
      });
    }
  }
  const base = getServerBase(doc, undefined, undefined);
  return {
    specVersion: getSpecVersion(doc),
    title: getString(info.title).trim(),
    version: getString(info.version).trim(),
    ...(base.origin ? { serverUrl: base.origin + base.basePath } : {}),
    operations,
  };
}

/** Nome do grupo novo: título e versão da API (`Petstore v1.0.0`). */
export function getOpenApiGroupName(info: Pick<OpenApiDocumentInfo, 'title' | 'version'>): string {
  const title = info.title || 'OpenAPI';
  if (!info.version) return title;
  return `${title} ${/^\d/.test(info.version) ? `v${info.version}` : info.version}`;
}

// ───────────────────────────── padrão de URL ─────────────────────────────

interface ServerBase {
  /** `https://api.loja.com` (sem barra no fim); ausente = servidor relativo ou sem servidor. */
  origin?: string;
  /** Caminho base (`/v1`), sem barra no fim; vazio = raiz. */
  basePath: string;
}

function normalizeBasePath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/** URL do servidor com as variáveis (`{versao}`) trocadas pelo valor padrão. */
function parseServerUrl(server: UnknownRecord): ServerBase {
  const variables = isRecord(server.variables) ? server.variables : {};
  const url = getString(server.url).replace(/\{([^{}]+)\}/g, (whole, name: string) => {
    const variable = variables[name];
    if (!isRecord(variable)) return whole;
    const value = variable.default ?? (Array.isArray(variable.enum) ? variable.enum[0] : undefined);
    return value === undefined ? whole : getString(value);
  });
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(url) && !/[{}]/.test(url)) {
    try {
      const parsed = new URL(url);
      if (/^https?:$/.test(parsed.protocol)) return { origin: parsed.origin, basePath: normalizeBasePath(decodeURI(parsed.pathname)) };
    } catch {
      // Endereço inválido: usa só o caminho, se houver.
    }
  }
  const path = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, '');
  return { basePath: /[{}]/.test(path) ? '' : normalizeBasePath(path) };
}

/** Servidor da operação: o dela, o do caminho ou o do contrato (Swagger 2: `schemes`/`host`/`basePath`). */
function getServerBase(doc: UnknownRecord, pathItem: UnknownRecord | undefined, operation: UnknownRecord | undefined): ServerBase {
  if (isSwagger2(doc)) {
    const basePath = normalizeBasePath(getString(doc.basePath));
    const host = getString(doc.host).trim();
    if (!host) return { basePath };
    const schemes = Array.isArray(operation?.schemes) ? operation!.schemes : Array.isArray(doc.schemes) ? doc.schemes : [];
    const scheme = schemes.map((s) => getString(s)).find((s) => s === 'https' || s === 'http') ?? 'https';
    return { origin: `${scheme}://${host}`, basePath };
  }
  for (const source of [operation, pathItem, doc]) {
    const servers = source && Array.isArray(source.servers) ? source.servers.filter(isRecord) : [];
    if (servers.length) return parseServerUrl(servers[0]);
  }
  return { basePath: '' };
}

/** Escapa para regex sem escapar a barra (o padrão fica legível no editor). */
function escapeRegexText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex da URL de uma operação: `/pets/{id}` → `^https://api\.loja\.com/v1/pets/[^/?#]+(?:[?#].*)?$`.
 * Sem `origin`, qualquer host (`^https?://[^/?#]+`).
 */
export function convertOpenApiPathToRegex(path: string, base: ServerBase): string {
  const start = base.origin ? escapeRegexText(base.origin) : 'https?://[^/?#]+';
  const fullPath = base.basePath + (path.startsWith('/') ? path : `/${path}`);
  let regex = '';
  let lastIndex = 0;
  for (const match of fullPath.matchAll(/\{[^{}/]+\}/g)) {
    regex += escapeRegexText(fullPath.slice(lastIndex, match.index)) + '[^/?#]+';
    lastIndex = match.index! + match[0].length;
  }
  regex += escapeRegexText(fullPath.slice(lastIndex));
  return `^${start}${regex}(?:[?#].*)?$`;
}

// ───────────────────────────── exemplo gerado do schema ─────────────────────────────

interface GenerationState {
  doc: UnknownRecord;
  /** `$ref` em uso no caminho atual: aparecer de novo = ciclo. */
  refStack: string[];
  /** O exemplo usa {{uuid}}/{{date}}: a regra liga as variáveis. */
  usesTemplates: boolean;
  /** Algum `$ref` apontava para outro arquivo e ficou de fora. */
  hasExternalRef: boolean;
}

function getSchemaType(schema: UnknownRecord): string | undefined {
  const type = Array.isArray(schema.type) ? schema.type.map((t) => getString(t)).find((t) => t !== 'null') ?? 'null' : getString(schema.type);
  if (type) return type;
  if (isRecord(schema.properties) || isRecord(schema.additionalProperties)) return 'object';
  if (schema.items !== undefined) return 'array';
  return undefined;
}

function generateString(schema: UnknownRecord, state: GenerationState, fieldName?: string): string {
  const format = getString(schema.format);
  // Campo sem `format` com nome conhecido (cpf, cnpj, cep, telefone…): variável de dado brasileiro.
  const brazilianVariable = !format && fieldName ? getBrazilianVariableForFieldName(fieldName) : undefined;
  if (brazilianVariable) {
    state.usesTemplates = true;
    return `{{${brazilianVariable}}}`;
  }
  switch (format) {
    case 'date-time':
      state.usesTemplates = true;
      return '{{date}}';
    case 'uuid':
      state.usesTemplates = true;
      return '{{uuid}}';
    case 'date': return '2025-01-01';
    case 'time': return '12:00:00';
    case 'email': return 'user@example.com';
    case 'uri': case 'url': case 'uri-reference': return 'https://example.com';
    case 'hostname': return 'example.com';
    case 'ipv4': return '192.0.2.1';
    case 'ipv6': return '2001:db8::1';
    case 'byte': return 'c3RyaW5n';
    case 'binary': return '';
    case 'password': return '********';
    default: return 'string';
  }
}

function generateNumber(schema: UnknownRecord, isInteger: boolean): number {
  const minimum = typeof schema.minimum === 'number' ? schema.minimum
    : typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum + (isInteger ? 1 : 0.5) : undefined;
  const maximum = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  let value = minimum ?? (isInteger ? 1 : 1.5);
  if (maximum !== undefined && value > maximum) value = maximum;
  return isInteger ? Math.ceil(value) : value;
}

/** Valor de exemplo para o schema. undefined = nada a gerar (ciclo, profundidade ou ref externa). */
/** `fieldName`: nome da propriedade (ou da lista) que o valor preenche, para o palpite de dado brasileiro. */
function generateValue(input: unknown, state: GenerationState, depth: number, fieldName?: string): unknown {
  if (depth > SCHEMA_MAX_DEPTH || !isRecord(input)) return undefined;
  if (typeof input.$ref === 'string') {
    const ref = input.$ref;
    if (!ref.startsWith('#')) {
      state.hasExternalRef = true;
      return undefined;
    }
    if (state.refStack.includes(ref)) return undefined;
    state.refStack.push(ref);
    try {
      return generateValue(getRefTarget(state.doc, ref), state, depth, fieldName);
    } finally {
      state.refStack.pop();
    }
  }
  const schema = input;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];

  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    const parts = schema.allOf.map((part) => generateValue(part, state, depth, fieldName));
    const { allOf: _allOf, ...own } = schema;
    const ownValue = isRecord(own.properties) ? generateValue(own, state, depth) : undefined;
    const objects = [...parts, ownValue].filter(isRecord);
    if (objects.length) return Object.assign({}, ...objects);
    return parts.find((part) => part !== undefined);
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length) {
      // Primeira opção que não seja só `null`.
      const option = options.find((item) => !(isRecord(item) && item.type === 'null')) ?? options[0];
      const value = generateValue(option, state, depth, fieldName);
      if (value !== undefined) return value;
    }
  }

  switch (getSchemaType(schema)) {
    case 'object': {
      const result: UnknownRecord = {};
      const required = Array.isArray(schema.required) ? schema.required.map((name) => getString(name)) : [];
      const properties = isRecord(schema.properties) ? schema.properties : {};
      for (const [name, property] of Object.entries(properties)) {
        if (depth >= SCHEMA_REQUIRED_ONLY_DEPTH && !required.includes(name)) continue;
        if (isRecord(property) && property.writeOnly === true) continue;
        const value = generateValue(property, state, depth + 1, name);
        if (value !== undefined) result[name] = value;
        else if (required.includes(name)) result[name] = null;
      }
      if (!Object.keys(properties).length && isRecord(schema.additionalProperties)) {
        const value = generateValue(schema.additionalProperties, state, depth + 1);
        if (value !== undefined) result.key = value;
      }
      return result;
    }
    case 'array': {
      const items = Array.from({ length: GENERATED_ARRAY_LENGTH }, () => generateValue(schema.items, state, depth + 1, fieldName));
      return items.every((item) => item === undefined) ? [] : items.map((item) => item ?? null);
    }
    case 'string': return generateString(schema, state, fieldName);
    case 'integer': return generateNumber(schema, true);
    case 'number': return generateNumber(schema, false);
    case 'boolean': return true;
    case 'null': return null;
    default: return Object.keys(schema).length ? null : {};
  }
}

/** Exemplo gerado do schema (para os testes e para a resposta sem exemplo). */
export function generateExampleFromSchema(schema: unknown, doc: unknown): { value: unknown; usesTemplates: boolean; hasExternalRef: boolean } {
  const state: GenerationState = { doc: isRecord(doc) ? doc : {}, refStack: [], usesTemplates: false, hasExternalRef: false };
  const value = generateValue(schema, state, 0);
  return { value: value === undefined ? null : value, usesTemplates: state.usesTemplates, hasExternalRef: state.hasExternalRef };
}

// ───────────────────────────── resposta ─────────────────────────────

function isJsonMediaType(mediaType: string): boolean {
  return /^application\/json\b|\+json\b/i.test(mediaType.trim());
}

/** Media type da resposta: JSON primeiro, depois o primeiro da lista (curingas viram JSON). */
function pickMediaType(types: string[]): string | undefined {
  const type = types.find(isJsonMediaType) ?? types[0];
  if (!type) return undefined;
  return type.includes('*') ? 'application/json' : type;
}

/** Status e resposta escolhidos: o primeiro 2xx, senão `default` (como 200). */
function pickSuccessResponse(responses: unknown, doc: UnknownRecord): { status: number; response?: UnknownRecord; isFallback: boolean } {
  if (!isRecord(responses)) return { status: 200, isFallback: false };
  const successKeys = Object.keys(responses).filter((key) => /^2(\d\d|xx)$/i.test(key)).sort();
  const key = successKeys[0] ?? ('default' in responses ? 'default' : undefined);
  if (!key) return { status: 200, isFallback: Object.keys(responses).length > 0 };
  const status = /^2\d\d$/.test(key) ? Number(key) : 200;
  return { status, response: dereference(responses[key], doc), isFallback: false };
}

/** Texto do body: JSON formatado; texto puro fica como veio. */
function serializeExample(value: unknown, mediaType: string): string {
  if (typeof value === 'string') {
    if (!isJsonMediaType(mediaType)) return value;
    try {
      JSON.parse(value);
      return value; // Já era o JSON em texto.
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value, null, 2) ?? '';
}

interface ResponseExample {
  mediaType?: string;
  /** undefined = resposta sem body (204, sem `content`/`schema`). */
  value?: unknown;
  hasValue: boolean;
  usesTemplates: boolean;
  hasExternalRef: boolean;
}

function getExampleFromExamplesMap(examples: unknown, doc: UnknownRecord): { found: boolean; value?: unknown } {
  if (!isRecord(examples)) return { found: false };
  for (const raw of Object.values(examples)) {
    const example = dereference(raw, doc);
    if (example && 'value' in example) return { found: true, value: example.value };
  }
  return { found: false };
}

function buildExampleFromSchema(schema: unknown, doc: UnknownRecord, mediaType: string): ResponseExample {
  const generated = generateExampleFromSchema(schema, doc);
  return { mediaType, value: generated.value, hasValue: true, usesTemplates: generated.usesTemplates, hasExternalRef: generated.hasExternalRef };
}

/** OpenAPI 3: `content[mediaType]` com `example`, `examples` ou `schema`. */
function getOpenApi3ResponseExample(response: UnknownRecord | undefined, doc: UnknownRecord): ResponseExample {
  const empty: ResponseExample = { hasValue: false, usesTemplates: false, hasExternalRef: false };
  const content = response && isRecord(response.content) ? response.content : undefined;
  if (!content) return empty;
  const mediaKey = Object.keys(content).find(isJsonMediaType) ?? Object.keys(content)[0];
  if (!mediaKey) return empty;
  const mediaType = pickMediaType([mediaKey])!;
  const media = isRecord(content[mediaKey]) ? content[mediaKey] as UnknownRecord : {};
  if (media.example !== undefined) return { ...empty, mediaType, value: media.example, hasValue: true };
  const fromExamples = getExampleFromExamplesMap(media.examples, doc);
  if (fromExamples.found) return { ...empty, mediaType, value: fromExamples.value, hasValue: true };
  if (media.schema === undefined) return { ...empty, mediaType };
  return buildExampleFromSchema(media.schema, doc, mediaType);
}

/** Swagger 2: `examples[mime]` ou `schema`, com o media type do `produces`. */
function getSwagger2ResponseExample(response: UnknownRecord | undefined, operation: UnknownRecord, doc: UnknownRecord): ResponseExample {
  const empty: ResponseExample = { hasValue: false, usesTemplates: false, hasExternalRef: false };
  if (!response) return empty;
  const examples = isRecord(response.examples) ? response.examples : {};
  const produces = (Array.isArray(operation.produces) ? operation.produces : Array.isArray(doc.produces) ? doc.produces : [])
    .map((type) => getString(type)).filter(Boolean);
  const exampleKey = Object.keys(examples).find(isJsonMediaType) ?? Object.keys(examples)[0];
  if (exampleKey) return { ...empty, mediaType: pickMediaType([exampleKey]), value: examples[exampleKey], hasValue: true };
  if (response.schema === undefined) return empty;
  return buildExampleFromSchema(response.schema, doc, pickMediaType(produces) ?? 'application/json');
}

// ───────────────────────────── conversão ─────────────────────────────

/** Quantos `{parâmetros}` o caminho tem: os caminhos fixos vêm antes (`/pets/mine` antes de `/pets/{id}`). */
function countPathParameters(path: string): number {
  return (path.match(/\{[^{}/]+\}/g) ?? []).length;
}

/** Converte as operações escolhidas em regras de mock, num grupo novo desligado. */
export function convertOpenApiOperations(data: unknown, options: OpenApiImportOptions): ExternalImportResult {
  const result: ExternalImportResult = { format: 'openapi', groups: [], rules: [], collections: [], skipped: [] };
  if (!isOpenApiDocument(data)) return result;
  const doc = data as UnknownRecord & { paths: UnknownRecord };
  const wanted = new Set(options.operationKeys);
  const group = createImportedGroup(options.groupName);
  const converted: Array<{ rule: Rule; path: string }> = [];
  const notes: ImportSkippedItem[] = [];

  for (const [path, rawItem] of Object.entries(doc.paths)) {
    const pathItem = dereference(rawItem, doc);
    if (!pathItem) continue;
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!isRecord(operation) || !wanted.has(getOperationKey(method, path))) continue;
      const name = getString(operation.operationId).trim() || getOperationKey(method, path);
      const base = getServerBase(doc, pathItem, operation);
      const { status, response, isFallback } = pickSuccessResponse(operation.responses, doc);
      const example = isSwagger2(doc) ? getSwagger2ResponseExample(response, operation, doc) : getOpenApi3ResponseExample(response, doc);
      const headers: HeaderEntry[] = example.mediaType ? [{ name: 'Content-Type', value: example.mediaType }] : [];
      const body: Rule['response']['body'] = example.hasValue
        ? { type: 'replace', content: serializeExample(example.value, example.mediaType ?? 'application/json') }
        : { type: 'none' };
      if (isFallback) notes.push({ name, reason: 'noSuccessResponse' });
      if (example.hasExternalRef) notes.push({ name, reason: 'externalRef' });
      const rule = createImportedRule({
        name,
        groupId: group.id,
        mode: 'mock',
        match: {
          url: convertOpenApiPathToRegex(path, options.hostMode === 'server' ? base : { basePath: base.basePath }),
          matchType: 'regex',
          methods: [method.toUpperCase()],
        },
        response: { status, headers, body },
        ...(example.usesTemplates && body.type === 'replace' ? { templatesEnabled: true } : {}),
      });
      converted.push({ rule, path });
    }
  }

  // Vale a primeira regra que casa: caminhos fixos antes dos que têm parâmetro.
  converted
    .sort((a, b) => countPathParameters(a.path) - countPathParameters(b.path))
    .forEach(({ rule }) => addValidatedRule(rule, result));
  result.skipped.push(...notes);
  if (result.rules.length) result.groups.push(group);
  return result;
}
