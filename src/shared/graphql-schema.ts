/**
 * Parser pequeno de GraphQL, só o subconjunto que o mock por schema precisa. Puro (sem DOM nem
 * chrome.*): roda no painel, no service worker e no mundo da página. As mensagens de erro ficam em
 * inglês, como as de um servidor GraphQL (vão no `errors` da resposta e aparecem no editor).
 * - SDL: type, input, enum, interface, union, scalar, schema, extend, directive (ignorada),
 *   descrições, listas e non-null.
 * - Query: operações (com nome ou não), variáveis com valor padrão, campos com alias e argumentos,
 *   diretivas, fragments nomeados e inline.
 * - JSON de introspecção vira SDL (convertIntrospectionToSdl), para guardar sempre o mesmo formato.
 */

// ───────────────────────────── léxico ─────────────────────────────

type TokenKind = 'punctuator' | 'name' | 'int' | 'float' | 'string' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  line: number;
  column: number;
}

/** Erro de sintaxe com a posição (linha e coluna a partir de 1), como os servidores GraphQL informam. */
export class GraphqlSyntaxError extends Error {
  constructor(message: string, readonly line: number, readonly column: number) {
    super(`${message} (${line}:${column})`);
    this.name = 'GraphqlSyntaxError';
  }
}

const PUNCTUATORS = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}']);
const NAME_START = /[_A-Za-z]/;
const NAME_CONTINUE = /[_0-9A-Za-z]/;

/** Conteúdo de um block string ("""…"""): tira a indentação comum e as linhas em branco das pontas. */
function dedentBlockString(raw: string): string {
  const lines = raw.split(/\r\n|\r|\n/);
  let commonIndent: number | undefined;
  for (const line of lines.slice(1)) {
    const indent = line.length - line.trimStart().length;
    if (indent < line.length && (commonIndent === undefined || indent < commonIndent)) commonIndent = indent;
  }
  const result = lines.map((line, index) => (index === 0 || commonIndent === undefined ? line : line.slice(commonIndent)));
  while (result.length && !result[0].trim()) result.shift();
  while (result.length && !result[result.length - 1].trim()) result.pop();
  return result.join('\n');
}

