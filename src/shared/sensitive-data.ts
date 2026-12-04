/**
 * Máscara LGPD: esconde CPF, tokens e headers de credencial no que sai da extensão (HAR, cURL,
 * exportação de regras) e no que o Log mostra. Não muda o que os motores entregam à página.
 */
import type { HeaderEntry } from './types';

/** Headers que carregam credencial: o valor some inteiro. */
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-access-token', 'x-csrf-token',
]);

export const REDACTED_VALUE = '••••••';

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.trim().toLowerCase());
}

/**
 * CPF formatado (123.456.789-09) ou 11 dígitos soltos, tokens Bearer e JWTs. Os 11 dígitos podem
 * pegar telefone ou id numérico: é o preço de não deixar CPF passar.
 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(/\b(\d{3})\.?\d{3}\.?\d{3}-?(\d{2})\b/g, '$1.***.***-$2')
    .replace(/(Bearer\s+)[A-Za-z0-9\-_.~+/]+=*/gi, `$1${REDACTED_VALUE}`)
    .replace(/\beyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*/g, REDACTED_VALUE);
}

/** Headers com os de credencial trocados por •••••• e o resto mascarado como texto. */
export function maskSensitiveHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.map((header) => ({
    name: header.name,
    value: isSensitiveHeaderName(header.name) ? REDACTED_VALUE : maskSensitiveText(header.value),
  }));
}
