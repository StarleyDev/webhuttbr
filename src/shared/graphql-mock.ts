/**
 * Mock de GraphQL a partir do schema (ação de body `graphqlSchema`): lê a query da requisição e
 * monta o `data` só com os campos pedidos, com valores falsos coerentes com o tipo e o nome de
 * cada campo. A mesma query com as mesmas variáveis dá sempre a mesma resposta (sorteio com
 * semente). Puro: roda no motor página (mundo MAIN), no service worker (CDP) e no painel.
 */
import { getBrazilianVariableForFieldName, resolveBrazilianVariable } from './br-data';
import { parsePatchValue } from './body-transform';
import {
  type GraphqlDirectiveNode,
  type GraphqlOperationNode,
  type GraphqlQueryDocument,
  type GraphqlSelectionNode,
  type GraphqlTypeRef,
  type ParsedGraphqlSchema,
  GraphqlSyntaxError,
  convertTextToGraphqlSdl,
  getPossibleTypeNames,
  parseGraphqlQuery,
  parseGraphqlSdl,
  resolveGraphqlValue,
} from './graphql-schema';
import { stringifyWithSortedKeys } from './stable-json';
import {
  type RandomSource,
  createRandomEmail,
  createRandomFirstName,
  createRandomLastName,
  createRandomName,
  createUuid,
} from './template';
import type { BodyAction, GraphqlMockOverride, GraphqlSchema } from './types';

export type GraphqlSchemaBodyAction = Extract<BodyAction, { type: 'graphqlSchema' }>;

/** `Query.user.name` ou `User.name`: tipo seguido de um ou mais campos. */
export const GRAPHQL_OVERRIDE_PATH_PATTERN = /^[_A-Za-z][_0-9A-Za-z]*(\.[_A-Za-z][_0-9A-Za-z]*)+$/;

/** Tamanho máximo do SDL guardado (o storage.local inteiro tem 10 MB). */
export const GRAPHQL_SCHEMA_MAX_CHARS = 2_000_000;

/** Listas geradas têm de 2 a 3 itens. */
const LIST_MIN_ITEMS = 2;
const LIST_MAX_ITEMS = 3;
/** Limites contra query que explode (lista dentro de lista, recursão): para com erro em vez de travar a página. */
const MAX_DEPTH = 25;
const MAX_VALUES = 20_000;

export interface GraphqlError {
  message: string;
  locations?: Array<{ line: number; column: number }>;
  path?: Array<string | number>;
}

export interface GraphqlExecutionResult {
  data?: Record<string, unknown>;
  errors?: GraphqlError[];
}

/** Uma operação como chega por HTTP (`{ query, operationName, variables }`). */
export interface GraphqlRequestPayload {
  query?: unknown;
  operationName?: unknown;
  variables?: unknown;
}

export interface GraphqlHttpRequest {
  url: string;
  method: string;
  bodyText?: string;
}

// ───────────────────────────── sorteio com semente ─────────────────────────────

/** FNV-1a de 32 bits: rápido e estável entre navegadores. */
function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** mulberry32: a mesma semente dá a mesma sequência. */
export function createSeededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getRandomInt(random: RandomSource, min: number, max: number): number {
  return Math.floor(min + random() * (max - min + 1));
}

// ───────────────────────────── escalares ─────────────────────────────

const CITIES = ['São Paulo', 'Rio de Janeiro', 'Belo Horizonte', 'Curitiba', 'Porto Alegre', 'Recife', 'Salvador', 'Fortaleza'];
const SENTENCES = [
  'Texto de exemplo gerado pelo mock.',
  'Conteúdo fictício para testar a interface.',
  'Descrição de teste com dados falsos.',
  'Mais um parágrafo de exemplo.',
];
/** Datas entre 2024-01-01 e 2025-12-31: fixas (não dependem de hoje), para a resposta ser estável. */
const DATE_BASE_MS = Date.UTC(2024, 0, 1);
const DATE_RANGE_MS = 730 * 86_400_000;