function tokenizeGraphql(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  const fail = (message: string): never => { throw new GraphqlSyntaxError(message, line, index - lineStart + 1); };

  while (index < source.length) {
    const char = source[index];
    if (char === '\n') {
      index++;
      line++;
      lineStart = index;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r' || char === ',' || char === '﻿') {
      index++;
      continue;
    }
    if (char === '#') {
      while (index < source.length && source[index] !== '\n') index++;
      continue;
    }
    const column = index - lineStart + 1;
    if (char === '.' && source.startsWith('...', index)) {
      tokens.push({ kind: 'punctuator', value: '...', line, column });
      index += 3;
      continue;
    }
    if (PUNCTUATORS.has(char)) {
      tokens.push({ kind: 'punctuator', value: char, line, column });
      index++;
      continue;
    }
    if (NAME_START.test(char)) {
      const start = index;
      while (index < source.length && NAME_CONTINUE.test(source[index])) index++;
      tokens.push({ kind: 'name', value: source.slice(start, index), line, column });
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(source.slice(index));
      if (!match) fail('Invalid number');
      const text = match![0];
      tokens.push({ kind: match![2] || match![3] ? 'float' : 'int', value: text, line, column });
      index += text.length;
      continue;
    }
    if (source.startsWith('"""', index)) {
      const end = source.indexOf('"""', index + 3);
      if (end < 0) fail('Unterminated block string');
      const raw = source.slice(index + 3, end).replace(/\\"""/g, '"""');
      tokens.push({ kind: 'string', value: dedentBlockString(raw), line, column });
      for (let i = index; i < end + 3; i++) {
        if (source[i] === '\n') {
          line++;
          lineStart = i + 1;
        }
      }
      index = end + 3;
      continue;
    }
    if (char === '"') {
      let value = '';
      index++;
      while (index < source.length && source[index] !== '"') {
        if (source[index] === '\n') fail('Unterminated string');
        if (source[index] === '\\') {
          const escape = source[index + 1];
          const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
          if (escape in simple) {
            value += simple[escape];
            index += 2;
          } else if (escape === 'u') {
            const hex = source.slice(index + 2, index + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid unicode escape');
            value += String.fromCharCode(parseInt(hex, 16));
            index += 6;
          } else {
            fail('Invalid escape in string');
          }
          continue;
        }
        value += source[index];
        index++;
      }
      if (index >= source.length) fail('Unterminated string');
      index++;
      tokens.push({ kind: 'string', value, line, column });
      continue;
    }
    fail(`Unexpected character "${char}"`);
  }
  tokens.push({ kind: 'eof', value: '', line, column: index - lineStart + 1 });
  return tokens;
}

/** Leitor de tokens com as operações básicas de um parser descendente. */
class TokenReader {
  private position = 0;

  constructor(private readonly tokens: Token[]) {}

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.position + offset, this.tokens.length - 1)];
  }

  next(): Token {
    const token = this.peek();
    if (token.kind !== 'eof') this.position++;
    return token;
  }

  isPunctuator(value: string): boolean {
    const token = this.peek();
    return token.kind === 'punctuator' && token.value === value;
  }

  isName(value?: string): boolean {
    const token = this.peek();
    return token.kind === 'name' && (value === undefined || token.value === value);
  }

  skipPunctuator(value: string): boolean {
    if (!this.isPunctuator(value)) return false;
    this.position++;
    return true;
  }

  expectPunctuator(value: string): Token {
    if (!this.isPunctuator(value)) this.failAtCurrent(`Expected "${value}"`);
    return this.next();
  }

  expectName(value?: string): Token {
    if (!this.isName(value)) this.failAtCurrent(value ? `Expected "${value}"` : 'Expected Name');
    return this.next();
  }

  failAtCurrent(message: string): never {
    const token = this.peek();
    const found = token.kind === 'eof' ? '<EOF>' : `"${token.value}"`;
    throw new GraphqlSyntaxError(`${message}, found ${found}`, token.line, token.column);
  }
}

// ───────────────────────────── valores e tipos ─────────────────────────────

export type GraphqlValueNode =
  | { kind: 'variable'; name: string }
  | { kind: 'int' | 'float' | 'string' | 'boolean' | 'null' | 'enum'; value: string }
  | { kind: 'list'; values: GraphqlValueNode[] }
  | { kind: 'object'; fields: Array<{ name: string; value: GraphqlValueNode }> };

/** Referência de tipo: `User`, `[User!]!`. */
export type GraphqlTypeRef =
  | { kind: 'named'; name: string }
  | { kind: 'list'; ofType: GraphqlTypeRef }
  | { kind: 'nonNull'; ofType: GraphqlTypeRef };

function readValue(reader: TokenReader, isConstant: boolean): GraphqlValueNode {
  const token = reader.peek();
  if (token.kind === 'punctuator') {
    if (token.value === '$' && !isConstant) {
      reader.next();
      return { kind: 'variable', name: reader.expectName().value };
    }
    if (token.value === '[') {
      reader.next();
      const values: GraphqlValueNode[] = [];
      while (!reader.skipPunctuator(']')) {
        if (reader.peek().kind === 'eof') reader.failAtCurrent('Expected "]"');
        values.push(readValue(reader, isConstant));
      }
      return { kind: 'list', values };
    }
    if (token.value === '{') {
      reader.next();
      const fields: Array<{ name: string; value: GraphqlValueNode }> = [];
      while (!reader.skipPunctuator('}')) {
        const name = reader.expectName().value;
        reader.expectPunctuator(':');
        fields.push({ name, value: readValue(reader, isConstant) });
      }
      return { kind: 'object', fields };
    }
  }
  if (token.kind === 'int' || token.kind === 'float' || token.kind === 'string') {
    reader.next();
    return { kind: token.kind, value: token.value };
  }
  if (token.kind === 'name') {
    reader.next();
    if (token.value === 'true' || token.value === 'false') return { kind: 'boolean', value: token.value };
    if (token.value === 'null') return { kind: 'null', value: 'null' };
    return { kind: 'enum', value: token.value };
  }
  return reader.failAtCurrent('Expected value');
}

