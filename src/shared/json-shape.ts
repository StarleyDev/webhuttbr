/**
 * Formato de JSON (teste de contrato sem código e gerador de tipos): infere o formato de uma
 * resposta (campos, tipos, opcionais, itens de array, união quando as amostras variam), combina
 * várias amostras e compara uma resposta nova com a referência. Tudo puro, sem DOM nem i18n: o
 * service worker (badge) e o painel usam as mesmas funções. O formato não guarda valores.
 */
import type { JsonShape, JsonShapeDiff, JsonShapeField, JsonValueType } from './types';

/** Ordem canônica da união (null por último: `string | null`). */
const TYPE_ORDER: readonly JsonValueType[] = ['string', 'number', 'boolean', 'object', 'array', 'null'];
/** Itens de um array conferidos/inferidos (uma lista enorme não precisa ser lida inteira). */
export const JSON_SHAPE_ARRAY_ITEMS_MAX = 200;
/** Profundidade máxima: abaixo dela, só o tipo (sem campos/itens). */
export const JSON_SHAPE_DEPTH_MAX = 32;
/** Diferenças listadas por resposta (o resto é corte). */
export const JSON_SHAPE_DIFFS_MAX = 100;

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function getValueType(value: unknown): JsonValueType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? type : 'object';
}

function sortTypes(types: Iterable<JsonValueType>): JsonValueType[] {
  const set = new Set(types);
  return TYPE_ORDER.filter((type) => set.has(type));
}

