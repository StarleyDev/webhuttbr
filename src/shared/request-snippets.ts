/**
 * "Copiar como": a mesma requisição em cURL (bash e cmd), fetch, axios, HTTPie e PowerShell.
 * Funções puras (sem DOM): quem copia decide antes se passa a requisição pela Máscara LGPD.
 */
import { buildCurlCommand, buildWindowsCmdCurlCommand, quoteForPosixShell } from './curl-parser';
import type { CurlRequest, HeaderEntry } from './types';

export type RequestSnippetFormat = 'curl' | 'curl-cmd' | 'fetch' | 'axios' | 'httpie' | 'powershell';

/** Formatos na ordem do menu. Os nomes são de ferramentas: não se traduzem. */
export const REQUEST_SNIPPET_FORMATS: Array<{ id: RequestSnippetFormat; label: string }> = [
  { id: 'curl', label: 'cURL (bash)' },
  { id: 'curl-cmd', label: 'cURL (cmd)' },
  { id: 'fetch', label: 'fetch' },
  { id: 'axios', label: 'axios' },
  { id: 'httpie', label: 'HTTPie' },
  { id: 'powershell', label: 'PowerShell' },
];

export function isRequestSnippetFormat(value: unknown): value is RequestSnippetFormat {
  return REQUEST_SNIPPET_FORMATS.some((format) => format.id === value);
}

export function buildRequestSnippet(request: CurlRequest, format: RequestSnippetFormat): string {
  switch (format) {
    case 'curl': return buildCurlCommand(request);
    case 'curl-cmd': return buildWindowsCmdCurlCommand(request);
    case 'fetch': return buildFetchSnippet(request);
    case 'axios': return buildAxiosSnippet(request);
    case 'httpie': return buildHttpieCommand(request);
    case 'powershell': return buildPowerShellCommand(request);
  }
}

// ───────────────────────────── auxiliares ─────────────────────────────

/** Pseudo-headers do HTTP/2 (`:authority`) e os que o cliente calcula sozinho. */
const HEADERS_SET_BY_CLIENT = new Set(['content-length', 'host', 'connection', 'transfer-encoding', 'keep-alive', 'te', 'upgrade', 'trailer']);

function getClientHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.filter((header) => !header.name.startsWith(':') && !HEADERS_SET_BY_CLIENT.has(header.name.toLowerCase()));
}

function getHeaderValue(headers: HeaderEntry[], name: string): string | undefined {
  return headers.find((header) => header.name.toLowerCase() === name)?.value;
}

/** Body JSON (pelo Content-Type ou pelo formato): vira objeto no código, não uma string escapada. */
function parseJsonBody(request: CurlRequest): unknown {
  const body = request.body;
  if (body === undefined || !body.trim()) return undefined;
  const contentType = getHeaderValue(request.headers, 'content-type') ?? '';
  if (!/json/i.test(contentType) && !/^\s*[{[]/.test(body)) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Literal de string JavaScript (aspas duplas, escapes do JSON). */
function toJsString(value: string): string {
  return JSON.stringify(value);
}

/** Objeto JSON indentado para entrar no meio do código (as linhas seguintes ganham o recuo). */
function toIndentedJson(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);
}

function buildJsObjectLines(headers: HeaderEntry[], indent: string): string {
  return headers.map((header) => `${indent}  ${toJsString(header.name)}: ${toJsString(header.value)},`).join('\n');
}

// ───────────────────────────── fetch ─────────────────────────────

/**
 * Headers que o navegador não deixa o fetch mandar (a chamada seguiria sem eles, calada). Cookie
 * vira `credentials: "include"` (vão os cookies do próprio site) e Referer vira `referrer`.
 */
const FETCH_FORBIDDEN_HEADERS = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'cookie', 'cookie2',
  'date', 'dnt', 'expect', 'origin', 'referer', 'set-cookie', 'via',
]);

function isFetchForbiddenHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return FETCH_FORBIDDEN_HEADERS.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-');
}

