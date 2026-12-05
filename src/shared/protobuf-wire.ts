/**
 * Protobuf no nível do fio (sem .proto) e os frames do gRPC-web.
 *
 * - Leitura/escrita de varint, fixed32/64 e campos delimitados.
 * - Decodificação "crua": número do campo + wire type + valor, tentando mensagens aninhadas
 *   e mostrando texto UTF-8 legível como string. A forma crua também volta a virar bytes
 *   (`encodeRawProtobufJson`), para o mock funcionar mesmo sem .proto.
 * - Frames do gRPC-web: 1 byte de flag (0x80 = trailers, 0x01 = comprimido) + 4 bytes de tamanho
 *   (big-endian) + conteúdo; o modo texto é o mesmo em base64.
 */
import { decodeBase64ToBytes, encodeBytesToBase64 } from './base64';
import type { ProtobufBodyKind } from './protobuf-content-type';

export const WIRE_TYPE = { varint: 0, fixed64: 1, lengthDelimited: 2, startGroup: 3, endGroup: 4, fixed32: 5 } as const;
const MAX_FIELD_NUMBER = 536_870_911;

export class ProtobufDecodeError extends Error {}

// ───────────────────────────── leitura ─────────────────────────────

export class ProtobufReader {
  position = 0;
  private readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get isAtEnd(): boolean {
    return this.position >= this.bytes.length;
  }

  /** Varint de até 64 bits, sem sinal. */
  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.position >= this.bytes.length) throw new ProtobufDecodeError('varint truncated');
      const byte = this.bytes[this.position++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return BigInt.asUintN(64, result);
      shift += 7n;
    }
    throw new ProtobufDecodeError('varint too long');
  }

  readVarintNumber(): number {
    const value = this.readVarint();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtobufDecodeError('length too large');
    return Number(value);
  }

  readFixed32(): number {
    this.ensureAvailable(4);
    const value = this.view.getUint32(this.position, true);
    this.position += 4;
    return value;
  }

  readFloat(): number {
    this.ensureAvailable(4);
    const value = this.view.getFloat32(this.position, true);
    this.position += 4;
    return value;
  }

  readFixed64(): bigint {
    this.ensureAvailable(8);
    const value = this.view.getBigUint64(this.position, true);
    this.position += 8;
    return value;
  }

  readDouble(): number {
    this.ensureAvailable(8);
    const value = this.view.getFloat64(this.position, true);
    this.position += 8;
    return value;
  }

  readLengthDelimited(): Uint8Array {
    const length = this.readVarintNumber();
    this.ensureAvailable(length);
    const value = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return value;
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readVarintNumber();
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) throw new ProtobufDecodeError(`invalid field number ${fieldNumber}`);
    if (wireType > 5) throw new ProtobufDecodeError(`invalid wire type ${wireType}`);
    return { fieldNumber, wireType };
  }

  /** Bytes de um grupo (proto2) até o fim correspondente, sem o tag de fim. */
  readGroup(fieldNumber: number): Uint8Array {
    const start = this.position;
    while (true) {
      if (this.isAtEnd) throw new ProtobufDecodeError('group not closed');
      const tagStart = this.position;
      const tag = this.readTag();
      if (tag.wireType === WIRE_TYPE.endGroup) {
        if (tag.fieldNumber !== fieldNumber) throw new ProtobufDecodeError('mismatched end group');
        return this.bytes.subarray(start, tagStart);
      }
      this.skipField(tag.wireType, tag.fieldNumber);
    }
  }

  skipField(wireType: number, fieldNumber: number): void {
    switch (wireType) {
      case WIRE_TYPE.varint: this.readVarint(); break;
      case WIRE_TYPE.fixed64: this.ensureAvailable(8); this.position += 8; break;
      case WIRE_TYPE.lengthDelimited: this.readLengthDelimited(); break;
      case WIRE_TYPE.startGroup: this.readGroup(fieldNumber); break;
      case WIRE_TYPE.fixed32: this.ensureAvailable(4); this.position += 4; break;
      default: throw new ProtobufDecodeError(`unexpected wire type ${wireType}`);
    }
  }

  private ensureAvailable(length: number): void {
    if (this.position + length > this.bytes.length) throw new ProtobufDecodeError('message truncated');
  }
}

// ───────────────────────────── escrita ─────────────────────────────

export class ProtobufWriter {
  private chunks: number[] = [];

  writeVarint(value: bigint | number): void {
    let remaining = BigInt.asUintN(64, BigInt(value));
    while (remaining >= 0x80n) {
      this.chunks.push(Number(remaining & 0x7fn) | 0x80);
      remaining >>= 7n;
    }
    this.chunks.push(Number(remaining));
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarint(fieldNumber * 8 + wireType);
  }