function createRandomIsoDate(random: RandomSource): string {
  return new Date(DATE_BASE_MS + Math.floor(random() * DATE_RANGE_MS / 1000) * 1000).toISOString();
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function generateIntValue(fieldName: string, random: RandomSource): number {
  const name = fieldName.toLowerCase();
  if (/age$|idade/.test(name)) return getRandomInt(random, 18, 80);
  if (/year|ano/.test(name)) return getRandomInt(random, 1990, 2025);
  if (/count|total|quantity|qty|size|length|number/.test(name)) return getRandomInt(random, 1, 50);
  if (/price|amount|cents|balance/.test(name)) return getRandomInt(random, 100, 100_000);
  return getRandomInt(random, 1, 1000);
}

function generateFloatValue(fieldName: string, random: RandomSource): number {
  const name = fieldName.toLowerCase();
  if (/^lat/.test(name)) return roundTo(-34 + random() * 39, 6);
  if (/^(lng|lon)/.test(name)) return roundTo(-74 + random() * 40, 6);
  if (/rating|score|stars/.test(name)) return roundTo(random() * 5, 1);
  if (/percent|ratio|rate/.test(name)) return roundTo(random(), 2);
  return roundTo(1 + random() * 999, 2);
}

/** Texto pelo nome do campo (`email` → e-mail, `name` → nome, `createdAt` → data…). */
function generateStringValue(fieldName: string, random: RandomSource): string {
  const name = fieldName.toLowerCase();
  if (name === 'id' || /Id$/.test(fieldName) || name.endsWith('_id') || name === 'uuid') return createUuid(random);
  // cpf, cnpj, cep, telefone, nome, cidade…: dado brasileiro coerente (CPF/CNPJ com dígito válido).
  const brazilianVariable = getBrazilianVariableForFieldName(fieldName);
  if (brazilianVariable) return resolveBrazilianVariable(brazilianVariable, undefined, random) ?? '';
  if (name.includes('email')) return createRandomEmail(random);
  if (/^(first_?name|given_?name|nome)$/.test(name)) return createRandomFirstName(random);
  if (/^(last_?name|surname|family_?name|sobrenome)$/.test(name)) return createRandomLastName(random);
  if (/^(user_?name|login|handle|nickname)$/.test(name)) return createRandomEmail(random).split('@')[0];
  if (/name$|^author$|^owner$/.test(name)) return createRandomName(random);
  if (/[a-z](At|On|_at|_on)$/.test(fieldName)) return createRandomIsoDate(random);
  if (/date|time|timestamp|birthday/.test(name)) return createRandomIsoDate(random);
  if (/url|uri|link|website|href|avatar|image|photo|picture|thumbnail|logo/.test(name)) {
    return `https://exemplo.com/${fieldName}/${getRandomInt(random, 1, 999)}`;
  }
  if (/phone|mobile|cell|telefone|celular/.test(name)) {
    return `+55 11 9${getRandomInt(random, 1000, 9999)}-${getRandomInt(random, 1000, 9999)}`;
  }
  if (/colou?r|cor$/.test(name)) return `#${getRandomInt(random, 0, 0xffffff).toString(16).padStart(6, '0')}`;
  if (/zip|postal|cep/.test(name)) return `${getRandomInt(random, 10000, 99999)}-${getRandomInt(random, 100, 999)}`;
  if (/city|cidade/.test(name)) return CITIES[Math.floor(random() * CITIES.length)];
  if (/country|pais/.test(name)) return 'Brasil';
  if (/description|bio|summary|text|body|content|message|comment|note/.test(name)) return SENTENCES[Math.floor(random() * SENTENCES.length)];
  if (/slug/.test(name)) return `item-${getRandomInt(random, 1, 999)}`;
  return `${capitalize(fieldName)} ${getRandomInt(random, 1, 999)}`;
}

/** Valor de um escalar, pelo tipo (embutido ou personalizado) e, no texto, pelo nome do campo. */
function generateScalarValue(scalarName: string, fieldName: string, random: RandomSource): unknown {
  switch (scalarName) {
    case 'Boolean': return random() < 0.5;
    case 'Int': return generateIntValue(fieldName, random);
    case 'Float': return generateFloatValue(fieldName, random);
    case 'ID': return createUuid(random);
    case 'String': return generateStringValue(fieldName, random);
    default: break;
  }
  if (/^(DateTime|Timestamp|Instant|ISODateTime|ISO8601DateTime)$/i.test(scalarName)) return createRandomIsoDate(random);
  if (/^(Date|LocalDate)$/i.test(scalarName)) return createRandomIsoDate(random).slice(0, 10);
  if (/^(Time|LocalTime)$/i.test(scalarName)) return createRandomIsoDate(random).slice(11, 19);
  if (/^(UUID|GUID)$/i.test(scalarName)) return createUuid(random);
  if (/^(JSON|JSONObject|Object|Map)$/i.test(scalarName)) return {};
  if (/^(URL|URI)$/i.test(scalarName)) return `https://exemplo.com/${fieldName}/${getRandomInt(random, 1, 999)}`;
  if (/^Email/i.test(scalarName)) return createRandomEmail(random);
  if (/^(Long|BigInt|Int64|PositiveInt|NonNegativeInt)$/i.test(scalarName)) return generateIntValue(fieldName, random);
  if (/^(Decimal|BigDecimal|Money|Currency|Float64)$/i.test(scalarName)) return generateFloatValue(fieldName, random);
  return generateStringValue(fieldName, random);
}

// ───────────────────────────── resolução ─────────────────────────────

type FieldNode = Extract<GraphqlSelectionNode, { kind: 'field' }>;

interface MockContext {
  schema: ParsedGraphqlSchema;
  document: GraphqlQueryDocument;
  variables: Record<string, unknown>;
  seed: string;
  overrides: Map<string, unknown>;
  errors: GraphqlError[];
  valueCount: number;
}

/** Onde o campo está: na resposta (com alias e índice) e no schema (tipo raiz e nomes dos campos). */
interface FieldLocation {
  responsePath: Array<string | number>;
  schemaPath: string[];
}

function addError(context: MockContext, message: string, node?: { line: number; column: number }, path?: Array<string | number>): void {
  // O mesmo erro em cada item de uma lista apareceria várias vezes: guarda um só.
  if (context.errors.some((error) => error.message === message)) return;
  context.errors.push({
    message,
    ...(node ? { locations: [{ line: node.line, column: node.column }] } : {}),
    ...(path?.length ? { path } : {}),
  });
}

function getRandomForPath(context: MockContext, path: Array<string | number>, suffix = ''): RandomSource {
  return createSeededRandom(hashText(`${context.seed}|${path.join('.')}${suffix}`));
}

/** @skip(if:) e @include(if:). */
function isSelectionIncluded(context: MockContext, directives: GraphqlDirectiveNode[]): boolean {
  for (const directive of directives) {
    const condition = directive.arguments.if;
    if (!condition) continue;
    const value = resolveGraphqlValue(condition, context.variables) === true;
    if (directive.name === 'skip' && value) return false;
    if (directive.name === 'include' && !value) return false;
  }
  return true;
}

function isTypeApplicable(context: MockContext, typeCondition: string, concreteTypeName: string): boolean {
  return typeCondition === concreteTypeName || getPossibleTypeNames(context.schema, typeCondition).includes(concreteTypeName);
}

/** Junta os campos da seleção (com fragments) que valem para o tipo concreto, agrupados pela chave da resposta. */
function collectFields(
  context: MockContext,
  concreteTypeName: string,
  selections: GraphqlSelectionNode[],
  fields: Map<string, FieldNode[]>,
  visitedFragments: Set<string>,
): void {
  for (const selection of selections) {
    if (!isSelectionIncluded(context, selection.directives)) continue;
    if (selection.kind === 'field') {
      const key = selection.alias ?? selection.name;
      fields.set(key, [...(fields.get(key) ?? []), selection]);
      continue;
    }
    if (selection.kind === 'inlineFragment') {
      const condition = selection.typeCondition;
      if (condition && !context.schema.types.has(condition)) {
        addError(context, `Unknown type "${condition}".`);
        continue;
      }
      if (!condition || isTypeApplicable(context, condition, concreteTypeName)) {
        collectFields(context, concreteTypeName, selection.selectionSet, fields, visitedFragments);
      }
      continue;
    }
    const fragment = context.document.fragments.get(selection.name);
    if (!fragment) {
      addError(context, `Unknown fragment "${selection.name}".`, selection);
      continue;
    }
    if (visitedFragments.has(fragment.name)) continue;
    if (!context.schema.types.has(fragment.typeCondition)) {
      addError(context, `Unknown type "${fragment.typeCondition}".`, selection);
      continue;
    }
    if (isTypeApplicable(context, fragment.typeCondition, concreteTypeName)) {
      collectFields(context, concreteTypeName, fragment.selectionSet, fields, new Set([...visitedFragments, fragment.name]));
    }
  }
}

/** Condições de tipo das fragments da seleção, na ordem (para escolher o tipo de uma interface/union). */
function getTypeConditions(context: MockContext, selections: GraphqlSelectionNode[], visited = new Set<string>()): string[] {
  const conditions: string[] = [];
  for (const selection of selections) {
    if (selection.kind === 'inlineFragment' && selection.typeCondition) conditions.push(selection.typeCondition);
    if (selection.kind === 'fragmentSpread' && !visited.has(selection.name)) {
      const fragment = context.document.fragments.get(selection.name);
      if (!fragment) continue;
      visited.add(selection.name);
      conditions.push(fragment.typeCondition, ...getTypeConditions(context, fragment.selectionSet, visited));
    }
  }
  return conditions;
}

/** Tipo concreto de uma interface/union: o primeiro que a query pede por fragment; senão o primeiro do schema. */
function chooseConcreteTypeName(context: MockContext, abstractTypeName: string, selections: GraphqlSelectionNode[]): string | undefined {
  const possible = getPossibleTypeNames(context.schema, abstractTypeName);
  return getTypeConditions(context, selections).find((condition) => possible.includes(condition)) ?? possible[0];
}

/** Valor fixo do usuário para o campo: pelo caminho no schema (`Query.user.name`) ou por tipo e campo (`User.name`). */
function getOverride(context: MockContext, ownerTypeName: string, fieldName: string, schemaPath: string[]): { value: unknown } | undefined {
  const fullPath = schemaPath.join('.');
  if (context.overrides.has(fullPath)) return { value: context.overrides.get(fullPath) };
  const typePath = `${ownerTypeName}.${fieldName}`;
  if (context.overrides.has(typePath)) return { value: context.overrides.get(typePath) };
  return undefined;
}

interface ValueRequest {
  type: GraphqlTypeRef;
  fieldNode: FieldNode;
  selections: GraphqlSelectionNode[];
  location: FieldLocation;
  depth: number;
  /** Argumento `id` do campo (`user(id: "7")`): o `id` do objeto devolvido repete esse valor. */
  echoedId?: unknown;
}

function resolveValue(context: MockContext, request: ValueRequest): unknown {
  const { type, fieldNode, selections, location } = request;
  if (++context.valueCount > MAX_VALUES || request.depth > MAX_DEPTH) {
    addError(context, 'WebHuttBr mock: the query asks for too much data (nested lists or depth); response cut.');
    return null;
  }
  if (type.kind === 'nonNull') return resolveValue(context, { ...request, type: type.ofType });
  if (type.kind === 'list') {
    const random = getRandomForPath(context, location.responsePath, '#length');
    const count = getRandomInt(random, LIST_MIN_ITEMS, LIST_MAX_ITEMS);
    return Array.from({ length: count }, (_item, index) => resolveValue(context, {
      ...request, type: type.ofType, echoedId: undefined,
      location: { ...location, responsePath: [...location.responsePath, index] },
    }));
  }
  const definition = context.schema.types.get(type.name);
  if (!definition) {
    addError(context, `Unknown type "${type.name}".`, fieldNode);
    return null;
  }
  if (definition.kind === 'scalar' || definition.kind === 'enum') {
    if (selections.length) {
      addError(context, `Field "${fieldNode.name}" must not have a selection since type "${type.name}" has no subfields.`, fieldNode);
      return null;
    }
    if (definition.kind === 'enum') return definition.values[0] ?? null;
    return generateScalarValue(definition.name, fieldNode.name, getRandomForPath(context, location.responsePath));
  }
  if (definition.kind === 'input') {
    addError(context, `Type "${type.name}" is an input type and cannot be selected.`, fieldNode);
    return null;
  }
  if (!selections.length) {
    addError(context, `Field "${fieldNode.name}" of type "${type.name}" must have a selection of subfields.`, fieldNode);
    return null;
  }
  const concreteTypeName = definition.kind === 'object' ? definition.name : chooseConcreteTypeName(context, definition.name, selections);
  if (!concreteTypeName) {
    addError(context, `Abstract type "${type.name}" has no object type in the schema.`, fieldNode);
    return null;
  }
  return resolveObject(context, concreteTypeName, selections, location, request.depth + 1, request.echoedId);
}

function resolveObject(
  context: MockContext,
  typeName: string,
  selections: GraphqlSelectionNode[],
  location: FieldLocation,
  depth: number,
  echoedId?: unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const type = context.schema.types.get(typeName);
  if (type?.kind !== 'object') return result;
  const fields = new Map<string, FieldNode[]>();
  collectFields(context, typeName, selections, fields, new Set());
  for (const [key, nodes] of fields) {
    const node = nodes[0];
    const responsePath = [...location.responsePath, key];
    if (node.name === '__typename') {
      result[key] = typeName;
      continue;
    }
    const field = type.fields.get(node.name);
    if (!field) {
      const message = node.name === '__schema' || node.name === '__type'
        ? 'WebHuttBr mock: introspection (__schema/__type) is not supported.'
        : `Cannot query field "${node.name}" on type "${typeName}".`;
      addError(context, message, node);
      continue;
    }
    const schemaPath = [...location.schemaPath, node.name];
    const override = getOverride(context, typeName, node.name, schemaPath);
    if (override) {
      result[key] = override.value;
      continue;
    }
    // O `id` pedido no argumento volta no `id` do objeto (`user(id: 7) { id }` → 7).
    if (echoedId !== undefined && node.name === 'id' && (typeof echoedId === 'string' || typeof echoedId === 'number')) {
      result[key] = echoedId;
      continue;
    }
    const idArgument = node.arguments.id ? resolveGraphqlValue(node.arguments.id, context.variables) : undefined;
    result[key] = resolveValue(context, {
      type: field.type,
      fieldNode: node,
      selections: nodes.flatMap((n) => n.selectionSet ?? []),
      location: { responsePath, schemaPath },
      depth,
      echoedId: idArgument,
    });
  }
  return result;
}

function getRootTypeName(schema: ParsedGraphqlSchema, operation: GraphqlOperationNode): string | undefined {
  if (operation.operation === 'mutation') return schema.mutationType;
  if (operation.operation === 'subscription') return schema.subscriptionType;
  return schema.queryType;
}

function convertOverridesToMap(overrides: GraphqlMockOverride[]): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const override of overrides) {
    const path = override.path.trim();
    if (GRAPHQL_OVERRIDE_PATH_PATTERN.test(path)) map.set(path, parsePatchValue(override.value));
  }
  return map;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Executa uma operação contra o schema. Erro de sintaxe ou de validação = `{ errors }` sem `data`, como um servidor. */
