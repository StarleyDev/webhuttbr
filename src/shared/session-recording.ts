/**
 * Gravação de sessão (bug report): vídeo do DOM (rrweb), rede e console de uma aba, com o horário
 * de cada coisa para sincronizar com o vídeo. Aqui ficam os tipos, os limites e as contas puras
 * (sem chrome.* nem IndexedDB), usados pelo service worker, pelo content script, pelo painel e
 * pelo player exportado em HTML.
 */
import { maskCapturedExchange, maskCapturedExchangeBodies, maskSensitiveText } from './sensitive-data';
import type { CapturedExchange, CapturedExchangeBodies, HeaderEntry } from './types';

/** Duração máxima de uma sessão: depois disso a gravação para sozinha. */
export const SESSION_MAX_DURATION_MS = 10 * 60_000;
/** Tamanho máximo (soma do JSON dos lotes gravados): passou, a gravação para. */
export const SESSION_MAX_BYTES = 40 * 1024 * 1024;
/** A partir desta fração de um dos limites, o popup avisa que está perto de parar. */
export const SESSION_LIMIT_WARNING_RATIO = 0.8;
/** Intervalo em que o content script manda o que juntou ao service worker. */
export const SESSION_FLUSH_INTERVAL_MS = 1000;
/** Body de requisição/resposta guardado na sessão (o resto é cortado). */
export const SESSION_BODY_LIMIT = 64 * 1024;
/** Texto de uma mensagem do console guardado na sessão. */
export const SESSION_CONSOLE_TEXT_LIMIT = 4000;

/** Evento do rrweb como guardado (o tipo completo é do rrweb; aqui só o que as contas usam). */
export interface SessionDomEvent {
  type: number;
  timestamp: number;
  data?: unknown;
}

export type SessionConsoleLevel = 'log' | 'info' | 'warn' | 'error';

/** Mensagem do console ou erro não tratado da página. */
export interface SessionConsoleEntry {
  at: number;
  level: SessionConsoleLevel;
  /** console = console.*; error = erro não tratado; rejection = promessa rejeitada sem catch. */
  source: 'console' | 'error' | 'rejection';
  text: string;
}

/** Requisição da aba durante a sessão (já com o limite de body e, com a LGPD, mascarada). */
export interface SessionNetworkEntry {
  id: string;
  /** page = fetch/XHR pelo motor página; cdp = todo o tráfego (só com a Escuta completa na aba). */
  source: 'page' | 'cdp';
  resourceType: string;
  startedAt: number;
  durationMs?: number;
  method: string;
  url: string;
  requestHeaders: HeaderEntry[];
  requestBody?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  size?: number;
  responseHeaders?: HeaderEntry[];
  responseBody?: string;
  bodyTruncated?: boolean;
  error?: string;
  appliedRuleName?: string;
}

/** O que o content script junta e manda de tempos em tempos. */
export interface SessionBatch {
  dom: SessionDomEvent[];
  network: SessionNetworkEntry[];
  console: SessionConsoleEntry[];
}

export type SessionStopReason = 'user' | 'duration' | 'size' | 'tabClosed';

/** O que o content script precisa para gravar (vem do service worker). */
export interface SessionRecordingTarget {
  sessionId: string;
  startedAt: number;
  /** Máscara LGPD ligada ao começar: vale a sessão inteira, mesmo se mudar no meio. */
  isMasked: boolean;
}

/** Gravação em andamento (storage.session; só uma por vez). */
export interface SessionRecordingState extends SessionRecordingTarget {
  tabId: number;
}

/** Metadados de uma sessão gravada (a lista do painel). */
export interface SessionMeta {
  id: string;
  tabId: number;
  title: string;
  url: string;
  startedAt: number;
  /** Ausente enquanto grava. */
  endedAt?: number;
  /** Tempo coberto pelos eventos (do início até o último evento ou a parada). */
  durationMs: number;
  sizeBytes: number;
  domEventCount: number;
  networkCount: number;
  consoleCount: number;
  /** Máscara LGPD ligada quando a sessão começou (inputs e textos sensíveis mascarados). */
  isMasked: boolean;
  stopReason?: SessionStopReason;
}

