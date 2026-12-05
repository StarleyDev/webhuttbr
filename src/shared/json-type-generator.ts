/**
 * "Gerar tipos" da Escuta: TypeScript (interfaces aninhadas), Zod e JSON Schema a partir do formato
 * inferido (json-shape.ts). Puro: o painel só mostra o texto e copia.
 */
import { isIdPathSegment } from './json-shape';
import type { JsonShape, JsonShapeField } from './types';

export type GeneratedTypeLanguage = 'typescript' | 'zod' | 'jsonSchema';
export const GENERATED_TYPE_LANGUAGES: readonly GeneratedTypeLanguage[] = ['typescript', 'zod', 'jsonSchema'];

const DEFAULT_ROOT_NAME = 'Root';
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** Palavras que não podem ser nome de interface/type. */
const RESERVED_TYPE_NAMES = new Set([
  'any', 'boolean', 'never', 'number', 'object', 'string', 'symbol', 'unknown', 'void', 'undefined', 'null',
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'return', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'while', 'with', 'implements', 'interface', 'let', 'package', 'private',
  'protected', 'public', 'static', 'yield', 'type', 'Record', 'Array', 'Date', 'Object', 'String', 'Number', 'Boolean',
]);

/** `user_address` / `user-address` / `userAddress` → `UserAddress`; começa com dígito → `_1Foo`. */
export function convertToPascalCase(text: string): string {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const pascal = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  if (!pascal) return '';
  return /^\d/.test(pascal) ? `_${pascal}` : pascal;
}

/** Nome do tipo raiz digitado pelo usuário, como identificador válido (padrão `Root`). */
export function getValidTypeName(name: string): string {
  const trimmed = name.trim();
  const candidate = IDENTIFIER.test(trimmed) ? trimmed : convertToPascalCase(trimmed);
  if (!candidate || RESERVED_TYPE_NAMES.has(candidate)) return candidate ? `${candidate}Type` : DEFAULT_ROOT_NAME;
  return candidate;
}

/** Singular simples (inglês) do nome do campo de um array: `items` → `item`, `categories` → `category`. */
export function convertToSingular(word: string): string {
  if (/ies$/i.test(word) && word.length > 4) return word.slice(0, -3) + (word.endsWith('IES') ? 'Y' : 'y');
  if (/(ss|us|is)$/i.test(word)) return word;
  if (/(sh|ch|x|z|ss)es$/i.test(word)) return word.slice(0, -2);
  if (/s$/i.test(word) && word.length > 2) return word.slice(0, -1);
  return word;
}

/**
 * Nome sugerido para o tipo raiz: o último trecho do caminho que não é id nem `:id`, no singular
 * (`/api/users/123` → `User`, `/v1/orders.json` → `Order`). Sem trecho útil: `Root`.
 */
