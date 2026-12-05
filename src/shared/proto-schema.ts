/**
 * Arquivos .proto: parser próprio (proto2, proto3 e editions no essencial), registro de tipos com
 * os imports entre os arquivos e conversão mensagem ⇄ JSON pelo tipo.
 *
 * Por que não protobufjs: o encode/decode dele gera código com `new Function`, bloqueado pela CSP
 * das páginas da extensão (MV3 não aceita 'unsafe-eval'). Aqui a conversão é interpretada, pelo
 * registro, e o parser fica pequeno (só o painel carrega este módulo).
 *
 * O JSON segue o mapeamento do Protobuf no essencial: campos pelo nome do .proto (na entrada também
 * aceita o lowerCamelCase), enum pelo nome, 64 bits como string, bytes em base64, map como objeto.
 * Só aparecem os campos presentes no fio. Campo desconhecido (ou de wire type diferente do .proto) aparece
 * na forma crua com `#` na frente (`"#7:varint"`).
 */
import { decodeBase64ToBytes, encodeBytesToBase64 } from './base64';
import {
  ProtobufDecodeError, ProtobufReader, ProtobufWriter, WIRE_TYPE, decodeRawProtobuf, decodeZigZag, encodeZigZag,
} from './protobuf-wire';

export interface ProtoSourceFile {
  name: string;
  content: string;
}

export type ProtoFieldLabel = 'singular' | 'optional' | 'required' | 'repeated';

export interface ProtoField {
  name: string;
  number: number;
  label: ProtoFieldLabel;
  /** Tipo escalar (`int32`, `string`…) ou nome completo do tipo (`pkg.Msg`, `pkg.Enum`), já resolvido. */
  type: string;
  /** Só em `map<K, V>`: tipo da chave (`type` é o do valor). */
  mapKeyType?: string;
  /** `[packed = …]` explícito no .proto. */
  packed?: boolean;
  /** Grupo do proto2 (wire types 3/4). */
  isGroup?: boolean;
  /** Nome do tipo como escrito no .proto e o escopo onde apareceu (para resolver depois). */
  typeReference?: string;
  scope?: string;
}

export interface ProtoMessageType {
  kind: 'message';
  fullName: string;
  fields: ProtoField[];
  syntax: 'proto2' | 'proto3' | 'editions';
  fileName: string;
}

export interface ProtoEnumType {
  kind: 'enum';
  fullName: string;
  values: { name: string; number: number }[];
  fileName: string;
}

export interface ProtoMethod {
  name: string;
  /** Nomes completos, já resolvidos. */
  requestType: string;
  responseType: string;
  requestStream: boolean;
  responseStream: boolean;
}

export interface ProtoService {
  fullName: string;
  methods: ProtoMethod[];
  fileName: string;
}

export interface ParsedProtoFile {
  name: string;
  packageName: string;
  imports: string[];
  messages: ProtoMessageType[];
  enums: ProtoEnumType[];
  services: (Omit<ProtoService, 'methods'> & { methods: (ProtoMethod & { scope: string })[] })[];
}

export interface ProtoRegistry {
  messages: Map<string, ProtoMessageType>;
  enums: Map<string, ProtoEnumType>;
  services: Map<string, ProtoService>;
  /** Erros por arquivo (sintaxe, tipo não encontrado). */
  errors: { fileName: string; message: string }[];
  /** Imports que nenhum arquivo importado atende (os tipos do Google já vêm embutidos). */
  missingImports: string[];
}

export class ProtoParseError extends Error {
  constructor(message: string, readonly line: number) {
    super(`${message} (line ${line})`);
  }
}

// ───────────────────────────── tokens ─────────────────────────────

interface Token {
  /** `word` = identificador/palavra-chave (pode ter pontos), `number`, `string` ou um símbolo. */
  kind: 'word' | 'number' | 'string' | 'symbol';
  text: string;
  line: number;
}