export function executeGraphqlMock(
  schema: ParsedGraphqlSchema,
  payload: GraphqlRequestPayload,
  overrides: GraphqlMockOverride[] = [],
): GraphqlExecutionResult {
  if (typeof payload.query !== 'string' || !payload.query.trim()) return { errors: [{ message: 'Must provide query string.' }] };
  let document: GraphqlQueryDocument;
  try {
    document = parseGraphqlQuery(payload.query);
  } catch (error) {
    if (error instanceof GraphqlSyntaxError) {
      return { errors: [{ message: `Syntax Error: ${error.message}`, locations: [{ line: error.line, column: error.column }] }] };
    }
    return { errors: [{ message: `Syntax Error: ${(error as Error).message}` }] };
  }
  const operationName = typeof payload.operationName === 'string' && payload.operationName ? payload.operationName : undefined;
  const operation = operationName
    ? document.operations.find((op) => op.name === operationName)
    : document.operations.length === 1 ? document.operations[0] : undefined;
  if (!operation) {
    return {
      errors: [{
        message: operationName
          ? `Unknown operation named "${operationName}".`
          : document.operations.length ? 'Must provide operation name if query contains multiple operations.' : 'Must provide an operation.',
      }],
    };
  }
  const rootTypeName = getRootTypeName(schema, operation);
  if (!rootTypeName) {
    return { errors: [{ message: `Schema is not configured for ${operation.operation}s.`, locations: [{ line: operation.line, column: operation.column }] }] };
  }

  const variables: Record<string, unknown> = { ...(isRecord(payload.variables) ? payload.variables : {}) };
  for (const definition of operation.variableDefinitions) {
    if (variables[definition.name] === undefined && definition.defaultValue) {
      variables[definition.name] = resolveGraphqlValue(definition.defaultValue, {});
    }
  }
  const context: MockContext = {
    schema, document, variables, overrides: convertOverridesToMap(overrides), errors: [], valueCount: 0,
    // Mesma operação (texto da query sem diferença de espaços) e mesmas variáveis = mesma semente.
    seed: String(hashText(stringifyWithSortedKeys({
      query: payload.query.replace(/\s+/g, ' ').trim(), operation: operation.name ?? '', variables,
    }))),
  };
  const data = resolveObject(context, rootTypeName, operation.selectionSet, { responsePath: [], schemaPath: [rootTypeName] }, 0);
  return context.errors.length ? { errors: context.errors } : { data };
}