/** Sessão completa: metadados e todos os eventos, na ordem do tempo. */
export interface SessionData extends SessionBatch {
  meta: SessionMeta;
}

export const SESSION_EXPORT_FORMAT = 'webhuttbr-session';
export const SESSION_EXPORT_VERSION = 1;

export interface SessionExportFile extends SessionData {
  format: typeof SESSION_EXPORT_FORMAT;
  version: number;
  exportedAt: string;
}

export function createEmptySessionBatch(): SessionBatch {
  return { dom: [], network: [], console: [] };
}

export function isSessionBatchEmpty(batch: SessionBatch): boolean {
  return batch.dom.length === 0 && batch.network.length === 0 && batch.console.length === 0;
}

/** Tamanho que o lote ocupa (caracteres do JSON: é o que vai para o banco e para o export). */
export function getSessionBatchSize(batch: SessionBatch): number {
  return JSON.stringify(batch).length;
}

/** Último horário presente no lote (eventos do DOM, requisições e console). */
export function getSessionBatchLastTimestamp(batch: SessionBatch): number | undefined {
  const timestamps = [
    ...batch.dom.map((event) => event.timestamp),
    ...batch.network.map((entry) => entry.startedAt + (entry.durationMs ?? 0)),
    ...batch.console.map((entry) => entry.at),
  ];
  return timestamps.length ? Math.max(...timestamps) : undefined;
}

/** Tira do lote o que passou do fim permitido (início + duração máxima). */
export function removeSessionEventsAfter(batch: SessionBatch, endAt: number): SessionBatch {
  return {
    dom: batch.dom.filter((event) => event.timestamp <= endAt),
    network: batch.network.filter((entry) => entry.startedAt <= endAt),
    console: batch.console.filter((entry) => entry.at <= endAt),
  };
}

/** Limite que a sessão estourou (duração tem preferência), ou undefined se ainda cabe. */
export function getExceededSessionLimit(
  startedAt: number, now: number, sizeBytes: number,
): Extract<SessionStopReason, 'duration' | 'size'> | undefined {
  if (now - startedAt >= SESSION_MAX_DURATION_MS) return 'duration';
  if (sizeBytes > SESSION_MAX_BYTES) return 'size';
  return undefined;
}

/** Perto de um dos limites (para o aviso no popup)? */
export function isSessionNearLimit(elapsedMs: number, sizeBytes: number): boolean {
  return elapsedMs >= SESSION_MAX_DURATION_MS * SESSION_LIMIT_WARNING_RATIO
    || sizeBytes >= SESSION_MAX_BYTES * SESSION_LIMIT_WARNING_RATIO;
}

/** Metadados depois de gravar um lote: contagens, tamanho e duração. */
export function addSessionBatchToMeta(meta: SessionMeta, batch: SessionBatch, batchSize: number): SessionMeta {
  const lastTimestamp = getSessionBatchLastTimestamp(batch);
  return {
    ...meta,
    sizeBytes: meta.sizeBytes + batchSize,
    domEventCount: meta.domEventCount + batch.dom.length,
    networkCount: meta.networkCount + batch.network.length,
    consoleCount: meta.consoleCount + batch.console.length,
    durationMs: lastTimestamp === undefined ? meta.durationMs : Math.max(meta.durationMs, lastTimestamp - meta.startedAt),
  };
}

/** Metadados ao parar: fim, motivo e duração até a parada (nunca além do limite). */
export function finishSessionMeta(meta: SessionMeta, endedAt: number, stopReason: SessionStopReason): SessionMeta {
  const durationMs = Math.min(Math.max(meta.durationMs, endedAt - meta.startedAt), SESSION_MAX_DURATION_MS);
  return { ...meta, endedAt, stopReason, durationMs };
}