  writeFixed32(value: number): void {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, value >>> 0, true);
    this.pushView(view);
  }

  writeFloat(value: number): void {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    this.pushView(view);
  }

  writeFixed64(value: bigint): void {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt.asUintN(64, value), true);
    this.pushView(view);
  }

  writeDouble(value: number): void {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    this.pushView(view);
  }

  writeBytes(bytes: Uint8Array): void {
    this.writeVarint(bytes.length);
    for (const byte of bytes) this.chunks.push(byte);
  }

  writeRaw(bytes: Uint8Array): void {
    for (const byte of bytes) this.chunks.push(byte);
  }

  getBytes(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }

  private pushView(view: DataView): void {
    for (let i = 0; i < view.byteLength; i++) this.chunks.push(view.getUint8(i));
  }
}

export function encodeZigZag(value: bigint): bigint {
  return BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
}

export function decodeZigZag(value: bigint): bigint {
  return (value >> 1n) ^ -(value & 1n);
}

// ───────────────────────────── forma crua (sem .proto) ─────────────────────────────

/** Nome do wire type na chave da forma crua (`"1:varint"`). `string`/`message`/`bytes` são todos o tipo 2. */
type RawWireLabel = 'varint' | 'fixed64' | 'string' | 'message' | 'bytes' | 'group' | 'fixed32';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Texto legível: UTF-8 válido sem caracteres de controle (fora tab e quebras de linha). */
export function getReadableUtf8(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f�]/.test(text) ? undefined : text;
}

function convertBigIntToJson(value: bigint): number | string {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

/**
 * Bytes de uma mensagem sem .proto → objeto com chaves `"<campo>:<wire type>"`. Campo repetido
 * vira lista. Lança `ProtobufDecodeError` se os bytes não forem uma mensagem válida.
 */
export function decodeRawProtobuf(bytes: Uint8Array, depth = 0): Record<string, unknown> {
  const reader = new ProtobufReader(bytes);
  const result: Record<string, unknown> = {};
  // Campos que já apareceram mais de uma vez (o valor virou lista).
  const repeatedKeys = new Set<string>();
  const addValue = (key: string, value: unknown) => {
    if (!(key in result)) {
      result[key] = value;
    } else if (repeatedKeys.has(key)) {
      (result[key] as unknown[]).push(value);
    } else {
      result[key] = [result[key], value];
      repeatedKeys.add(key);
    }
  };
  while (!reader.isAtEnd) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (wireType) {
      case WIRE_TYPE.varint:
        addValue(`${fieldNumber}:varint`, convertBigIntToJson(reader.readVarint()));
        break;
      case WIRE_TYPE.fixed64:
        addValue(`${fieldNumber}:fixed64`, reader.readFixed64().toString());
        break;
      case WIRE_TYPE.fixed32:
        addValue(`${fieldNumber}:fixed32`, reader.readFixed32());
        break;
      case WIRE_TYPE.lengthDelimited: {
        const { label, value } = decodeRawLengthDelimited(reader.readLengthDelimited(), depth);
        addValue(`${fieldNumber}:${label}`, value);
        break;
      }
      case WIRE_TYPE.startGroup:
        addValue(`${fieldNumber}:group`, decodeRawProtobuf(reader.readGroup(fieldNumber), depth + 1));
        break;
      default:
        throw new ProtobufDecodeError(`unexpected wire type ${wireType}`);
    }
  }
  return result;
}

/** Tipo 2 sem .proto: texto legível → string; senão mensagem aninhada; senão bytes (base64). */
function decodeRawLengthDelimited(bytes: Uint8Array, depth: number): { label: RawWireLabel; value: unknown } {
  const text = getReadableUtf8(bytes);
  if (text !== undefined) return { label: 'string', value: text };
  if (depth < 32) {
    try {
      return { label: 'message', value: decodeRawProtobuf(bytes, depth + 1) };
    } catch {
      // Não é mensagem: fica como bytes.
    }
  }
  return { label: 'bytes', value: encodeBytesToBase64(bytes) };
}

/** Forma crua (chaves `"<campo>:<wire type>"`) → bytes. Erro com mensagem curta se algo não bater. */
export function encodeRawProtobufJson(value: unknown): Uint8Array {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtobufDecodeError('expected an object');
  const writer = new ProtobufWriter();
  for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    const match = /^(\d+):(varint|fixed64|string|message|bytes|group|fixed32)$/.exec(key);
    if (!match) throw new ProtobufDecodeError(`invalid key "${key}" (expected "<number>:<wire type>")`);
    const fieldNumber = Number(match[1]);
    const label = match[2] as RawWireLabel;
    const values = Array.isArray(fieldValue) ? fieldValue : [fieldValue];
    for (const item of values) writeRawField(writer, fieldNumber, label, item, key);
  }
  return writer.getBytes();
}

function parseRawInteger(value: unknown, key: string): bigint {
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  if (typeof value === 'boolean') return value ? 1n : 0n;
  throw new ProtobufDecodeError(`"${key}": expected an integer`);
}

