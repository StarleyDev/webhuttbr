/**
 * Breakpoint (pausar e editar ao vivo), partes puras: montar a edição que vira o comando do CDP
 * (Fetch.continueRequest / Fetch.fulfillRequest) e conferir o que o usuário digitou.
 */
import { encodeTextToBase64 } from './base64';
import { t } from './i18n';
import type { BreakpointPause, BreakpointRequestData, BreakpointResponseData, HeaderEntry, RuleBreakpoint } from './types';

export const BREAKPOINT_DEFAULT_TIMEOUT_SECONDS = 60;
export const BREAKPOINT_TIMEOUT_MAX_SECONDS = 600;

/** Body maior que isso não é mostrado nem editado na pausa (segue o original). */
export const BREAKPOINT_BODY_LIMIT = 1_000_000;

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Headers que deixam de valer quando o body é trocado (o navegador recalcula). */
const HEADERS_INVALIDATED_BY_NEW_BODY = new Set(['content-length', 'content-encoding', 'transfer-encoding']);

export function isBreakpointActive(breakpoint: RuleBreakpoint | undefined): breakpoint is RuleBreakpoint {
  return !!breakpoint && (breakpoint.onRequest || breakpoint.onResponse);
}

export function getBreakpointTimeoutMs(breakpoint: RuleBreakpoint): number {
  return (breakpoint.timeoutSeconds ?? BREAKPOINT_DEFAULT_TIMEOUT_SECONDS) * 1000;
}

export function getBreakpointPauseId(tabId: number, requestId: string): string {
  return `${tabId}:${requestId}`;
}

/** `<aba>:<requestId>` → partes (para tentar soltar uma pausa que o service worker esqueceu). */
export function parseBreakpointPauseId(pauseId: string): { tabId: number; requestId: string } | undefined {
  const match = /^(\d+):(.+)$/.exec(pauseId);
  return match ? { tabId: Number(match[1]), requestId: match[2] } : undefined;
}

function cloneHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.map((h) => ({ name: h.name, value: h.value }));
}

function areHeadersEqual(a: HeaderEntry[], b: HeaderEntry[]): boolean {
  return a.length === b.length && a.every((h, i) => h.name === b[i].name && h.value === b[i].value);
}

/** Cópia editável dos dados da pausa (o painel mexe nela até o usuário decidir). */
export function createBreakpointEditDraft(pause: BreakpointPause): { request: BreakpointRequestData; response?: BreakpointResponseData } {
  return {
    request: { ...pause.request, headers: cloneHeaders(pause.request.headers) },
    ...(pause.response ? { response: { ...pause.response, headers: cloneHeaders(pause.response.headers) } } : {}),
  };
}

function getHeaderListErrors(headers: HeaderEntry[]): string[] {
  return headers.some((h) => h.name.trim() && !HEADER_NAME_PATTERN.test(h.name.trim()))
    ? [t('breakpoint.errorHeaderName')]
    : [];
}

export function getBreakpointRequestEditErrors(request: BreakpointRequestData): string[] {
  const errors: string[] = [];
  if (!METHOD_PATTERN.test(request.method.trim())) errors.push(t('breakpoint.errorMethod'));
  let isUrlValid = false;
  try {
    isUrlValid = /^(https?|file):$/.test(new URL(request.url.trim()).protocol);
  } catch {
    isUrlValid = false;
  }
  if (!isUrlValid) errors.push(t('breakpoint.errorUrl'));
  return [...errors, ...getHeaderListErrors(request.headers)];
}

export function getBreakpointResponseEditErrors(response: BreakpointResponseData): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599) errors.push(t('breakpoint.errorStatus'));
  return [...errors, ...getHeaderListErrors(response.headers)];
}

function trimHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.map((h) => ({ name: h.name.trim(), value: h.value })).filter((h) => h.name);
}

/**
 * Parâmetros do Fetch.continueRequest com a requisição editada: só vai o que mudou (o CDP
 * mantém o resto como a página mandou).
 */
export function buildContinueRequestParams(
  requestId: string,
  original: BreakpointRequestData,
  edited: BreakpointRequestData,
): Record<string, unknown> {
  const headers = trimHeaders(edited.headers);
  const method = edited.method.trim().toUpperCase();
  const url = edited.url.trim();
  return {
    requestId,
    ...(url !== original.url ? { url } : {}),
    ...(method !== original.method ? { method } : {}),
    ...(!areHeadersEqual(headers, original.headers) ? { headers } : {}),
    ...(edited.body !== undefined && edited.body !== original.body ? { postData: encodeTextToBase64(edited.body) } : {}),
  };
}

/**
 * Resposta editada pronta para o Fetch.fulfillRequest. Body não editável (binário, grande)
 * mantém `originalBodyBase64`; com body novo, saem os headers de tamanho/compressão.
 */
export function buildEditedResponse(
  original: BreakpointResponseData,
  edited: BreakpointResponseData,
  originalBodyBase64: string | undefined,
): { status: number; headers: HeaderEntry[]; bodyBase64: string | undefined; bodyText: string | undefined } {
  const isBodyChanged = original.isBodyEditable && edited.body !== original.body;
  const headers = trimHeaders(edited.headers)
    .filter((h) => !(isBodyChanged && HEADERS_INVALIDATED_BY_NEW_BODY.has(h.name.toLowerCase())));
  return {
    status: edited.status,
    headers,
    bodyBase64: isBodyChanged ? encodeTextToBase64(edited.body) : originalBodyBase64,
    bodyText: original.isBodyEditable ? edited.body : undefined,
  };
}

/** Segundos que faltam para a pausa seguir sozinha (para o contador do painel). */
export function getBreakpointSecondsLeft(pause: Pick<BreakpointPause, 'expiresAt'>, now = Date.now()): number {
  return Math.max(0, Math.ceil((pause.expiresAt - now) / 1000));
}