function readTypeRef(reader: TokenReader): GraphqlTypeRef {
  let type: GraphqlTypeRef;
  if (reader.skipPunctuator('[')) {
    type = { kind: 'list', ofType: readTypeRef(reader) };
    reader.expectPunctuator(']');
  } else {
    type = { kind: 'named', name: reader.expectName().value };
  }
  return reader.skipPunctuator('!') ? { kind: 'nonNull', ofType: type } : type;
}

/** Nome do tipo no fundo da referência (`[User!]!` → `User`). */
export function getNamedTypeName(type: GraphqlTypeRef): string {
  return type.kind === 'named' ? type.name : getNamedTypeName(type.ofType);
}

export function formatTypeRef(type: GraphqlTypeRef): string {
  if (type.kind === 'named') return type.name;
  if (type.kind === 'list') return `[${formatTypeRef(type.ofType)}]`;
  return `${formatTypeRef(type.ofType)}!`;
}

/** Valor JS de um valor da query, trocando as variáveis pelos valores recebidos. */
export function resolveGraphqlValue(node: GraphqlValueNode, variables: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'variable': return variables[node.name];
    case 'int': return Number.parseInt(node.value, 10);
    case 'float': return Number.parseFloat(node.value);
    case 'boolean': return node.value === 'true';
    case 'null': return null;
    case 'string':
    case 'enum': return node.value;
    case 'list': return node.values.map((value) => resolveGraphqlValue(value, variables));
    case 'object': return Object.fromEntries(node.fields.map((field) => [field.name, resolveGraphqlValue(field.value, variables)]));
  }
}

// ───────────────────────────── diretivas ─────────────────────────────

export interface GraphqlDirectiveNode {
  name: string;
  arguments: Record<string, GraphqlValueNode>;
}

function readArguments(reader: TokenReader, isConstant: boolean): Record<string, GraphqlValueNode> {
  const args: Record<string, GraphqlValueNode> = {};
  if (!reader.skipPunctuator('(')) return args;
  while (!reader.skipPunctuator(')')) {
    const name = reader.expectName().value;
    reader.expectPunctuator(':');
    args[name] = readValue(reader, isConstant);
  }
  return args;
}

function readDirectives(reader: TokenReader, isConstant: boolean): GraphqlDirectiveNode[] {
  const directives: GraphqlDirectiveNode[] = [];
  while (reader.skipPunctuator('@')) {
    const name = reader.expectName().value;
    directives.push({ name, arguments: readArguments(reader, isConstant) });
  }
  return directives;
}

// ───────────────────────────── SDL ─────────────────────────────

export interface GraphqlInputValueDefinition {
  name: string;
  type: GraphqlTypeRef;
}

export interface GraphqlFieldDefinition {
  name: string;
  type: GraphqlTypeRef;
  args: GraphqlInputValueDefinition[];
}

export type GraphqlTypeDefinition =
  | { kind: 'object' | 'interface'; name: string; fields: Map<string, GraphqlFieldDefinition>; interfaces: string[] }
  | { kind: 'input'; name: string; fields: Map<string, GraphqlInputValueDefinition> }
  | { kind: 'enum'; name: string; values: string[] }
  | { kind: 'union'; name: string; types: string[] }
  | { kind: 'scalar'; name: string };

export interface ParsedGraphqlSchema {
  /** Tipos na ordem em que aparecem (os escalares embutidos primeiro). */
  types: Map<string, GraphqlTypeDefinition>;
  queryType?: string;
  mutationType?: string;
  subscriptionType?: string;
}

export const BUILT_IN_SCALARS = ['Int', 'Float', 'String', 'Boolean', 'ID'] as const;