function writeRawField(writer: ProtobufWriter, fieldNumber: number, label: RawWireLabel, value: unknown, key: string): void {
  switch (label) {
    case 'varint':
      writer.writeTag(fieldNumber, WIRE_TYPE.varint);
      writer.writeVarint(parseRawInteger(value, key));
      break;
    case 'fixed64':
      writer.writeTag(fieldNumber, WIRE_TYPE.fixed64);
      writer.writeFixed64(parseRawInteger(value, key));
      break;
    case 'fixed32':
      writer.writeTag(fieldNumber, WIRE_TYPE.fixed32);
      writer.writeFixed32(Number(parseRawInteger(value, key)));
      break;
    case 'string':
      writer.writeTag(fieldNumber, WIRE_TYPE.lengthDelimited);
      writer.writeBytes(new TextEncoder().encode(String(value)));
      break;
    case 'bytes':
      writer.writeTag(fieldNumber, WIRE_TYPE.lengthDelimited);
      writer.writeBytes(decodeBase64ToBytes(String(value)));
      break;
    case 'message':
      writer.writeTag(fieldNumber, WIRE_TYPE.lengthDelimited);
      writer.writeBytes(encodeRawProtobufJson(value));
      break;
    case 'group':
      writer.writeTag(fieldNumber, WIRE_TYPE.startGroup);
      writer.writeRaw(encodeRawProtobufJson(value));
      writer.writeTag(fieldNumber, WIRE_TYPE.endGroup);
      break;
  }
}

// ───────────────────────────── gRPC-web ─────────────────────────────

export interface GrpcWebFrame {
  /** `data` = uma mensagem; `trailers` = headers finais (grpc-status, grpc-message). */
  type: 'data' | 'trailers';
  isCompressed: boolean;
  payload: Uint8Array;
}

export interface GrpcWebBody {
  frames: GrpcWebFrame[];
  /** Faltaram bytes no último frame (body cortado pelo limite da escuta). */
  isTruncated: boolean;
}

const TRAILER_FLAG = 0x80;
const COMPRESSED_FLAG = 0x01;

/** Separa os frames do gRPC-web. Bytes que sobram sem formar um frame inteiro marcam `isTruncated`. */
export function parseGrpcWebFrames(bytes: Uint8Array): GrpcWebBody {
  const frames: GrpcWebFrame[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = 0;
  while (position < bytes.length) {
    if (position + 5 > bytes.length) return { frames, isTruncated: true };
    const flag = bytes[position];
    const length = view.getUint32(position + 1, false);
    if (position + 5 + length > bytes.length) return { frames, isTruncated: true };
    frames.push({
      type: flag & TRAILER_FLAG ? 'trailers' : 'data',
      isCompressed: (flag & COMPRESSED_FLAG) !== 0,
      payload: bytes.subarray(position + 5, position + 5 + length),
    });
    position += 5 + length;
  }
  return { frames, isTruncated: false };
}

/** Trailers do gRPC-web ("nome: valor" por linha, separados por CRLF) → lista de headers. */
export function parseGrpcWebTrailers(payload: Uint8Array): { name: string; value: string }[] {
  return new TextDecoder().decode(payload).split(/\r?\n/).filter((line) => line.includes(':')).map((line) => {
    const separator = line.indexOf(':');
    return { name: line.slice(0, separator).trim().toLowerCase(), value: line.slice(separator + 1).trim() };
  });
}

/** Monta um frame: flag + tamanho (big-endian) + conteúdo. */
export function buildGrpcWebFrame(type: GrpcWebFrame['type'], payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.length);
  frame[0] = type === 'trailers' ? TRAILER_FLAG : 0;
  new DataView(frame.buffer).setUint32(1, payload.length, false);
  frame.set(payload, 5);
  return frame;
}

/** Body inteiro do gRPC-web: uma mensagem por frame e o frame de trailers no fim. */
export function buildGrpcWebBody(messages: Uint8Array[], trailers: { name: string; value: string }[]): Uint8Array {
  const trailerText = trailers.map((trailer) => `${trailer.name}: ${trailer.value}\r\n`).join('');
  const frames = [...messages.map((message) => buildGrpcWebFrame('data', message)),
    buildGrpcWebFrame('trailers', new TextEncoder().encode(trailerText))];
  const body = new Uint8Array(frames.reduce((total, frame) => total + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    body.set(frame, offset);
    offset += frame.length;
  }
  return body;
}

/**
 * Body do grpc-web-text (base64) → bytes. O servidor pode mandar vários blocos em base64, cada um
 * com o próprio padding (um por mensagem): cada bloco é decodificado à parte.
 */
export function decodeGrpcWebTextBody(text: string): Uint8Array {
  const compact = text.replace(/\s+/g, '');
  const blocks = compact.split(/(?<==)(?=[^=])/);
  const parts = blocks.map((block) => decodeBase64ToBytes(block));
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Bytes das mensagens do body, conforme o tipo: grpc-web-text vira binário antes de separar os frames. */
export function getGrpcWebBodyBytes(kind: ProtobufBodyKind, bytes: Uint8Array): Uint8Array {
  return kind === 'grpc-web-text' ? decodeGrpcWebTextBody(new TextDecoder().decode(bytes)) : bytes;
}

export const GRPC_STATUS_NAMES = [
  'OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS',
  'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED',
  'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED',
] as const;

/** `grpc-message` vem com percent-encoding; texto inválido fica como veio. */
export function decodeGrpcMessage(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