function tokenizeProto(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === '\n') { line++; i++; continue; }
    if (/\s/.test(char)) { i++; continue; }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? source.length : end + 2;
      for (let j = i; j < stop; j++) if (source[j] === '\n') line++;
      i = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      let text = '';
      const startLine = line;
      i++;
      while (i < source.length && source[i] !== char) {
        if (source[i] === '\\' && i + 1 < source.length) {
          const escaped = source[i + 1];
          text += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
          i += 2;
        } else {
          if (source[i] === '\n') line++;
          text += source[i++];
        }
      }
      if (i >= source.length) throw new ProtoParseError('unterminated string', startLine);
      i++;
      // "a" "b" seguidos viram uma string só.
      const previous = tokens[tokens.length - 1];
      if (previous?.kind === 'string') previous.text += text;
      else tokens.push({ kind: 'string', text, line: startLine });
      continue;
    }
    const wordMatch = /^\.?[A-Za-z_][\w.]*/.exec(source.slice(i, i + 512));
    if (wordMatch) {
      tokens.push({ kind: 'word', text: wordMatch[0], line });
      i += wordMatch[0].length;
      continue;
    }
    const numberMatch = /^(0[xX][0-9a-fA-F]+|\d+(\.\d*)?([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)/.exec(source.slice(i, i + 64));
    if (numberMatch) {
      tokens.push({ kind: 'number', text: numberMatch[0], line });
      i += numberMatch[0].length;
      continue;
    }
    tokens.push({ kind: 'symbol', text: char, line });
    i++;
  }
  return tokens;
}

// ───────────────────────────── parser ─────────────────────────────

const SCALAR_TYPES = new Set([
  'double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64',
  'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes',
]);

export function isProtoScalarType(type: string): boolean {
  return SCALAR_TYPES.has(type);
}

class ProtoParser {
  private position = 0;
  private packageName = '';
  private syntax: ProtoMessageType['syntax'] = 'proto2';
  private readonly result: ParsedProtoFile;

  constructor(private readonly tokens: Token[], fileName: string) {
    this.result = { name: fileName, packageName: '', imports: [], messages: [], enums: [], services: [] };
  }

  parseFile(): ParsedProtoFile {
    while (!this.isAtEnd()) {
      const word = this.peek().text;
      if (this.consumeIf(';')) continue;
      if (word === 'syntax' || word === 'edition') {
        this.next();
        this.expect('=');
        const value = this.expectKind('string').text;
        this.syntax = word === 'edition' ? 'editions' : value === 'proto3' ? 'proto3' : 'proto2';
        this.expect(';');
      } else if (word === 'package') {
        this.next();
        this.packageName = this.expectKind('word').text;
        this.result.packageName = this.packageName;
        this.expect(';');
      } else if (word === 'import') {
        this.next();
        if (this.peek().text === 'public' || this.peek().text === 'weak') this.next();
        this.result.imports.push(this.expectKind('string').text);
        this.expect(';');
      } else if (word === 'option') {
        this.skipStatement();
      } else if (word === 'message') {
        this.parseMessage(this.packageName);
      } else if (word === 'enum') {
        this.parseEnum(this.packageName);
      } else if (word === 'service') {
        this.parseService();
      } else if (word === 'extend') {
        this.skipDeclarationWithBlock();
      } else {
        this.fail(`unexpected "${word}"`);
      }
    }
    return this.result;
  }

  private joinName(scope: string, name: string): string {
    return scope ? `${scope}.${name}` : name;
  }

  private parseMessage(scope: string, nameOverride?: string): ProtoMessageType {
    if (!nameOverride) this.next(); // "message"
    const name = nameOverride ?? this.expectKind('word').text;
    const fullName = this.joinName(scope, name);
    const message: ProtoMessageType = { kind: 'message', fullName, fields: [], syntax: this.syntax, fileName: this.result.name };
    this.result.messages.push(message);
    this.expect('{');
    while (!this.consumeIf('}')) {
      if (this.isAtEnd()) this.fail('missing "}"');
      const word = this.peek().text;
      if (this.consumeIf(';')) continue;
      if (word === 'message' && this.peekAt(1).kind === 'word') {
        this.parseMessage(fullName);
      } else if (word === 'enum' && this.peekAt(1).kind === 'word') {
        this.parseEnum(fullName);
      } else if (word === 'option' || word === 'reserved' || word === 'extensions') {
        this.skipStatement();
      } else if (word === 'extend') {
        this.skipDeclarationWithBlock();
      } else if (word === 'oneof') {
        this.next();
        this.expectKind('word');
        this.expect('{');
        while (!this.consumeIf('}')) {
          if (this.isAtEnd()) this.fail('missing "}"');
          if (this.consumeIf(';')) continue;
          if (this.peek().text === 'option') this.skipStatement();
          else message.fields.push(this.parseField(fullName, 'optional'));
        }
      } else {
        message.fields.push(this.parseField(fullName));
      }
    }
    return message;
  }