function skipDescription(reader: TokenReader): void {
  if (reader.peek().kind === 'string') reader.next();
}

function readImplementedInterfaces(reader: TokenReader): string[] {
  const names: string[] = [];
  if (!reader.isName('implements')) return names;
  reader.next();
  reader.skipPunctuator('&');
  do {
    names.push(reader.expectName().value);
  } while (reader.skipPunctuator('&'));
  return names;
}

function readArgumentDefinitions(reader: TokenReader): GraphqlInputValueDefinition[] {
  const args: GraphqlInputValueDefinition[] = [];
  if (!reader.skipPunctuator('(')) return args;
  while (!reader.skipPunctuator(')')) {
    args.push(readInputValueDefinition(reader));
  }
  return args;
}

function readInputValueDefinition(reader: TokenReader): GraphqlInputValueDefinition {
  skipDescription(reader);
  const name = reader.expectName().value;
  reader.expectPunctuator(':');
  const type = readTypeRef(reader);
  if (reader.skipPunctuator('=')) readValue(reader, true);
  readDirectives(reader, true);
  return { name, type };
}

function readFieldDefinitions(reader: TokenReader): GraphqlFieldDefinition[] {
  const fields: GraphqlFieldDefinition[] = [];
  if (!reader.skipPunctuator('{')) return fields;
  while (!reader.skipPunctuator('}')) {
    skipDescription(reader);
    const name = reader.expectName().value;
    const args = readArgumentDefinitions(reader);
    reader.expectPunctuator(':');
    const type = readTypeRef(reader);
    readDirectives(reader, true);
    fields.push({ name, type, args });
  }
  return fields;
}

function readDirectiveDefinition(reader: TokenReader): void {
  reader.expectPunctuator('@');
  reader.expectName();
  readArgumentDefinitions(reader);
  if (reader.isName('repeatable')) reader.next();
  reader.expectName('on');
  reader.skipPunctuator('|');
  do {
    reader.expectName();
  } while (reader.skipPunctuator('|'));
}

/** Tipo novo ou, no `extend`, junta campos/valores/membros ao que já existe. */
function addTypeDefinition(types: Map<string, GraphqlTypeDefinition>, definition: GraphqlTypeDefinition, isExtension: boolean): void {
  const existing = types.get(definition.name);
  if (!existing) {
    types.set(definition.name, definition);
    return;
  }
  if (!isExtension || existing.kind !== definition.kind) {
    // Redefinir um tipo sem `extend` (ou trocar o tipo) é erro no GraphQL; aqui junta como extensão
    // só quando o tipo bate, para aceitar schemas montados de vários arquivos colados juntos.
    if (existing.kind !== definition.kind) throw new Error(`Type "${definition.name}" defined twice with different kinds`);
  }
  if ((existing.kind === 'object' || existing.kind === 'interface') && (definition.kind === 'object' || definition.kind === 'interface')) {
    definition.fields.forEach((field, name) => existing.fields.set(name, field));
    existing.interfaces.push(...definition.interfaces.filter((name) => !existing.interfaces.includes(name)));
  } else if (existing.kind === 'input' && definition.kind === 'input') {
    definition.fields.forEach((field, name) => existing.fields.set(name, field));
  } else if (existing.kind === 'enum' && definition.kind === 'enum') {
    existing.values.push(...definition.values.filter((value) => !existing.values.includes(value)));
  } else if (existing.kind === 'union' && definition.kind === 'union') {
    existing.types.push(...definition.types.filter((name) => !existing.types.includes(name)));
  }
}