export function getSuggestedTypeName(url: string): string {
  let pathname = url.split(/[?#]/)[0];
  try {
    pathname = new URL(url).pathname;
  } catch {
    // URL relativa ou padrão: usa o texto antes da query.
  }
  const segment = pathname.split('/')
    .filter((part) => part && !part.startsWith(':') && !isIdPathSegment(part) && !/^v\d+$/i.test(part))
    .pop() ?? '';
  const pascal = convertToPascalCase(segment.replace(/\.\w+$/, ''));
  return pascal ? getValidTypeName(convertToSingular(pascal)) : DEFAULT_ROOT_NAME;
}

/** Nome da propriedade: identificador fica como está; o resto, entre aspas (`"x-id"`, `"1st"`). */
export function formatPropertyKey(key: string): string {
  return IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

function getDateComment(shape: JsonShape): string | undefined {
  if (!shape.types.includes('string') || !shape.format) return undefined;
  return shape.format === 'date-time' ? 'ISO 8601 date-time' : 'ISO 8601 date (YYYY-MM-DD)';
}

/** Nome do tipo do item de um array, a partir do nome do array (`OrderItems` → `OrderItem`). */
function getItemTypeName(arrayName: string): string {
  const singular = convertToSingular(arrayName);
  return singular !== arrayName ? singular : `${arrayName}Item`;
}

// ───────────────────────────── TypeScript ─────────────────────────────

/**
 * Interfaces aninhadas: cada objeto vira uma interface com o nome do caminho (`User`, `UserAddress`,
 * `UserOrder`…), campo que faltou em alguma amostra vira opcional, união quando o tipo variou,
 * array vazio vira `unknown[]`, data ISO ganha comentário e chave inválida vai entre aspas.
 */
export function generateTypeScript(shape: JsonShape, rootName: string): string {
  const root = getValidTypeName(rootName);
  const usedNames = new Set<string>([root]);
  const declarations: string[] = [];

  const reserveName = (wanted: string): string => {
    const base = getValidTypeName(wanted);
    let name = base;
    for (let index = 2; usedNames.has(name); index++) name = `${base}${index}`;
    usedNames.add(name);
    return name;
  };

  const emitInterface = (objectShape: JsonShape, name: string): void => {
    const slot = declarations.length;
    declarations.push('');
    const lines = (objectShape.fields ?? []).map((field) => {
      const comment = getDateComment(field.shape);
      const expression = getTypeExpression(field.shape, `${name}${convertToPascalCase(field.name) || 'Field'}`);
      const line = `  ${formatPropertyKey(field.name)}${field.optional ? '?' : ''}: ${expression};`;
      return comment ? `  /** ${comment} */\n${line}` : line;
    });
    declarations[slot] = `export interface ${name} {\n${lines.join('\n')}${lines.length ? '\n' : ''}}`;
  };

  /** `nameHint` = nome que um objeto neste ponto receberia. */
  function getTypeExpression(current: JsonShape, nameHint: string): string {
    if (current.types.length === 0) return 'unknown';
    const parts = current.types.map((type) => {
      switch (type) {
        case 'object': {
          if (!current.fields?.length) return 'Record<string, unknown>';
          const name = reserveName(nameHint);
          emitInterface(current, name);
          return name;
        }
        case 'array': {
          if (!current.items || current.items.types.length === 0) return 'unknown[]';
          const itemExpression = getTypeExpression(current.items, getItemTypeName(nameHint));
          return current.items.types.length > 1 ? `(${itemExpression})[]` : `${itemExpression}[]`;
        }
        default:
          return type;
      }
    });
    return parts.join(' | ');
  }

  const isPlainObject = shape.types.length === 1 && shape.types[0] === 'object' && !!shape.fields?.length;
  if (isPlainObject) {
    emitInterface(shape, root);
  } else {
    const slot = declarations.length;
    declarations.push('');
    const objectHint = shape.types.length === 1 ? root : `${root}Object`;
    const expression = getTypeExpression(shape, shape.types.includes('array') && shape.types.length === 1 ? root : objectHint);
    const comment = getDateComment(shape);
    declarations[slot] = `${comment ? `/** ${comment} */\n` : ''}export type ${root} = ${expression};`;
  }
  return `${declarations.join('\n\n')}\n`;
}

// ───────────────────────────── Zod ─────────────────────────────

function indent(text: string, spaces: string): string {
  return text.split('\n').map((line, index) => (index === 0 ? line : spaces + line)).join('\n');
}

function getZodExpression(shape: JsonShape): string {
  if (shape.types.length === 0) return 'z.unknown()';
  const nonNull = shape.types.filter((type) => type !== 'null');
  const parts = nonNull.map((type) => {
    switch (type) {
      case 'string':
        if (shape.format === 'date-time') return 'z.string().datetime({ offset: true })';
        if (shape.format === 'date') return 'z.string().date()';
        return 'z.string()';
      case 'number': return 'z.number()';
      case 'boolean': return 'z.boolean()';
      case 'object': {
        if (!shape.fields?.length) return 'z.record(z.string(), z.unknown())';
        // `__proto__:` num literal troca o protótipo; entre colchetes vira campo de verdade.
        const lines = shape.fields.map((field: JsonShapeField) =>
          `  ${field.name === '__proto__' ? '["__proto__"]' : formatPropertyKey(field.name)}: ${indent(getZodExpression(field.shape), '  ')}${field.optional ? '.optional()' : ''},`);
        return `z.object({\n${lines.join('\n')}\n})`;
      }
      case 'array':
        return `z.array(${shape.items ? getZodExpression(shape.items) : 'z.unknown()'})`;
      default:
        return 'z.unknown()';
    }
  });
  const isNullable = shape.types.includes('null');
  if (parts.length === 0) return 'z.null()';
  const base = parts.length === 1 ? parts[0] : `z.union([${parts.join(', ')}])`;
  return isNullable ? `${base}.nullable()` : base;
}

/** Schema Zod (`z.object`…, opcionais com `.optional()`, null com `.nullable()`) e o tipo inferido. */
export function generateZodSchema(shape: JsonShape, rootName: string): string {
  const root = getValidTypeName(rootName);
  return `import { z } from 'zod';\n\nexport const ${root}Schema = ${getZodExpression(shape)};\n\nexport type ${root} = z.infer<typeof ${root}Schema>;\n`;
}

// ───────────────────────────── JSON Schema ─────────────────────────────

type JsonSchemaNode = Record<string, unknown>;

function getJsonSchemaNode(shape: JsonShape): JsonSchemaNode {
  if (shape.types.length === 0) return {};
  const nodes: JsonSchemaNode[] = shape.types.map((type) => {
    switch (type) {
      case 'string':
        return shape.format ? { type, format: shape.format } : { type };
      case 'object': {
        // fromEntries cria propriedade própria até para `__proto__`.
        const properties = Object.fromEntries((shape.fields ?? []).map((field) => [field.name, getJsonSchemaNode(field.shape)]));
        const required = (shape.fields ?? []).filter((field) => !field.optional).map((field) => field.name);
        return { type, properties, ...(required.length ? { required } : {}) };
      }
      case 'array':
        return shape.items && shape.items.types.length ? { type, items: getJsonSchemaNode(shape.items) } : { type };
      default:
        return { type };
    }
  });
  if (nodes.length === 1) return nodes[0];
  // Só tipos simples (sem campos/itens/formato): `"type": ["string", "null"]`; senão, anyOf.
  if (nodes.every((node) => Object.keys(node).length === 1)) return { type: nodes.map((node) => node.type) };
  return { anyOf: nodes };
}

/** JSON Schema (draft 2020-12) com `required` dos campos sempre presentes e `format` nas datas. */
export function generateJsonSchema(shape: JsonShape, rootName: string): string {
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', title: getValidTypeName(rootName), ...getJsonSchemaNode(shape) };
  return `${JSON.stringify(schema, null, 2)}\n`;
}

export function generateTypes(shape: JsonShape, rootName: string, language: GeneratedTypeLanguage): string {
  switch (language) {
    case 'typescript': return generateTypeScript(shape, rootName);
    case 'zod': return generateZodSchema(shape, rootName);
    case 'jsonSchema': return generateJsonSchema(shape, rootName);
  }
}
