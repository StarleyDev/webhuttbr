/**
 * Máscara LGPD: esconde CPF, tokens e headers de credencial no que sai da extensão (HAR, cURL,
 * exportação de regras) e no que o Log mostra. Não muda o que os motores entregam à página.
 */
import type { CapturedExchange, CapturedExchangeBodies, CurlRequest, HeaderEntry, Rule } from './types';

/** Headers que carregam credencial: o valor some inteiro. */
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-access-token', 'x-csrf-token',
]);

export const REDACTED_VALUE = '••••••';

/**
 * Campos com credencial em JSON (`"password": "x"`), formulário e query (`token=x`): o valor some.
 * O nome precisa vir depois de início, aspas, `?`, `&`, `{`, `,`, `;` ou espaço, para `csrf_token`
 * ou `tokenizer` não casarem por acaso.
 */
const SENSITIVE_FIELD_PATTERN = new RegExp(
  `((?:^|[?&;,{\\s"'])(?:access_token|refresh_token|id_token|token|password|passwd|senha|secret|client_secret|api_key|apikey)`
  + `["']?\\s*[:=]\\s*["']?)([^"'&\\s,;}#]+)`,
  'gi',
);

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.trim().toLowerCase());
}

/**
 * CPF formatado (123.456.789-09) ou 11 dígitos soltos, tokens Bearer, JWTs e campos de credencial
 * (password, token, api_key…). Os 11 dígitos podem pegar telefone ou id numérico: é o preço de não
 * deixar CPF passar.
 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(SENSITIVE_FIELD_PATTERN, `$1${REDACTED_VALUE}`)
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

/** URL com CPF no caminho ou na query e parâmetros de credencial (`?token=`) mascarados. */
export function maskSensitiveUrl(url: string): string {
  return maskSensitiveText(url);
}

/** Texto opcional mascarado (undefined continua undefined). */
function maskOptionalText(text: string | undefined): string | undefined {
  return text === undefined ? undefined : maskSensitiveText(text);
}

/** Requisição de cURL com URL, headers e body mascarados (para copiar ou exportar). */
export function maskCurlRequest(request: CurlRequest): CurlRequest {
  return {
    ...request,
    url: maskSensitiveUrl(request.url),
    headers: maskSensitiveHeaders(request.headers),
    ...(request.body !== undefined ? { body: maskSensitiveText(request.body) } : {}),
  };
}

/** Requisição gravada pela Escuta com URL e headers (da ida e da volta) mascarados. */
export function maskCapturedExchange(exchange: CapturedExchange): CapturedExchange {
  return {
    ...exchange,
    request: { ...exchange.request, url: maskSensitiveUrl(exchange.request.url), headers: maskSensitiveHeaders(exchange.request.headers) },
    ...(exchange.response ? { response: { ...exchange.response, headers: maskSensitiveHeaders(exchange.response.headers) } } : {}),
  };
}

/** Bodies gravados (ida e volta) mascarados. */
export function maskCapturedExchangeBodies(bodies: CapturedExchangeBodies): CapturedExchangeBodies {
  return { ...bodies, requestBody: maskOptionalText(bodies.requestBody), responseBody: maskOptionalText(bodies.responseBody) };
}

/** Regra para exportar: só o cURL guardado muda; casamento e resposta ficam como estão. */
export function maskRuleCurl(rule: Rule): Rule {
  return rule.curl ? { ...rule, curl: maskCurlRequest(rule.curl) } : rule;
}