  /** `[label] tipo nome = N [opções];`, `map<K, V> nome = N;` ou grupo do proto2. */
  private parseField(scope: string, forcedLabel?: ProtoFieldLabel): ProtoField {
    let label: ProtoFieldLabel = forcedLabel ?? 'singular';
    const first = this.peek().text;
    if (first === 'repeated' || first === 'optional' || first === 'required') {
      label = first;
      this.next();
    }
    let field: ProtoField;
    if (this.peek().text === 'map' && this.peekAt(1).text === '<') {
      this.next();
      this.expect('<');
      const keyType = this.expectKind('word').text;
      this.expect(',');
      const valueType = this.expectKind('word').text;
      this.expect('>');
      const name = this.expectKind('word').text;
      this.expect('=');
      field = { name, number: this.parseInteger(), label: 'repeated', type: valueType, mapKeyType: keyType };
    } else if (this.peek().text === 'group' && this.peekAt(1).kind === 'word' && this.peekAt(2).text === '=') {
      this.next();
      const groupName = this.expectKind('word').text;
      this.expect('=');
      const number = this.parseInteger();
      if (this.peek().text === '[') this.skipBalanced('[', ']');
      this.parseMessage(scope, groupName);
      return { name: groupName.toLowerCase(), number, label, type: groupName, isGroup: true, typeReference: groupName, scope };
    } else {
      const type = this.expectKind('word').text;
      const name = this.expectKind('word').text;
      this.expect('=');
      field = { name, number: this.parseInteger(), label, type };
    }
    if (this.peek().text === '[') this.parseFieldOptions(field);
    this.expect(';');
    if (!isProtoScalarType(field.type)) {
      field.typeReference = field.type;
      field.scope = scope;
    }
    return field;
  }

  private parseFieldOptions(field: ProtoField): void {
    this.expect('[');
    let depth = 1;
    while (depth > 0) {
      if (this.isAtEnd()) this.fail('missing "]"');
      const token = this.next();
      if (token.text === '[') depth++;
      else if (token.text === ']') depth--;
      else if (depth === 1 && token.text === 'packed' && this.peek().text === '=') {
        this.next();
        field.packed = this.next().text === 'true';
      }
    }
  }

  private parseInteger(): number {
    let sign = 1;
    if (this.consumeIf('-')) sign = -1;
    const token = this.expectKind('number');
    const value = token.text.startsWith('0x') || token.text.startsWith('0X') ? parseInt(token.text, 16)
      : /^0\d+$/.test(token.text) ? parseInt(token.text, 8) : Number(token.text);
    if (!Number.isInteger(value)) this.fail(`invalid number "${token.text}"`);
    return sign * value;
  }

  private parseEnum(scope: string): void {
    this.next(); // "enum"
    const name = this.expectKind('word').text;
    const enumType: ProtoEnumType = { kind: 'enum', fullName: this.joinName(scope, name), values: [], fileName: this.result.name };
    this.result.enums.push(enumType);
    this.expect('{');
    while (!this.consumeIf('}')) {
      if (this.isAtEnd()) this.fail('missing "}"');
      if (this.consumeIf(';')) continue;
      const word = this.peek().text;
      if (word === 'option' || word === 'reserved') {
        this.skipStatement();
        continue;
      }
      const valueName = this.expectKind('word').text;
      this.expect('=');
      const number = this.parseInteger();
      if (this.peek().text === '[') this.skipBalanced('[', ']');
      this.expect(';');
      enumType.values.push({ name: valueName, number });
    }
  }

  private parseService(): void {
    this.next(); // "service"
    const name = this.expectKind('word').text;
    const service: ParsedProtoFile['services'][number] = { fullName: this.joinName(this.packageName, name), methods: [], fileName: this.result.name };
    this.result.services.push(service);
    this.expect('{');
    while (!this.consumeIf('}')) {
      if (this.isAtEnd()) this.fail('missing "}"');
      if (this.consumeIf(';')) continue;
      if (this.peek().text === 'option') {
        this.skipStatement();
        continue;
      }
      if (this.next().text !== 'rpc') this.fail('expected "rpc"');
      const methodName = this.expectKind('word').text;
      this.expect('(');
      const requestStream = this.peek().text === 'stream' && this.peekAt(1).kind === 'word' ? (this.next(), true) : false;
      const requestType = this.expectKind('word').text;
      this.expect(')');
      if (this.next().text !== 'returns') this.fail('expected "returns"');
      this.expect('(');
      const responseStream = this.peek().text === 'stream' && this.peekAt(1).kind === 'word' ? (this.next(), true) : false;
      const responseType = this.expectKind('word').text;
      this.expect(')');
      if (this.peek().text === '{') this.skipBalanced('{', '}');
      else this.expect(';');
      service.methods.push({ name: methodName, requestType, responseType, requestStream, responseStream, scope: this.packageName });
    }
  }

