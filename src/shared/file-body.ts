/**
 * Resposta com arquivo local: o arquivo escolhido no disco fica na regra em base64 e é servido
 * como body (texto ou binário), com o Content-Type do arquivo.
 */
import { decodeBase64ToBytes } from './base64';
import { isTextMimeType } from './capture-to-rule';
import type { BodyAction } from './types';

export type FileBodyAction = Extract<BodyAction, { type: 'file' }>;

/**
 * Tamanho máximo do arquivo. As regras ficam juntas numa chave do chrome.storage.local (cota de
 * ~10 MB, sem `unlimitedStorage`) e o rascunho do editor no storage.session; em base64 o arquivo
 * cresce 1/3. 2 MB cabe com folga e cobre bundles .js e .json de desenvolvimento.
 */
export const FILE_BODY_MAX_BYTES = 2 * 1024 * 1024;

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function isBase64Text(text: string): boolean {
  return text.length % 4 === 0 && BASE64_PATTERN.test(text);
}

/** Bytes que o base64 representa, sem decodificar. */
export function getBase64ByteLength(base64: string): number {
  if (!base64) return 0;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

export function getFileBodyBytes(action: FileBodyAction): Uint8Array {
  return decodeBase64ToBytes(action.dataBase64);
}

/** Content-Type servido (arquivo sem tipo conhecido = binário genérico). */
export function getFileBodyContentType(action: FileBodyAction): string {
  return action.mimeType.trim() || 'application/octet-stream';
}

export function isFileBodyText(action: FileBodyAction): boolean {
  return action.mimeType.trim() !== '' && isTextMimeType(action.mimeType);
}

/**
 * O que o Log e a prévia mostram do arquivo: o texto, se for texto; senão só nome e tamanho
 * (binário decodificado como texto seria lixo).
 */
export function describeFileBody(action: FileBodyAction): string {
  if (isFileBodyText(action)) return new TextDecoder().decode(getFileBodyBytes(action));
  return `[${action.name || 'file'} · ${getBase64ByteLength(action.dataBase64)} bytes · ${getFileBodyContentType(action)}]`;
}

/** "1,4 MB", "820 KB", "12 B" (com o separador decimal do idioma). */
export function formatByteSize(bytes: number, locale: string): string {
  const format = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 1 });
  if (bytes >= 1024 * 1024) return `${format(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${format(bytes / 1024)} KB`;
  return `${bytes} B`;
}