// ───────────────────────────── rede e console ─────────────────────────────

function cutText(text: string | undefined, limit: number): { text?: string; isCut: boolean } {
  if (text === undefined) return { isCut: false };
  return text.length > limit ? { text: text.slice(0, limit), isCut: true } : { text, isCut: false };
}

/**
 * Requisição da Escuta (motor página ou CDP) no formato da sessão: bodies cortados no limite da
 * sessão e, com a Máscara LGPD, URL, headers e bodies mascarados antes de gravar.
 */
export function convertExchangeToSessionEntry(
  exchange: Omit<CapturedExchange, 'tabId'>,
  bodies: Omit<CapturedExchangeBodies, 'id'>,
  isMasked: boolean,
): SessionNetworkEntry {
  const maskedExchange = isMasked ? maskCapturedExchange({ ...exchange, tabId: -1 }) : exchange;
  const maskedBodies = isMasked ? maskCapturedExchangeBodies({ id: exchange.id, ...bodies }) : bodies;
  const requestBody = cutText(maskedBodies.requestBody, SESSION_BODY_LIMIT);
  const responseBody = cutText(maskedBodies.responseBody, SESSION_BODY_LIMIT);
  const response = maskedExchange.response;
  return {
    id: exchange.id,
    source: exchange.source,
    resourceType: exchange.resourceType,
    startedAt: exchange.startedAt,
    durationMs: exchange.durationMs,
    method: maskedExchange.request.method,
    url: maskedExchange.request.url,
    requestHeaders: maskedExchange.request.headers,
    ...(requestBody.text !== undefined ? { requestBody: requestBody.text } : {}),
    ...(response ? {
      status: response.status,
      statusText: response.statusText,
      mimeType: response.mimeType,
      size: response.size,
      responseHeaders: response.headers,
    } : {}),
    ...(responseBody.text !== undefined ? { responseBody: responseBody.text } : {}),
    ...(requestBody.isCut || responseBody.isCut || response?.bodyTruncated ? { bodyTruncated: true } : {}),
    ...(exchange.error ? { error: exchange.error } : {}),
    ...(exchange.appliedRuleName ? { appliedRuleName: exchange.appliedRuleName } : {}),
  };
}

/** Mensagem do console no formato da sessão: texto cortado e, com a LGPD, mascarado. */
export function convertConsoleMessageToSessionEntry(entry: SessionConsoleEntry, isMasked: boolean): SessionConsoleEntry {
  const text = cutText(entry.text, SESSION_CONSOLE_TEXT_LIMIT).text ?? '';
  return { ...entry, text: isMasked ? maskSensitiveText(text) : text };
}

// ───────────────────────────── DOM (rrweb) ─────────────────────────────

/** Opções de máscara do rrweb para a gravação do DOM. */
export interface SessionDomMaskOptions {
  maskAllInputs: boolean;
  maskInputOptions: { password: true };
  maskTextSelector?: string;
  maskTextFn?: (text: string) => string;
}

/**
 * Senha é sempre mascarada. Com a Máscara LGPD: todos os inputs e, em todo texto da página, o que
 * parecer CPF ou token (`maskTextSelector: '*'` faz o rrweb passar todo texto pelo `maskTextFn`).
 */
export function getSessionDomMaskOptions(isMasked: boolean): SessionDomMaskOptions {
  if (!isMasked) return { maskAllInputs: false, maskInputOptions: { password: true } };
  return {
    maskAllInputs: true,
    maskInputOptions: { password: true },
    maskTextSelector: '*',
    maskTextFn: maskSensitiveText,
  };
}

// ───────────────────────────── sincronização com o vídeo ─────────────────────────────

/**
 * Início da linha do tempo do player: o horário do primeiro evento do DOM (é o zero do rrweb).
 * Sem vídeo, o início da sessão.
 */