  /** Pula até o `;` do fim, atravessando `{ … }` e `[ … ]` (valores agregados de opções). */
  private skipStatement(): void {
    while (!this.isAtEnd()) {
      const text = this.peek().text;
      if (text === '{') { this.skipBalanced('{', '}'); continue; }
      if (text === '[') { this.skipBalanced('[', ']'); continue; }
      this.next();
      if (text === ';') return;
    }
  }

  private skipDeclarationWithBlock(): void {
    while (!this.isAtEnd() && this.peek().text !== '{') this.next();
    this.skipBalanced('{', '}');
  }

  private skipBalanced(open: string, close: string): void {
    this.expect(open);
    let depth = 1;
    while (depth > 0) {
      if (this.isAtEnd()) this.fail(`missing "${close}"`);
      const token = this.next();
      if (token.kind !== 'symbol') continue;
      if (token.text === open) depth++;
      else if (token.text === close) depth--;
    }
  }

  private isAtEnd(): boolean {
    return this.position >= this.tokens.length;
  }

  private peek(): Token {
    return this.tokens[this.position] ?? { kind: 'symbol', text: '', line: this.tokens[this.tokens.length - 1]?.line ?? 1 };
  }

  private peekAt(offset: number): Token {
    return this.tokens[this.position + offset] ?? { kind: 'symbol', text: '', line: 0 };
  }

  private next(): Token {
    const token = this.peek();
    this.position++;
    return token;
  }

  private consumeIf(symbol: string): boolean {
    const token = this.peek();
    if (token.kind === 'symbol' && token.text === symbol) {
      this.position++;
      return true;
    }
    return false;
  }

  private expect(symbol: string): void {
    if (!this.consumeIf(symbol)) this.fail(`expected "${symbol}" but found "${this.peek().text || 'end of file'}"`);
  }

  private expectKind(kind: Token['kind']): Token {
    const token = this.peek();
    if (token.kind !== kind) this.fail(`expected ${kind} but found "${token.text || 'end of file'}"`);
    this.position++;
    return token;
  }

  private fail(message: string): never {
    throw new ProtoParseError(message, this.peek().line);
  }
}

export function parseProtoFile(file: ProtoSourceFile): ParsedProtoFile {
  return new ProtoParser(tokenizeProto(file.content), file.name).parseFile();
}

// ───────────────────────────── tipos do Google embutidos ─────────────────────────────

const WELL_KNOWN_PROTO: ProtoSourceFile = {
  name: 'google/protobuf (built-in)',
  content: `syntax = "proto3"; package google.protobuf;
message Timestamp { int64 seconds = 1; int32 nanos = 2; }
message Duration { int64 seconds = 1; int32 nanos = 2; }
message Empty {}
message FieldMask { repeated string paths = 1; }
message Any { string type_url = 1; bytes value = 2; }
message DoubleValue { double value = 1; } message FloatValue { float value = 1; }
message Int64Value { int64 value = 1; } message UInt64Value { uint64 value = 1; }
message Int32Value { int32 value = 1; } message UInt32Value { uint32 value = 1; }
message BoolValue { bool value = 1; } message StringValue { string value = 1; } message BytesValue { bytes value = 1; }
message Struct { map<string, Value> fields = 1; }
message Value { oneof kind { NullValue null_value = 1; double number_value = 2; string string_value = 3; bool bool_value = 4; Struct struct_value = 5; ListValue list_value = 6; } }
enum NullValue { NULL_VALUE = 0; }
message ListValue { repeated Value values = 1; }`,
};

/** Imports dos tipos do Google: já atendidos pelos embutidos. */
function isWellKnownImport(path: string): boolean {
  return /^google\/protobuf\/(timestamp|duration|empty|field_mask|any|wrappers|struct)\.proto$/.test(path);
}

// ───────────────────────────── registro ─────────────────────────────