function readTypeSystemDefinition(reader: TokenReader, schema: ParsedGraphqlSchema, isExtension: boolean): void {
  const keyword = reader.expectName().value;
  switch (keyword) {
    case 'schema': {
      readDirectives(reader, true);
      if (!reader.skipPunctuator('{')) return;
      while (!reader.skipPunctuator('}')) {
        const operation = reader.expectName().value;
        reader.expectPunctuator(':');
        const typeName = reader.expectName().value;
        if (operation === 'query') schema.queryType = typeName;
        else if (operation === 'mutation') schema.mutationType = typeName;
        else if (operation === 'subscription') schema.subscriptionType = typeName;
      }
      return;
    }
    case 'scalar': {
      const name = reader.expectName().value;
      readDirectives(reader, true);
      addTypeDefinition(schema.types, { kind: 'scalar', name }, isExtension);
      return;
    }
    case 'type':
    case 'interface': {
      const name = reader.expectName().value;
      const interfaces = readImplementedInterfaces(reader);
      readDirectives(reader, true);
      const fields = new Map(readFieldDefinitions(reader).map((field) => [field.name, field]));
      addTypeDefinition(schema.types, { kind: keyword === 'type' ? 'object' : 'interface', name, fields, interfaces }, isExtension);
      return;
    }
    case 'input': {
      const name = reader.expectName().value;
      readDirectives(reader, true);
      const fields = new Map<string, GraphqlInputValueDefinition>();
      if (reader.skipPunctuator('{')) {
        while (!reader.skipPunctuator('}')) {
          const field = readInputValueDefinition(reader);
          fields.set(field.name, field);
        }
      }
      addTypeDefinition(schema.types, { kind: 'input', name, fields }, isExtension);
      return;
    }
    case 'enum': {
      const name = reader.expectName().value;
      readDirectives(reader, true);
      const values: string[] = [];
      if (reader.skipPunctuator('{')) {
        while (!reader.skipPunctuator('}')) {
          skipDescription(reader);
          values.push(reader.expectName().value);
          readDirectives(reader, true);
        }
      }
      addTypeDefinition(schema.types, { kind: 'enum', name, values }, isExtension);
      return;
    }
    case 'union': {
      const name = reader.expectName().value;
      readDirectives(reader, true);
      const types: string[] = [];
      if (reader.skipPunctuator('=')) {
        reader.skipPunctuator('|');
        do {
          types.push(reader.expectName().value);
        } while (reader.skipPunctuator('|'));
      }
      addTypeDefinition(schema.types, { kind: 'union', name, types }, isExtension);
      return;
    }
    case 'directive':
      if (isExtension) break;
      readDirectiveDefinition(reader);
      return;
    default:
      break;
  }
  const token = reader.peek();
  throw new GraphqlSyntaxError(`Unknown definition "${keyword}"`, token.line, token.column);
}

/** Erros de coerência: tipos usados mas não definidos, interface/union apontando para o que não existe. */
function getSchemaReferenceErrors(schema: ParsedGraphqlSchema): string[] {
  const errors: string[] = [];
  const requireType = (name: string, where: string) => {
    if (!schema.types.has(name)) errors.push(`Unknown type "${name}" (used in ${where})`);
  };
  for (const type of schema.types.values()) {
    if (type.kind === 'object' || type.kind === 'interface') {
      type.interfaces.forEach((name) => requireType(name, type.name));
      type.fields.forEach((field) => {
        requireType(getNamedTypeName(field.type), `${type.name}.${field.name}`);
        field.args.forEach((arg) => requireType(getNamedTypeName(arg.type), `${type.name}.${field.name}(${arg.name})`));
      });
    } else if (type.kind === 'input') {
      type.fields.forEach((field) => requireType(getNamedTypeName(field.type), `${type.name}.${field.name}`));
    } else if (type.kind === 'union') {
      type.types.forEach((name) => requireType(name, type.name));
    }
  }
  if (!schema.queryType) errors.push('Schema has no Query type');
  else requireType(schema.queryType, 'schema { query }');
  if (schema.mutationType) requireType(schema.mutationType, 'schema { mutation }');
  if (schema.subscriptionType) requireType(schema.subscriptionType, 'schema { subscription }');
  return errors;
}

