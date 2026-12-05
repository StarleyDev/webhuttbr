/**
 * Body de uma troca gravada em gRPC-web/Protobuf → mensagens decodificadas (com o tipo do .proto
 * ou cruas), trailers e status gRPC. E o caminho de volta: JSON editado → body de mock com frames.
 */
import { encodeBytesToBase64 } from './base64';
import { type ProtoRegistry, decodeMessageWithType, encodeMessageWithType } from './proto-schema';
import { getContentTypeHeader, getProtobufBodyKind, type ProtobufBodyKind } from './protobuf-content-type';
import {
  GRPC_STATUS_NAMES, buildGrpcWebBody, decodeGrpcMessage, decodeRawProtobuf, encodeRawProtobufJson, getGrpcWebBodyBytes,
  parseGrpcWebFrames, parseGrpcWebTrailers,
} from './protobuf-wire';
import type { CapturedExchange, HeaderEntry } from './types';

export interface DecodedProtobufMessage {
  /** JSON da mensagem; ausente quando não deu para decodificar (`error`). */
  json?: unknown;
  /** `typed` = com o tipo do .proto; `raw` = sem .proto (ou o tipo não bateu e caiu no cru). */
  mode: 'typed' | 'raw';
  /** Motivo de não ter decodificado (frame comprimido, bytes inválidos…), em inglês técnico curto. */
  error?: string;
  /** O tipo escolhido não bateu com os bytes; `json` é a forma crua. */
  typeError?: string;
  byteLength: number;
  isCompressed?: boolean;
}

export interface DecodedProtobufBody {
  messages: DecodedProtobufMessage[];
  trailers: HeaderEntry[];
  /** Body cortado (limite da escuta) ou frame incompleto. */
  isTruncated: boolean;
}

export interface GrpcStatus {
  code: number;
  name: string;
  message: string;
}

function decodeOneMessage(bytes: Uint8Array, registry: ProtoRegistry | undefined, typeName: string | undefined): DecodedProtobufMessage {
  let typeError: string | undefined;
  if (registry && typeName) {
    try {
      return { json: decodeMessageWithType(registry, typeName, bytes), mode: 'typed', byteLength: bytes.length };
    } catch (error) {
      typeError = error instanceof Error ? error.message : String(error);
    }
  }
  try {
    return { json: decodeRawProtobuf(bytes), mode: 'raw', byteLength: bytes.length, typeError };
  } catch (error) {
    return { mode: 'raw', byteLength: bytes.length, error: error instanceof Error ? error.message : String(error), typeError };
  }
}

/** Decodifica o body (bytes já tirados do base64 da gravação) conforme o tipo de Content-Type. */
export function decodeProtobufBody(
  kind: ProtobufBodyKind,
  bytes: Uint8Array,
  options: { registry?: ProtoRegistry; typeName?: string; isTruncated?: boolean } = {},
): DecodedProtobufBody {
  if (kind === 'protobuf') {
    const decoded = options.isTruncated
      ? { mode: 'raw' as const, byteLength: bytes.length, error: 'body truncated' }
      : decodeOneMessage(bytes, options.registry, options.typeName);
    return { messages: [decoded], trailers: [], isTruncated: !!options.isTruncated };
  }
  let frameBytes: Uint8Array;
  try {
    frameBytes = getGrpcWebBodyBytes(kind, bytes);
  } catch {
    return { messages: [{ mode: 'raw', byteLength: bytes.length, error: 'invalid base64' }], trailers: [], isTruncated: !!options.isTruncated };
  }
  const body = parseGrpcWebFrames(frameBytes);
  const messages: DecodedProtobufMessage[] = [];
  const trailers: HeaderEntry[] = [];
  for (const frame of body.frames) {
    if (frame.type === 'trailers') {
      trailers.push(...parseGrpcWebTrailers(frame.payload));
    } else if (frame.isCompressed) {
      messages.push({ mode: 'raw', byteLength: frame.payload.length, isCompressed: true, error: 'compressed frame' });
    } else {
      messages.push(decodeOneMessage(frame.payload, options.registry, options.typeName));
    }
  }
  return { messages, trailers, isTruncated: body.isTruncated || !!options.isTruncated };
}

/**
 * Status gRPC: dos trailers do body (gRPC-web) ou, numa resposta só de trailers, dos headers.
 * Sem `grpc-status` em lugar nenhum: undefined.
 */
export function getGrpcStatus(trailers: HeaderEntry[], responseHeaders: HeaderEntry[]): GrpcStatus | undefined {
  const find = (name: string) => trailers.find((h) => h.name.toLowerCase() === name)?.value
    ?? responseHeaders.find((h) => h.name.toLowerCase() === name)?.value;
  const statusText = find('grpc-status');
  if (statusText === undefined || !/^\d+$/.test(statusText.trim())) return undefined;
  const code = Number(statusText.trim());
  return { code, name: GRPC_STATUS_NAMES[code] ?? `CODE_${code}`, message: decodeGrpcMessage(find('grpc-message') ?? '') };
}

/** A troca é gRPC-web/Protobuf? (Content-Type da resposta ou da requisição). */
export function getExchangeProtobufKinds(exchange: CapturedExchange): { request?: ProtobufBodyKind; response?: ProtobufBodyKind } {
  return {
    request: getProtobufBodyKind(getContentTypeHeader(exchange.request.headers)),
    response: getProtobufBodyKind(exchange.response?.mimeType || getContentTypeHeader(exchange.response?.headers ?? [])),
  };
}

export function isProtobufExchange(exchange: CapturedExchange): boolean {
  const kinds = getExchangeProtobufKinds(exchange);
  return !!(kinds.request || kinds.response);
}

/** Caminho da URL (sem origem e query): chave dos tipos escolhidos à mão. */
export function getProtobufUrlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split('?')[0];
  }
}

/**
 * JSON editado no "Criar mock" → body da resposta em base64.
 * - `messages`: lista de mensagens (com `typeName`, pelo .proto; sem, na forma crua `"1:varint"`).
 * - gRPC-web: um frame por mensagem + trailers (`grpc-status`, `grpc-message` com percent-encoding);
 *   grpc-web-text sai em base64 (o body da regra guarda base64 desse texto).
 * Lança erro com o caminho do campo quando o JSON não bate com o tipo.
 */
export function buildProtobufMockBodyBase64(
  kind: ProtobufBodyKind,
  messages: unknown[],
  options: { registry?: ProtoRegistry; typeName?: string; grpcStatus?: number; grpcMessage?: string },
): string {
  const encoded = messages.map((message, index) => options.registry && options.typeName
    ? encodeMessageWithType(options.registry, options.typeName, message, `$[${index}]`)
    : encodeRawProtobufJson(message));
  if (kind === 'protobuf') return encodeBytesToBase64(encoded[0] ?? new Uint8Array(0));
  const trailers: HeaderEntry[] = [{ name: 'grpc-status', value: String(options.grpcStatus ?? 0) }];
  if (options.grpcMessage) trailers.push({ name: 'grpc-message', value: encodeURIComponent(options.grpcMessage) });
  const body = buildGrpcWebBody(encoded, trailers);
  if (kind === 'grpc-web') return encodeBytesToBase64(body);
  return encodeBytesToBase64(new TextEncoder().encode(encodeBytesToBase64(body)));
}