/**
 * Resolve um nome como o protoc: relativo ao escopo, do mais interno para fora
 * (`a.b.C` procurado em `pkg.Outer.a.b.C`, `pkg.a.b.C`, `a.b.C`). Nome com `.` inicial é absoluto.
 */
function resolveTypeName(registry: ProtoRegistry, reference: string, scope: string): string | undefined {
  const exists = (name: string) => registry.messages.has(name) || registry.enums.has(name);
  if (reference.startsWith('.')) return exists(reference.slice(1)) ? reference.slice(1) : undefined;
  const parts = scope ? scope.split('.') : [];
  for (let length = parts.length; length >= 0; length--) {
    const candidate = [...parts.slice(0, length), reference].join('.');
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

function getImportBaseName(path: string): string {
  return path.split('/').pop() ?? path;
}

/** Junta os arquivos (e os tipos do Google) num registro, com os nomes dos tipos resolvidos. */
export function buildProtoRegistry(files: ProtoSourceFile[]): ProtoRegistry {
  const registry: ProtoRegistry = { messages: new Map(), enums: new Map(), services: new Map(), errors: [], missingImports: [] };
  const parsedFiles: ParsedProtoFile[] = [];
  for (const file of [WELL_KNOWN_PROTO, ...files]) {
    try {
      parsedFiles.push(parseProtoFile(file));
    } catch (error) {
      registry.errors.push({ fileName: file.name, message: error instanceof Error ? error.message : String(error) });
    }
  }
  // Import atendido pelo caminho inteiro ou pelo nome do arquivo (o usuário escolhe arquivos soltos).
  const importedNames = new Set(files.flatMap((file) => [file.name, getImportBaseName(file.name)]));
  for (const parsed of parsedFiles) {
    for (const message of parsed.messages) registry.messages.set(message.fullName, message);
    for (const enumType of parsed.enums) registry.enums.set(enumType.fullName, enumType);
    for (const importPath of parsed.imports) {
      if (isWellKnownImport(importPath) || importedNames.has(importPath) || importedNames.has(getImportBaseName(importPath))) continue;
      if (!registry.missingImports.includes(importPath)) registry.missingImports.push(importPath);
    }
  }
  for (const message of registry.messages.values()) {
    for (const field of message.fields) {
      if (!field.typeReference) continue;
      const resolved = resolveTypeName(registry, field.typeReference, field.scope ?? '');
      if (resolved) field.type = resolved;
      else registry.errors.push({ fileName: message.fileName, message: `type "${field.typeReference}" not found (${message.fullName}.${field.name})` });
    }
  }
  for (const parsed of parsedFiles) {
    for (const service of parsed.services) {
      registry.services.set(service.fullName, {
        fullName: service.fullName,
        fileName: service.fileName,
        methods: service.methods.map(({ scope, ...method }) => ({
          ...method,
          requestType: resolveTypeName(registry, method.requestType, scope) ?? method.requestType,
          responseType: resolveTypeName(registry, method.responseType, scope) ?? method.responseType,
        })),
      });
    }
  }
  return registry;
}

/** Tipos de mensagem do usuário (sem os embutidos do Google), em ordem alfabética. */
export function getUserMessageTypeNames(registry: ProtoRegistry): string[] {
  return [...registry.messages.values()]
    .filter((message) => message.fileName !== WELL_KNOWN_PROTO.name)
    .map((message) => message.fullName)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Método gRPC pelo caminho da URL: `/pacote.Servico/Metodo` (com ou sem prefixo antes).
 */
export function findProtoMethodByUrlPath(registry: ProtoRegistry, urlPath: string): ProtoMethod | undefined {
  const parts = urlPath.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  const methodName = parts[parts.length - 1];
  const serviceName = parts[parts.length - 2];
  return registry.services.get(serviceName)?.methods.find((method) => method.name === methodName);
}

// ───────────────────────────── decodificar com o tipo ─────────────────────────────

const VARINT_TYPES = new Set(['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'bool']);
const FIXED64_TYPES = new Set(['fixed64', 'sfixed64', 'double']);
const FIXED32_TYPES = new Set(['fixed32', 'sfixed32', 'float']);

function getExpectedWireType(registry: ProtoRegistry, field: ProtoField): number {
  if (field.isGroup) return WIRE_TYPE.startGroup;
  if (field.mapKeyType) return WIRE_TYPE.lengthDelimited;
  if (VARINT_TYPES.has(field.type) || registry.enums.has(field.type)) return WIRE_TYPE.varint;
  if (FIXED64_TYPES.has(field.type)) return WIRE_TYPE.fixed64;
  if (FIXED32_TYPES.has(field.type)) return WIRE_TYPE.fixed32;
  return WIRE_TYPE.lengthDelimited;
}

function isPackableType(registry: ProtoRegistry, type: string): boolean {
  return VARINT_TYPES.has(type) || FIXED32_TYPES.has(type) || FIXED64_TYPES.has(type) || registry.enums.has(type);
}

function convertInt64ToJson(value: bigint): string {
  return value.toString();
}

function convertFloatToJson(value: number): number | string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
  return value;
}

/** Lê um valor escalar ou enum do tipo do campo. */
function readScalarValue(registry: ProtoRegistry, reader: ProtobufReader, type: string): unknown {
  switch (type) {
    case 'int32': return Number(BigInt.asIntN(32, reader.readVarint()));
    case 'uint32': return Number(BigInt.asUintN(32, reader.readVarint()));
    case 'sint32': return Number(BigInt.asIntN(32, decodeZigZag(reader.readVarint())));
    case 'int64': return convertInt64ToJson(BigInt.asIntN(64, reader.readVarint()));
    case 'uint64': return convertInt64ToJson(reader.readVarint());
    case 'sint64': return convertInt64ToJson(decodeZigZag(reader.readVarint()));
    case 'bool': return reader.readVarint() !== 0n;
    case 'fixed32': return reader.readFixed32();
    case 'sfixed32': return reader.readFixed32() | 0;
    case 'float': return convertFloatToJson(reader.readFloat());
    case 'fixed64': return convertInt64ToJson(reader.readFixed64());
    case 'sfixed64': return convertInt64ToJson(BigInt.asIntN(64, reader.readFixed64()));
    case 'double': return convertFloatToJson(reader.readDouble());
    default: {
      const enumType = registry.enums.get(type);
      if (!enumType) throw new ProtobufDecodeError(`unknown type ${type}`);
      const number = Number(BigInt.asIntN(32, reader.readVarint()));
      return enumType.values.find((value) => value.number === number)?.name ?? number;
    }
  }
}

/** Valor delimitado (string, bytes ou mensagem) do tipo do campo. */
function readDelimitedValue(registry: ProtoRegistry, bytes: Uint8Array, type: string, depth: number): unknown {
  if (type === 'string') return new TextDecoder().decode(bytes);
  if (type === 'bytes') return encodeBytesToBase64(bytes);
  return decodeMessageWithType(registry, type, bytes, depth + 1);
}

function decodeMapEntry(registry: ProtoRegistry, field: ProtoField, bytes: Uint8Array, depth: number): [string, unknown] {
  const reader = new ProtobufReader(bytes);
  let key: unknown = '';
  let value: unknown;
  while (!reader.isAtEnd) {
    const tag = reader.readTag();
    if (tag.fieldNumber === 1) {
      key = field.mapKeyType === 'string' ? new TextDecoder().decode(reader.readLengthDelimited())
        : readScalarValue(registry, reader, field.mapKeyType!);
    } else if (tag.fieldNumber === 2) {
      value = tag.wireType === WIRE_TYPE.lengthDelimited
        ? readDelimitedValue(registry, reader.readLengthDelimited(), field.type, depth)
        : readScalarValue(registry, reader, field.type);
    } else {
      reader.skipField(tag.wireType, tag.fieldNumber);
    }
  }
  if (value === undefined) value = registry.messages.has(field.type) ? {} : getDefaultScalarJson(registry, field.type);
  return [String(key), value];
}

function getDefaultScalarJson(registry: ProtoRegistry, type: string): unknown {
  if (type === 'string' || type === 'bytes') return '';
  if (type === 'bool') return false;
  if (/64$/.test(type)) return '0';
  const enumType = registry.enums.get(type);
  if (enumType) return enumType.values.find((value) => value.number === 0)?.name ?? 0;
  return 0;
}

/** Bytes de uma mensagem do tipo `typeName` → JSON. Lança `ProtobufDecodeError` se não bater. */
export function decodeMessageWithType(registry: ProtoRegistry, typeName: string, bytes: Uint8Array, depth = 0): Record<string, unknown> {
  const message = registry.messages.get(typeName);
  if (!message) throw new ProtobufDecodeError(`message type ${typeName} not found`);
  if (depth > 64) throw new ProtobufDecodeError('message nested too deep');
  const fieldsByNumber = new Map(message.fields.map((field) => [field.number, field]));
  const reader = new ProtobufReader(bytes);
  const result: Record<string, unknown> = {};
  while (!reader.isAtEnd) {
    const tagStart = reader.position;
    const { fieldNumber, wireType } = reader.readTag();
    const field = fieldsByNumber.get(fieldNumber);
    const expectedWireType = field ? getExpectedWireType(registry, field) : -1;
    const isPacked = !!field && wireType === WIRE_TYPE.lengthDelimited && expectedWireType !== WIRE_TYPE.lengthDelimited
      && field.label === 'repeated' && isPackableType(registry, field.type);
    if (!field || (wireType !== expectedWireType && !isPacked)) {
      // Campo que o .proto não conhece (ou de outro tipo): vai na forma crua, com o número.
      reader.skipField(wireType, fieldNumber);
      const unknownBytes = reader.bytes.subarray(tagStart, reader.position);
      const [rawKey, rawValue] = Object.entries(decodeRawProtobuf(unknownBytes))[0];
      const key = `#${rawKey}`;
      result[key] = key in result ? [...[result[key]].flat(), rawValue] : rawValue;
      continue;
    }
    if (field.mapKeyType) {
      const [key, value] = decodeMapEntry(registry, field, reader.readLengthDelimited(), depth);
      const map = (result[field.name] ??= {}) as Record<string, unknown>;
      map[key] = value;
      continue;
    }
    const values: unknown[] = [];
    if (isPacked) {
      const packedReader = new ProtobufReader(reader.readLengthDelimited());
      while (!packedReader.isAtEnd) values.push(readScalarValue(registry, packedReader, field.type));
    } else if (field.isGroup) {
      values.push(decodeMessageWithType(registry, field.type, reader.readGroup(fieldNumber), depth + 1));
    } else if (wireType === WIRE_TYPE.lengthDelimited) {
      values.push(readDelimitedValue(registry, reader.readLengthDelimited(), field.type, depth));
    } else {
      values.push(readScalarValue(registry, reader, field.type));
    }
    if (field.label === 'repeated') {
      ((result[field.name] ??= []) as unknown[]).push(...values);
    } else if (registry.messages.has(field.type) && result[field.name] && typeof result[field.name] === 'object') {
      // Mensagem repetida no fio num campo singular: o Protobuf junta as duas.
      Object.assign(result[field.name] as object, values[values.length - 1]);
    } else {
      result[field.name] = values[values.length - 1];
    }
  }
  return result;
}

// ───────────────────────────── codificar com o tipo ─────────────────────────────

/** lowerCamelCase do nome do campo (o JSON canônico do Protobuf). */
function getJsonFieldName(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

function parseIntegerJson(value: unknown, path: string): bigint {
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new ProtobufDecodeError(`${path}: expected an integer`);
}

function parseFloatJson(value: unknown, path: string): number {
  if (typeof value === 'number') return value;
  if (value === 'NaN') return NaN;
  if (value === 'Infinity') return Infinity;
  if (value === '-Infinity') return -Infinity;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return Number(value);
  throw new ProtobufDecodeError(`${path}: expected a number`);
}

function getEnumNumber(registry: ProtoRegistry, type: string, value: unknown, path: string): number {
  const enumType = registry.enums.get(type)!;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  const found = enumType.values.find((item) => item.name === value);
  if (!found) throw new ProtobufDecodeError(`${path}: "${String(value)}" is not a value of ${type}`);
  return found.number;
}

/** Escreve um valor escalar/enum sem tag (dentro de packed ou depois do tag). */
function writeScalarValue(registry: ProtoRegistry, writer: ProtobufWriter, type: string, value: unknown, path: string): void {
  switch (type) {
    case 'int32': case 'int64': case 'uint32': case 'uint64':
      writer.writeVarint(parseIntegerJson(value, path));
      break;
    case 'sint32': case 'sint64':
      writer.writeVarint(encodeZigZag(parseIntegerJson(value, path)));
      break;
    case 'bool':
      if (typeof value !== 'boolean') throw new ProtobufDecodeError(`${path}: expected true or false`);
      writer.writeVarint(value ? 1 : 0);
      break;
    case 'fixed32': case 'sfixed32':
      writer.writeFixed32(Number(parseIntegerJson(value, path)));
      break;
    case 'float':
      writer.writeFloat(parseFloatJson(value, path));
      break;
    case 'fixed64': case 'sfixed64':
      writer.writeFixed64(parseIntegerJson(value, path));
      break;
    case 'double':
      writer.writeDouble(parseFloatJson(value, path));
      break;
    default:
      writer.writeVarint(getEnumNumber(registry, type, value, path));
  }
}

function writeFieldValue(registry: ProtoRegistry, writer: ProtobufWriter, field: ProtoField, value: unknown, path: string): void {
  if (field.isGroup) {
    writer.writeTag(field.number, WIRE_TYPE.startGroup);
    writer.writeRaw(encodeMessageWithType(registry, field.type, value, path));
    writer.writeTag(field.number, WIRE_TYPE.endGroup);
    return;
  }
  writer.writeTag(field.number, getExpectedWireType(registry, field));
  if (field.type === 'string') {
    if (typeof value !== 'string') throw new ProtobufDecodeError(`${path}: expected a string`);
    writer.writeBytes(new TextEncoder().encode(value));
  } else if (field.type === 'bytes') {
    if (typeof value !== 'string') throw new ProtobufDecodeError(`${path}: expected base64`);
    writer.writeBytes(decodeBase64ToBytes(value));
  } else if (registry.messages.has(field.type)) {
    writer.writeBytes(encodeMessageWithType(registry, field.type, value, path));
  } else {
    writeScalarValue(registry, writer, field.type, value, path);
  }
}

function isFieldPackedOnEncode(registry: ProtoRegistry, message: ProtoMessageType, field: ProtoField): boolean {
  if (field.label !== 'repeated' || field.mapKeyType || !isPackableType(registry, field.type)) return false;
  return field.packed ?? message.syntax !== 'proto2';
}

/** JSON → bytes de uma mensagem do tipo `typeName`. Erro com o caminho do campo que não bateu. */
export function encodeMessageWithType(registry: ProtoRegistry, typeName: string, json: unknown, path = '$'): Uint8Array {
  const message = registry.messages.get(typeName);
  if (!message) throw new ProtobufDecodeError(`message type ${typeName} not found`);
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new ProtobufDecodeError(`${path}: expected an object`);
  const writer = new ProtobufWriter();
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    const fieldPath = `${path}.${key}`;
    if (value === null || value === undefined) continue;
    const field = message.fields.find((item) => item.name === key || getJsonFieldName(item.name) === key);
    if (!field) throw new ProtobufDecodeError(`${fieldPath}: field not in ${typeName}`);
    if (field.mapKeyType) {
      if (typeof value !== 'object' || Array.isArray(value)) throw new ProtobufDecodeError(`${fieldPath}: expected an object`);
      for (const [mapKey, mapValue] of Object.entries(value as Record<string, unknown>)) {
        const entry = new ProtobufWriter();
        const keyField: ProtoField = { name: 'key', number: 1, label: 'singular', type: field.mapKeyType };
        const keyValue = field.mapKeyType === 'bool' ? mapKey === 'true' : mapKey;
        writeFieldValue(registry, entry, keyField, keyValue, `${fieldPath}.${mapKey}`);
        writeFieldValue(registry, entry, { name: 'value', number: 2, label: 'singular', type: field.type }, mapValue, `${fieldPath}.${mapKey}`);
        writer.writeTag(field.number, WIRE_TYPE.lengthDelimited);
        writer.writeBytes(entry.getBytes());
      }
      continue;
    }
    if (field.label === 'repeated') {
      if (!Array.isArray(value)) throw new ProtobufDecodeError(`${fieldPath}: expected a list`);
      if (isFieldPackedOnEncode(registry, message, field)) {
        if (value.length === 0) continue;
        const packed = new ProtobufWriter();
        value.forEach((item, index) => writeScalarValue(registry, packed, field.type, item, `${fieldPath}[${index}]`));
        writer.writeTag(field.number, WIRE_TYPE.lengthDelimited);
        writer.writeBytes(packed.getBytes());
      } else {
        value.forEach((item, index) => writeFieldValue(registry, writer, field, item, `${fieldPath}[${index}]`));
      }
      continue;
    }
    writeFieldValue(registry, writer, field, value, fieldPath);
  }
  return writer.getBytes();
}