/** Lê um SDL. Lança GraphqlSyntaxError (sintaxe) ou Error (tipo não definido, sem Query). */
export function parseGraphqlSdl(sdl: string): ParsedGraphqlSchema {
  const reader = new TokenReader(tokenizeGraphql(sdl));
  const schema: ParsedGraphqlSchema = { types: new Map() };
  BUILT_IN_SCALARS.forEach((name) => schema.types.set(name, { kind: 'scalar', name }));
  while (reader.peek().kind !== 'eof') {
    skipDescription(reader);
    const isExtension = reader.isName('extend');
    if (isExtension) reader.next();
    readTypeSystemDefinition(reader, schema, isExtension);
  }
  // Sem bloco `schema { … }`, valem os nomes padrão.
  if (!schema.queryType && schema.types.get('Query')?.kind === 'object') schema.queryType = 'Query';
  if (!schema.mutationType && schema.types.get('Mutation')?.kind === 'object') schema.mutationType = 'Mutation';
  if (!schema.subscriptionType && schema.types.get('Subscription')?.kind === 'object') schema.subscriptionType = 'Subscription';
  const errors = getSchemaReferenceErrors(schema);
  if (errors.length) throw new Error(errors.slice(0, 5).join('; ') + (errors.length > 5 ? ` (+${errors.length - 5})` : ''));
  return schema;
}

/** Tipos objeto que podem aparecer no lugar de uma interface ou union, na ordem do schema. */
export function getPossibleTypeNames(schema: ParsedGraphqlSchema, abstractTypeName: string): string[] {
  const abstract = schema.types.get(abstractTypeName);
  if (abstract?.kind === 'union') return abstract.types.filter((name) => schema.types.get(name)?.kind === 'object');
  if (abstract?.kind !== 'interface') return [];
  return [...schema.types.values()]
    .filter((type) => type.kind === 'object' && type.interfaces.includes(abstractTypeName))
    .map((type) => type.name);
}

// ───────────────────────────── query ─────────────────────────────

export type GraphqlSelectionNode =
  | {
      kind: 'field'; alias?: string; name: string; arguments: Record<string, GraphqlValueNode>;
      directives: GraphqlDirectiveNode[]; selectionSet?: GraphqlSelectionNode[]; line: number; column: number;
    }
  | { kind: 'fragmentSpread'; name: string; directives: GraphqlDirectiveNode[]; line: number; column: number }
  | { kind: 'inlineFragment'; typeCondition?: string; directives: GraphqlDirectiveNode[]; selectionSet: GraphqlSelectionNode[] };

export type GraphqlOperationType = 'query' | 'mutation' | 'subscription';

export interface GraphqlVariableDefinition {
  name: string;
  type: GraphqlTypeRef;
  defaultValue?: GraphqlValueNode;
}

export interface GraphqlOperationNode {
  operation: GraphqlOperationType;
  name?: string;
  variableDefinitions: GraphqlVariableDefinition[];
  selectionSet: GraphqlSelectionNode[];
  line: number;
  column: number;
}

export interface GraphqlFragmentNode {
  name: string;
  typeCondition: string;
  selectionSet: GraphqlSelectionNode[];
}

export interface GraphqlQueryDocument {
  operations: GraphqlOperationNode[];
  fragments: Map<string, GraphqlFragmentNode>;
}

function readSelectionSet(reader: TokenReader): GraphqlSelectionNode[] {
  reader.expectPunctuator('{');
  const selections: GraphqlSelectionNode[] = [];
  while (!reader.skipPunctuator('}')) {
    if (reader.peek().kind === 'eof') reader.failAtCurrent('Expected "}"');
    const start = reader.peek();
    if (reader.skipPunctuator('...')) {
      if (reader.isName() && !reader.isName('on')) {
        const name = reader.next().value;
        selections.push({ kind: 'fragmentSpread', name, directives: readDirectives(reader, false), line: start.line, column: start.column });
        continue;
      }
      let typeCondition: string | undefined;
      if (reader.isName('on')) {
        reader.next();
        typeCondition = reader.expectName().value;
      }
      const directives = readDirectives(reader, false);
      selections.push({ kind: 'inlineFragment', typeCondition, directives, selectionSet: readSelectionSet(reader) });
      continue;
    }
    const first = reader.expectName();
    let alias: string | undefined;
    let name = first.value;
    if (reader.skipPunctuator(':')) {
      alias = first.value;
      name = reader.expectName().value;
    }
    const args = readArguments(reader, false);
    const directives = readDirectives(reader, false);
    const selectionSet = reader.isPunctuator('{') ? readSelectionSet(reader) : undefined;
    selections.push({
      kind: 'field', ...(alias ? { alias } : {}), name, arguments: args, directives,
      ...(selectionSet ? { selectionSet } : {}), line: first.line, column: first.column,
    });
  }
  return selections;
}