export function getSessionTimelineStart(data: Pick<SessionData, 'dom' | 'meta'>): number {
  return data.dom.length ? Math.min(...data.dom.map((event) => event.timestamp)) : data.meta.startedAt;
}

/** Posição (ms desde o zero do player) de um horário; nunca negativa. */
export function getSessionTimeOffset(timestamp: number, timelineStart: number): number {
  return Math.max(0, timestamp - timelineStart);
}

/**
 * Índice da última entrada que já aconteceu no tempo `offset` do vídeo (-1 = nenhuma).
 * `offsets` precisa estar em ordem crescente.
 */
export function findLastSessionEntryAtOffset(offsets: number[], offset: number): number {
  let low = 0;
  let high = offsets.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (offsets[middle] <= offset) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** Junta os lotes gravados numa sessão só, cada lista em ordem de horário. */
export function mergeSessionBatches(batches: SessionBatch[]): SessionBatch {
  const merged = createEmptySessionBatch();
  for (const batch of batches) {
    merged.dom.push(...batch.dom);
    merged.network.push(...batch.network);
    merged.console.push(...batch.console);
  }
  merged.dom.sort((a, b) => a.timestamp - b.timestamp);
  merged.network.sort((a, b) => a.startedAt - b.startedAt);
  merged.console.sort((a, b) => a.at - b.at);
  return merged;
}

// ───────────────────────────── exportação ─────────────────────────────

export function buildSessionExportFile(data: SessionData, exportedAt = new Date()): SessionExportFile {
  return { format: SESSION_EXPORT_FORMAT, version: SESSION_EXPORT_VERSION, exportedAt: exportedAt.toISOString(), ...data };
}

/** Lê um arquivo exportado (o player HTML embute o mesmo formato); undefined se não for um. */
export function parseSessionExportFile(value: unknown): SessionData | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const file = value as Partial<SessionExportFile>;
  if (file.format !== SESSION_EXPORT_FORMAT || !file.meta || typeof file.meta !== 'object') return undefined;
  if (!Array.isArray(file.dom) || !Array.isArray(file.network) || !Array.isArray(file.console)) return undefined;
  return { meta: file.meta, dom: file.dom, network: file.network, console: file.console };
}

/**
 * JSON seguro para ir dentro de um <script>: `<` vira \u003c, então `</script>` ou `<!--` vindos
 * da página gravada não fecham a tag.
 */
export function serializeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Código JS para ir inline num <script>: só `</script` precisaria de escape. */
export function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, '<\\/$1');
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * HTML autocontido: o CSS e o JS do player vão inline (nada de CDN), a sessão e os textos da
 * interface vão em <script type="application/json">. Abre em qualquer navegador, sem a extensão.
 */
export function buildSessionPlayerHtml(options: {
  data: SessionData;
  title: string;
  language: string;
  labels: Record<string, string>;
  css: string;
  playerScript: string;
}): string {
  const exportFile = buildSessionExportFile(options.data);
  return [
    '<!doctype html>',
    '<!-- Sessão gravada pelo WebHuttBr (Apache-2.0). Player: rrweb e rrweb-player (MIT, https://github.com/rrweb-io/rrweb). -->',
    `<html lang="${escapeHtmlText(options.language)}">`,
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtmlText(options.title)}</title>`,
    `<style>${options.css.replace(/<\/(style)/gi, '<\\/$1')}</style>`,
    '</head>',
    '<body class="session-export-page">',
    '<div id="session-viewer-root"></div>',
    `<script type="application/json" id="webhuttbr-session-data">${serializeJsonForHtmlScript(exportFile)}</script>`,
    `<script type="application/json" id="webhuttbr-session-labels">${serializeJsonForHtmlScript(options.labels)}</script>`,
    `<script>${escapeInlineScript(options.playerScript)}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}