export function buildFetchSnippet(request: CurlRequest): string {
  const clientHeaders = getClientHeaders(request.headers);
  const headers = clientHeaders.filter((header) => !isFetchForbiddenHeader(header.name));
  const referrer = getHeaderValue(clientHeaders, 'referer');
  const hasCookie = getHeaderValue(clientHeaders, 'cookie') !== undefined;
  const json = parseJsonBody(request);
  const options: string[] = [];
  if (request.method !== 'GET' || request.body !== undefined) options.push(`  method: ${toJsString(request.method)},`);
  if (headers.length) options.push('  headers: {', buildJsObjectLines(headers, '  '), '  },');
  if (request.body !== undefined) {
    options.push(json !== undefined ? `  body: JSON.stringify(${toIndentedJson(json, '  ')}),` : `  body: ${toJsString(request.body)},`);
  }
  if (referrer !== undefined) options.push(`  referrer: ${toJsString(referrer)},`);
  if (hasCookie) options.push('  credentials: "include",');
  if (!options.length) return `const response = await fetch(${toJsString(request.url)});`;
  return [`const response = await fetch(${toJsString(request.url)}, {`, ...options, '});'].join('\n');
}

// ───────────────────────────── axios ─────────────────────────────

export function buildAxiosSnippet(request: CurlRequest): string {
  const headers = getClientHeaders(request.headers);
  const json = parseJsonBody(request);
  const lines = [
    'const response = await axios({',
    `  method: ${toJsString(request.method.toLowerCase())},`,
    `  url: ${toJsString(request.url)},`,
  ];
  if (headers.length) lines.push('  headers: {', buildJsObjectLines(headers, '  '), '  },');
  if (request.body !== undefined) {
    lines.push(json !== undefined ? `  data: ${toIndentedJson(json, '  ')},` : `  data: ${toJsString(request.body)},`);
  }
  lines.push('});');
  return lines.join('\n');
}

// ───────────────────────────── HTTPie ─────────────────────────────

/** `http --raw 'body' MÉTODO 'url' 'Nome:valor'`; header vazio é `Nome;` na sintaxe do HTTPie. */
export function buildHttpieCommand(request: CurlRequest): string {
  const lines = [
    `http${request.body !== undefined ? ` --raw ${quoteForPosixShell(request.body)}` : ''} ${request.method} ${quoteForPosixShell(request.url)}`,
    ...getClientHeaders(request.headers).map((header) =>
      quoteForPosixShell(header.value === '' ? `${header.name};` : `${header.name}:${header.value}`)),
  ];
  return lines.join(' \\\n  ');
}

// ───────────────────────────── PowerShell ─────────────────────────────

/**
 * Aspas simples do PowerShell: nada é expandido; ' vira ''. As aspas tipográficas (‘ ’ ‚ ‛)
 * também fecham a string no PowerShell, então são dobradas do mesmo jeito.
 */
export function quoteForPowerShell(value: string): string {
  return "'" + value.replace(/['‘’‚‛]/g, '$&$&') + "'";
}

/**
 * `Invoke-WebRequest` (Windows PowerShell 5.1 e PowerShell 7). Content-Type e User-Agent vão nos
 * parâmetros próprios: o 5.1 recusa os dois dentro de -Headers.
 */
export function buildPowerShellCommand(request: CurlRequest): string {
  const clientHeaders = getClientHeaders(request.headers);
  const contentType = getHeaderValue(clientHeaders, 'content-type');
  const userAgent = getHeaderValue(clientHeaders, 'user-agent');
  const headers = clientHeaders.filter((header) => !['content-type', 'user-agent'].includes(header.name.toLowerCase()));
  const lines: string[] = [];
  if (headers.length) {
    lines.push('$headers = @{', ...headers.map((header) => `  ${quoteForPowerShell(header.name)} = ${quoteForPowerShell(header.value)}`), '}');
  }
  const parameters = [`-Uri ${quoteForPowerShell(request.url)}`, `-Method ${quoteForPowerShell(request.method)}`];
  if (headers.length) parameters.push('-Headers $headers');
  if (contentType !== undefined) parameters.push(`-ContentType ${quoteForPowerShell(contentType)}`);
  if (userAgent !== undefined) parameters.push(`-UserAgent ${quoteForPowerShell(userAgent)}`);
  if (request.body !== undefined) parameters.push(`-Body ${quoteForPowerShell(request.body)}`);
  lines.push(`$response = Invoke-WebRequest -UseBasicParsing ${parameters.join(' `\n  ')}`);
  return lines.join('\n');
}