function readVariableDefinitions(reader: TokenReader): GraphqlVariableDefinition[] {
  const definitions: GraphqlVariableDefinition[] = [];
  if (!reader.skipPunctuator('(')) return definitions;
  while (!reader.skipPunctuator(')')) {
    reader.expectPunctuator('$');
    const name = reader.expectName().value;
    reader.expectPunctuator(':');
    const type = readTypeRef(reader);
    const defaultValue = reader.skipPunctuator('=') ? readValue(reader, true) : undefined;
    readDirectives(reader, true);
    definitions.push({ name, type, ...(defaultValue ? { defaultValue } : {}) });
  }
  return definitions;
}

/** Lê o documento da requisição (operações e fragments). Lança GraphqlSyntaxError. */
export function parseGraphqlQuery(query: string): GraphqlQueryDocument {
  const reader = new TokenReader(tokenizeGraphql(query));
  const document: GraphqlQueryDocument = { operations: [], fragments: new Map() };
  if (reader.peek().kind === 'eof') reader.failAtCurrent('Empty document');
  while (reader.peek().kind !== 'eof') {
    const start = reader.peek();
    if (reader.isPunctuator('{')) {
      document.operations.push({
        operation: 'query', variableDefinitions: [], selectionSet: readSelectionSet(reader), line: start.line, column: start.column,
      });
      continue;
    }
    const keyword = reader.expectName().value;
    if (keyword === 'fragment') {
      const name = reader.expectName().value;
      reader.expectName('on');
      const typeCondition = reader.expectName().value;
      readDirectives(reader, false);
      document.fragments.set(name, { name, typeCondition, selectionSet: readSelectionSet(reader) });
      continue;
    }
    if (keyword !== 'query' && keyword !== 'mutation' && keyword !== 'subscription') {
      throw new GraphqlSyntaxError(`Expected query, mutation, subscription or fragment, found "${keyword}"`, start.line, start.column);
    }
    const name = reader.isName() ? reader.next().value : undefined;
    const variableDefinitions = readVariableDefinitions(reader);
    readDirectives(reader, false);
    document.operations.push({
      operation: keyword, ...(name ? { name } : {}), variableDefinitions, selectionSet: readSelectionSet(reader),
      line: start.line, column: start.column,
    });
  }
  return document;
}

// ───────────────────────────── introspecção → SDL ─────────────────────────────

