/**
 * Cookies da regra: os enviados (set/remove no header Cookie da requisição) e os gravados pela
 * resposta (Set-Cookie). Funções puras, usadas pelos dois motores.
 *
 * - CDP: muda o header Cookie no Fetch.continueRequest e acrescenta Set-Cookie no Fetch.fulfillRequest.
 * - Página: Cookie e Set-Cookie são proibidos no fetch/XHR, então o motor usa `document.cookie`,
 *   que só alcança cookies não-HttpOnly do próprio host da página.
 */
import type { HeaderEntry, NameValueOperation, ResponseCookie, Rule } from './types';

/** Nome de cookie válido (token do RFC 6265: sem espaço, `=`, `;`, `,` nem aspas). */
const COOKIE_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Valor de cookie: sem `;`, `,`, espaço, aspas nem barra invertida (o navegador cortaria). */
const COOKIE_VALUE_FORBIDDEN = /[;,\s"\\]/;

export function isCookieNameValid(name: string): boolean {
  return COOKIE_NAME_PATTERN.test(name);
}

export function isCookieValueValid(value: string): boolean {
  return !COOKIE_VALUE_FORBIDDEN.test(value);
}

/** `a=1; b=2` → [{a,1},{b,2}]. Pedaço sem `=` vira cookie sem nome (o navegador aceita). */
export function parseCookieHeader(header: string): HeaderEntry[] {
  return header.split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf('=');
      return index < 0 ? { name: '', value: part } : { name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() };
    });
}

export function serializeCookieHeader(cookies: HeaderEntry[]): string {
  return cookies.map((c) => (c.name ? `${c.name}=${c.value}` : c.value)).join('; ');
}

/** Alguma operação de cookie preenchida? */
export function hasCookieOperations(operations: NameValueOperation[] | undefined): boolean {
  return !!operations?.some((op) => op.name.trim());
}

/** Aplica set/remove no valor do header Cookie (nome com caixa, como o navegador compara). */
export function applyCookieOperations(cookieHeader: string, operations: NameValueOperation[]): string {
  let cookies = parseCookieHeader(cookieHeader);
  for (const operation of operations) {
    const name = operation.name.trim();
    if (!name) continue;
    cookies = cookies.filter((c) => c.name !== name);
    if (operation.op === 'set') cookies.push({ name, value: operation.value });
  }
  return serializeCookieHeader(cookies);
}

/**
 * Headers da requisição com o Cookie alterado. Sem cookie nenhum no fim, o header sai da lista
 * (header vazio seria enviado como `Cookie: `).
 */
export function applyCookieOperationsToHeaders(headers: HeaderEntry[], operations: NameValueOperation[]): HeaderEntry[] {
  if (!hasCookieOperations(operations)) return headers;
  const current = headers.filter((h) => h.name.toLowerCase() === 'cookie').map((h) => h.value).join('; ');
  const next = applyCookieOperations(current, operations);
  const rest = headers.filter((h) => h.name.toLowerCase() !== 'cookie');
  return next ? [...rest, { name: 'Cookie', value: next }] : rest;
}

/**
 * Valor do Set-Cookie (também serve para `document.cookie`, que aceita os mesmos atributos).
 * SameSite=None exige Secure, senão o navegador recusa o cookie.
 */
export function buildSetCookieValue(cookie: ResponseCookie): string {
  const parts = [`${cookie.name.trim()}=${cookie.value}`, `Path=${cookie.path?.trim() || '/'}`];
  if (cookie.maxAge !== undefined) parts.push(`Max-Age=${cookie.maxAge}`);
  if (cookie.sameSite) parts.push(`SameSite=${cookie.sameSite}`);
  if (cookie.sameSite === 'None') parts.push('Secure');
  return parts.join('; ');
}

/** Headers Set-Cookie da regra (um por cookie, como o HTTP exige). */
export function buildSetCookieHeaders(rule: Pick<Rule, 'response'>): HeaderEntry[] {
  return (rule.response.setCookies ?? [])
    .filter((c) => c.name.trim())
    .map((c) => ({ name: 'Set-Cookie', value: buildSetCookieValue(c) }));
}

/**
 * Atribuições de `document.cookie` para o motor página aplicar os cookies enviados: set grava,
 * remove expira (Max-Age=0). Path `/`: é o caminho em que o cookie vale para a requisição toda.
 */
export function buildDocumentCookieAssignments(operations: NameValueOperation[]): string[] {
  return operations
    .filter((op) => op.name.trim())
    .map((op) => (op.op === 'set'
      ? `${op.name.trim()}=${op.value}; Path=/`
      : `${op.name.trim()}=; Path=/; Max-Age=0`));
}

/**
 * `document.cookie` só grava cookies do host da página; para outro host o cookie iria para o lugar
 * errado. Por isso o motor página só mexe em cookies quando a requisição é do mesmo host.
 */
export function isSameCookieHost(requestUrl: string, pageUrl: string): boolean {
  try {
    return new URL(requestUrl).hostname === new URL(pageUrl).hostname;
  } catch {
    return false;
  }
}