// ───────────────────────────── HTTP ─────────────────────────────

/**
 * Operações da requisição: GET `?query=&variables=&operationName=`, POST JSON (um objeto ou um
 * lote em array) ou o texto da query puro (`application/graphql`). `isBatch` = responder em array.
 */
export function getGraphqlPayloadsFromRequest(request: GraphqlHttpRequest): { payloads: GraphqlRequestPayload[]; isBatch: boolean } {
  const bodyText = request.bodyText?.trim();
  if (bodyText) {
    if (/^[[{]/.test(bodyText)) {
      try {
        const parsed: unknown = JSON.parse(bodyText);
        if (Array.isArray(parsed)) return { payloads: parsed.map((item) => (isRecord(item) ? item : {})), isBatch: true };
        if (isRecord(parsed)) return { payloads: [parsed], isBatch: false };
      } catch {
        // Não é JSON: é a query pura (`application/graphql`, que pode começar com `{`).
      }
    }
    return { payloads: [{ query: bodyText }], isBatch: false };
  }
  try {
    const params = new URL(request.url).searchParams;
    const variablesText = params.get('variables');
    let variables: unknown;
    try {
      variables = variablesText ? JSON.parse(variablesText) : undefined;
    } catch {
      variables = undefined;
    }
    return {
      payloads: [{ query: params.get('query') ?? undefined, operationName: params.get('operationName') ?? undefined, variables }],
      isBatch: false,
    };
  } catch {
    return { payloads: [{}], isBatch: false };
  }
}

/** Resposta (texto JSON) para a requisição: um resultado, ou um array no lote. */
export function buildGraphqlMockResponseText(
  schema: ParsedGraphqlSchema,
  request: GraphqlHttpRequest,
  overrides: GraphqlMockOverride[] = [],
): string {
  const { payloads, isBatch } = getGraphqlPayloadsFromRequest(request);
  const results = payloads.map((payload) => executeGraphqlMock(schema, payload, overrides));
  return JSON.stringify(isBatch ? results : results[0]);
}

/** Schemas já lidos, pelo texto do SDL (o motor parseia uma vez, não a cada requisição). */
const parsedSchemaCache = new Map<string, ParsedGraphqlSchema>();
const PARSED_SCHEMA_CACHE_LIMIT = 8;

export function getParsedGraphqlSchema(sdl: string): ParsedGraphqlSchema {
  const cached = parsedSchemaCache.get(sdl);
  if (cached) return cached;
  const parsed = parseGraphqlSdl(sdl);
  if (parsedSchemaCache.size >= PARSED_SCHEMA_CACHE_LIMIT) parsedSchemaCache.delete(parsedSchemaCache.keys().next().value!);
  parsedSchemaCache.set(sdl, parsed);
  return parsed;
}

/**
 * Body do mock para a ação `graphqlSchema`: acha o schema nos anexados à regra (`rule.graphqlSchemas`)
 * e responde à requisição. Schema ausente ou inválido vira `{ errors }`, como um servidor faria.
 */
export function buildGraphqlSchemaMockBody(
  action: GraphqlSchemaBodyAction,
  schemas: GraphqlSchema[] | undefined,
  request: GraphqlHttpRequest,
): string {
  const schema = schemas?.find((s) => s.id === action.schemaId);
  if (!schema) {
    return JSON.stringify({ errors: [{ message: `WebHuttBr mock: GraphQL schema not found (${action.schemaId || 'none selected'}).` }] });
  }
  let parsed: ParsedGraphqlSchema;
  try {
    parsed = getParsedGraphqlSchema(schema.sdl);
  } catch (error) {
    return JSON.stringify({ errors: [{ message: `WebHuttBr mock: invalid GraphQL schema "${schema.name}": ${(error as Error).message}` }] });
  }
  return buildGraphqlMockResponseText(parsed, request, action.overrides ?? []);
}

// ───────────────────────────── importação ─────────────────────────────

/** Schemas de um arquivo exportado, conferidos campo a campo (SDL que não lê fica de fora). */
export function convertImportedDataToGraphqlSchemas(value: unknown): GraphqlSchema[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || typeof item.sdl !== 'string') return [];
    if (item.sdl.length > GRAPHQL_SCHEMA_MAX_CHARS) return [];
    const converted = convertTextToGraphqlSdl(item.sdl);
    return 'sdl' in converted ? [{ id: item.id, name: item.name, sdl: converted.sdl }] : [];
  });
}