/** Formato de data ISO da string (`2024-05-01T10:00:00Z` / `2024-05-01`), ou undefined. */
export function getIsoDateFormat(text: string): JsonShape['format'] {
  if (ISO_DATE_TIME.test(text) && !Number.isNaN(Date.parse(text))) return 'date-time';
  if (ISO_DATE.test(text) && !Number.isNaN(Date.parse(text))) return 'date';
  return undefined;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** Formato de um valor JSON (uma amostra). */
export function inferJsonShape(value: unknown, depth = 0): JsonShape {
  const type = getValueType(value);
  const shape: JsonShape = { types: [type] };
  if (depth >= JSON_SHAPE_DEPTH_MAX) return shape;
  if (type === 'string') {
    const format = getIsoDateFormat(value as string);
    if (format) shape.format = format;
  } else if (type === 'object') {
    shape.fields = Object.keys(value as object).map((name) => ({
      name, optional: false, shape: inferJsonShape((value as Record<string, unknown>)[name], depth + 1),
    }));
  } else if (type === 'array') {
    let items: JsonShape | undefined;
    for (const item of (value as unknown[]).slice(0, JSON_SHAPE_ARRAY_ITEMS_MAX)) {
      const itemShape = inferJsonShape(item, depth + 1);
      items = items ? mergeJsonShapes(items, itemShape) : itemShape;
    }
    if (items) shape.items = items;
  }
  return shape;
}

function mergeFields(a: JsonShapeField[], b: JsonShapeField[]): JsonShapeField[] {
  const byName = new Map(b.map((field) => [field.name, field]));
  const merged: JsonShapeField[] = a.map((field) => {
    const other = byName.get(field.name);
    if (!other) return { ...field, optional: true };
    return { name: field.name, optional: field.optional || other.optional, shape: mergeJsonShapes(field.shape, other.shape) };
  });
  const namesInA = new Set(a.map((field) => field.name));
  for (const field of b) if (!namesInA.has(field.name)) merged.push({ ...field, optional: true });
  return merged;
}

/**
 * Combina duas amostras: união dos tipos; campo que falta numa delas vira opcional (só quando as
 * duas eram objeto); itens de array combinados; formato de data só quando as duas concordam.
 */
export function mergeJsonShapes(a: JsonShape, b: JsonShape): JsonShape {
  const merged: JsonShape = { types: sortTypes([...a.types, ...b.types]) };
  const aHasObject = a.types.includes('object');
  const bHasObject = b.types.includes('object');
  if (aHasObject && bHasObject) merged.fields = mergeFields(a.fields ?? [], b.fields ?? []);
  else if (aHasObject || bHasObject) merged.fields = (aHasObject ? a.fields : b.fields) ?? [];
  if (a.items && b.items) merged.items = mergeJsonShapes(a.items, b.items);
  else if (a.items || b.items) merged.items = a.items ?? b.items;
  const aHasString = a.types.includes('string');
  const bHasString = b.types.includes('string');
  if (aHasString && bHasString) {
    if (a.format && a.format === b.format) merged.format = a.format;
  } else if (aHasString || bHasString) {
    const format = aHasString ? a.format : b.format;
    if (format) merged.format = format;
  }
  return merged;
}

/** Formato de várias amostras combinadas (undefined para lista vazia). */
export function inferJsonShapeFromSamples(samples: unknown[]): JsonShape | undefined {
  let shape: JsonShape | undefined;
  for (const sample of samples) {
    const sampleShape = inferJsonShape(sample);
    shape = shape ? mergeJsonShapes(shape, sampleShape) : sampleShape;
  }
  return shape;
}

/** Quantos campos o formato descreve (todos os níveis), para o resumo do check. */
export function countJsonShapeFields(shape: JsonShape): number {
  let count = 0;
  for (const field of shape.fields ?? []) count += 1 + countJsonShapeFields(field.shape);
  if (shape.items) count += countJsonShapeFields(shape.items);
  return count;
}

/** Tipo como aparece na tabela de diferenças: `string | null`, `array<number>`, `string (date-time)`. */
export function describeJsonShapeType(shape: JsonShape): string {
  if (shape.types.length === 0) return 'unknown';
  return shape.types.map((type) => {
    if (type === 'array' && shape.items && shape.items.types.length > 0) {
      const itemText = describeJsonShapeType(shape.items);
      return `array<${itemText}>`;
    }
    if (type === 'string' && shape.format) return `string (${shape.format})`;
    return type;
  }).join(' | ');
}

/** `data.items[].id`; chave que não é identificador vai entre colchetes: `meta["x-id"]`. */
export function appendJsonShapePath(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return path ? `${path}.${key}` : key;
  return `${path}[${JSON.stringify(key)}]`;
}

/**
 * Compara a resposta com a referência. Campo opcional ausente é aceito; tipo novo ou null onde
 * não havia são diferenças; os itens de arrays são conferidos contra o tipo dos itens (`[]` no
 * caminho). Cada caminho/tipo de diferença aparece uma vez.
 */
export function compareJsonWithShape(value: unknown, shape: JsonShape): JsonShapeDiff[] {
  const diffs: JsonShapeDiff[] = [];
  const seen = new Set<string>();
  const addDiff = (diff: JsonShapeDiff) => {
    const key = `${diff.kind}\u0000${diff.path}`;
    if (seen.has(key) || diffs.length >= JSON_SHAPE_DIFFS_MAX) return;
    seen.add(key);
    diffs.push(diff);
  };
  const walk = (current: unknown, expected: JsonShape, path: string, depth: number) => {
    if (expected.types.length === 0 || depth >= JSON_SHAPE_DEPTH_MAX || diffs.length >= JSON_SHAPE_DIFFS_MAX) return;
    const actualType = getValueType(current);
    if (!expected.types.includes(actualType)) {
      addDiff({ path, kind: actualType === 'null' ? 'unexpectedNull' : 'typeChanged', expected: describeJsonShapeType(expected), actual: actualType });
      return;
    }
    if (actualType === 'object') {
      const record = current as Record<string, unknown>;
      const fields = expected.fields ?? [];
      const known = new Set<string>();
      for (const field of fields) {
        known.add(field.name);
        const fieldPath = appendJsonShapePath(path, field.name);
        if (!hasOwn(record, field.name)) {
          if (!field.optional) addDiff({ path: fieldPath, kind: 'missing', expected: describeJsonShapeType(field.shape) });
          continue;
        }
        walk(record[field.name], field.shape, fieldPath, depth + 1);
      }
      for (const key of Object.keys(record)) {
        if (!known.has(key)) addDiff({ path: appendJsonShapePath(path, key), kind: 'added', actual: describeJsonShapeType(inferJsonShape(record[key])) });
      }
    } else if (actualType === 'array' && expected.items) {
      for (const item of (current as unknown[]).slice(0, JSON_SHAPE_ARRAY_ITEMS_MAX)) walk(item, expected.items, `${path}[]`, depth + 1);
    }
  };
  walk(value, shape, '', 0);
  return diffs;
}

/** O formato lido de um JSON importado é válido? (confere tipos, campos e itens recursivamente) */
export function isJsonShapeValid(data: unknown, depth = 0): data is JsonShape {
  if (depth > JSON_SHAPE_DEPTH_MAX + 1 || typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const shape = data as Record<string, unknown>;
  if (!Array.isArray(shape.types) || !shape.types.every((type) => TYPE_ORDER.includes(type as JsonValueType))) return false;
  if (new Set(shape.types).size !== shape.types.length) return false;
  if (shape.format !== undefined && shape.format !== 'date-time' && shape.format !== 'date') return false;
  if (shape.items !== undefined && !isJsonShapeValid(shape.items, depth + 1)) return false;
  if (shape.fields !== undefined) {
    if (!Array.isArray(shape.fields)) return false;
    const names = new Set<string>();
    for (const field of shape.fields as unknown[]) {
      if (typeof field !== 'object' || field === null) return false;
      const { name, optional, shape: fieldShape } = field as Record<string, unknown>;
      if (typeof name !== 'string' || typeof optional !== 'boolean' || names.has(name) || !isJsonShapeValid(fieldShape, depth + 1)) return false;
      names.add(name);
    }
  }
  return true;
}

/** Cópia só com os campos conhecidos (um JSON importado pode trazer lixo a mais). */
export function copyJsonShape(shape: JsonShape): JsonShape {
  const copy: JsonShape = { types: [...shape.types] };
  if (shape.fields) copy.fields = shape.fields.map((field) => ({ name: field.name, optional: field.optional, shape: copyJsonShape(field.shape) }));
  if (shape.items) copy.items = copyJsonShape(shape.items);
  if (shape.format) copy.format = shape.format;
  return copy;
}

// ───────────────────────────── padrão de URL ─────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Trecho do caminho que é um id: número, UUID, hash/ObjectId hex ou token longo com dígitos. */
export function isIdPathSegment(segment: string): boolean {
  if (/^\d+$/.test(segment) || UUID.test(segment)) return true;
  if (/^[0-9a-f]{12,}$/i.test(segment) && /\d/.test(segment)) return true;
  return /^[A-Za-z0-9_-]{16,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Padrão da URL para a referência de contrato: ids no caminho viram `:id` e a query é ignorada.
 * `regex` casa a mesma rota com qualquer id e qualquer query (`/users/1` e `/users/2?x=1`, mas não
 * `/users/1/orders`).
 */
export function getContractUrlPattern(url: string): { pattern: string; path: string; regex: string } {
  let origin = '';
  let pathname = url.split(/[?#]/)[0];
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    pathname = parsed.pathname;
  } catch {
    // URL relativa ou inválida: usa o texto antes da query.
  }
  const segments = pathname.split('/').map((segment) => (isIdPathSegment(segment) ? ':id' : segment));
  const path = segments.join('/');
  const regexPath = segments.map((segment) => (segment === ':id' ? '[^/?#]+' : escapeRegex(segment))).join('/');
  return { pattern: origin + path, path, regex: `^${escapeRegex(origin)}${regexPath}(?:[?#].*)?$` };
}