interface IntrospectionTypeRef {
  kind?: unknown;
  name?: unknown;
  ofType?: IntrospectionTypeRef | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatIntrospectionTypeRef(ref: IntrospectionTypeRef | null | undefined, depth = 0): string {
  if (!ref || depth > 20) throw new Error('Invalid type reference in introspection');
  if (ref.kind === 'NON_NULL') return `${formatIntrospectionTypeRef(ref.ofType, depth + 1)}!`;
  if (ref.kind === 'LIST') return `[${formatIntrospectionTypeRef(ref.ofType, depth + 1)}]`;
  if (typeof ref.name !== 'string') throw new Error('Unnamed type in introspection');
  return ref.name;
}

function getIntrospectionNames(list: unknown): string[] {
  return Array.isArray(list) ? list.filter(isRecord).map((item) => item.name).filter((name): name is string => typeof name === 'string') : [];
}

function formatIntrospectionArgs(args: unknown): string {
  if (!Array.isArray(args) || args.length === 0) return '';
  const parts = args.filter(isRecord).map((arg) => `${String(arg.name)}: ${formatIntrospectionTypeRef(arg.type as IntrospectionTypeRef)}`);
  return parts.length ? `(${parts.join(', ')})` : '';
}

/**
 * Resultado JSON de introspecção (`{ data: { __schema } }` ou `{ __schema }`) em SDL. Os tipos
 * internos (`__Type`…) e os escalares embutidos ficam de fora. Lança Error se não for introspecção.
 */
export function convertIntrospectionToSdl(json: unknown): string {
  const root = isRecord(json) && isRecord(json.data) ? json.data : json;
  const schema = isRecord(root) ? root.__schema : undefined;
  if (!isRecord(schema) || !Array.isArray(schema.types)) throw new Error('JSON is not an introspection result (__schema.types)');
  const blocks: string[] = [];
  const rootName = (value: unknown) => (isRecord(value) && typeof value.name === 'string' ? value.name : undefined);
  const roots = [['query', rootName(schema.queryType)], ['mutation', rootName(schema.mutationType)], ['subscription', rootName(schema.subscriptionType)]]
    .filter((entry): entry is [string, string] => !!entry[1]);
  blocks.push(`schema {\n${roots.map(([operation, name]) => `  ${operation}: ${name}`).join('\n')}\n}`);
  for (const type of schema.types.filter(isRecord)) {
    const name = type.name;
    if (typeof name !== 'string' || name.startsWith('__')) continue;
    switch (type.kind) {
      case 'SCALAR':
        if (!(BUILT_IN_SCALARS as readonly string[]).includes(name)) blocks.push(`scalar ${name}`);
        break;
      case 'OBJECT':
      case 'INTERFACE': {
        const interfaces = getIntrospectionNames(type.interfaces);
        const fields = (Array.isArray(type.fields) ? type.fields : []).filter(isRecord)
          .map((field) => `  ${String(field.name)}${formatIntrospectionArgs(field.args)}: ${formatIntrospectionTypeRef(field.type as IntrospectionTypeRef)}`);
        const keyword = type.kind === 'OBJECT' ? 'type' : 'interface';
        blocks.push(`${keyword} ${name}${interfaces.length ? ` implements ${interfaces.join(' & ')}` : ''}${fields.length ? ` {\n${fields.join('\n')}\n}` : ''}`);
        break;
      }
      case 'INPUT_OBJECT': {
        const fields = (Array.isArray(type.inputFields) ? type.inputFields : []).filter(isRecord)
          .map((field) => `  ${String(field.name)}: ${formatIntrospectionTypeRef(field.type as IntrospectionTypeRef)}`);
        blocks.push(`input ${name}${fields.length ? ` {\n${fields.join('\n')}\n}` : ''}`);
        break;
      }
      case 'ENUM': {
        const values = getIntrospectionNames(type.enumValues);
        blocks.push(`enum ${name}${values.length ? ` {\n${values.map((value) => `  ${value}`).join('\n')}\n}` : ''}`);
        break;
      }
      case 'UNION': {
        const members = getIntrospectionNames(type.possibleTypes);
        blocks.push(`union ${name}${members.length ? ` = ${members.join(' | ')}` : ''}`);
        break;
      }
      default:
        break;
    }
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Texto que o usuário colou ou carregou (SDL ou JSON de introspecção) como SDL validado.
 * Devolve o SDL (o de introspecção convertido) ou o erro de leitura.
 */
export function convertTextToGraphqlSdl(text: string): { sdl: string } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { error: 'Empty schema' };
  try {
    let sdl = trimmed;
    if (trimmed.startsWith('{')) {
      let json: unknown;
      try {
        json = JSON.parse(trimmed);
      } catch (error) {
        return { error: `Invalid JSON: ${(error as Error).message}` };
      }
      sdl = convertIntrospectionToSdl(json);
    }
    parseGraphqlSdl(sdl);
    return { sdl };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
