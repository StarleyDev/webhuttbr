/**
 * Reconhece bodies de gRPC-web e Protobuf pelo Content-Type. Fica num arquivo à parte (sem o
 * decodificador) porque o motor página importa só isto para decidir se guarda os bytes na escuta.
 */

/**
 * - `grpc-web`: frames binários (flag + tamanho + mensagem), com trailers no fim.
 * - `grpc-web-text`: os mesmos frames em base64 (um ou mais blocos com padding).
 * - `protobuf`: uma mensagem só, sem frame.
 */
export type ProtobufBodyKind = 'grpc-web' | 'grpc-web-text' | 'protobuf';

export function getProtobufBodyKind(contentType: string | null | undefined): ProtobufBodyKind | undefined {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (type === 'application/grpc-web-text' || type === 'application/grpc-web-text+proto') return 'grpc-web-text';
  if (type === 'application/grpc-web' || type === 'application/grpc-web+proto') return 'grpc-web';
  if (type === 'application/x-protobuf' || type === 'application/protobuf' || type === 'application/vnd.google.protobuf'
    || type === 'application/proto' || type === 'application/x-google-protobuf') return 'protobuf';
  return undefined;
}

/** O body é gRPC-web/Protobuf? (a escuta guarda os bytes em base64 só nesse caso). */
export function isProtobufContentType(contentType: string | null | undefined): boolean {
  return getProtobufBodyKind(contentType) !== undefined;
}

/** Content-Type de uma lista de headers (nome sem diferenciar maiúsculas). */
export function getContentTypeHeader(headers: { name: string; value: string }[]): string {
  return headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? '';
}
