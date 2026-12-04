/**
 * Importa um arquivo HAR (DevTools → Network → "Save all as HAR") como regras de mock: cada
 * chamada fetch/XHR gravada vira uma regra com o status, os headers e o body que o servidor
 * devolveu. Usa a mesma conversão da Escuta (captura → regra).
 */
import { decodeBase64ToBytes } from './base64';
import { buildRulePartialFromExchange, getUrlWithoutQuery, isPageEngineResourceType, isTextMimeType } from './capture-to-rule';
import { createEmptyRule } from './storage';
import type { CapturedExchange, CapturedExchangeBodies, HeaderEntry, Rule } from './types';

/** Mais que isso vira bagunça na lista; o HAR de uma tela costuma ter bem menos. */
export const HAR_RULE_LIMIT = 500;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function convertHarHeaders(value: unknown): HeaderEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((h): h is HeaderEntry => isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string')
    .map((h) => ({ name: h.name, value: h.value }));
}

export function isHarFile(data: unknown): boolean {
  return isRecord(data) && isRecord(data.log) && Array.isArray(data.log.entries);
}

function isJsonMimeType(mimeType: string): boolean {
  return /\bjson\b|\+json/i.test(mimeType);
}

/** Texto da resposta gravada (decodifica base64 quando o conteúdo é texto). */
function getHarResponseText(content: UnknownRecord, mimeType: string): string | undefined {
  if (typeof content.text !== 'string') return undefined;
  if (content.encoding !== 'base64') return content.text;
  if (!isTextMimeType(mimeType)) return undefined;
  try {
    return new TextDecoder().decode(decodeBase64ToBytes(content.text));
  } catch {
    return undefined;
  }
}

/** Uma entrada do HAR no formato da Escuta; undefined = entrada que não vira regra. */
function convertHarEntryToExchange(entry: unknown): { exchange: CapturedExchange; bodies: CapturedExchangeBodies } | undefined {
  if (!isRecord(entry) || !isRecord(entry.request) || !isRecord(entry.response)) return undefined;
  const { request, response } = entry;
  if (typeof request.url !== 'string' || !/^https?:\/\//i.test(request.url) || typeof request.method !== 'string') return undefined;
  const status = typeof response.status === 'number' ? response.status : 0;
  // Status 0 = requisição bloqueada ou cancelada: não há resposta para reproduzir.
  if (status < 100 || status > 599) return undefined;

  const content = isRecord(response.content) ? response.content : {};
  const mimeType = typeof content.mimeType === 'string' ? content.mimeType : '';
  // O Chrome grava o tipo do recurso: só fetch/XHR. Sem ele (outros navegadores), só JSON.
  const resourceType = typeof entry._resourceType === 'string' ? entry._resourceType.toLowerCase() : undefined;
  if (resourceType ? !isPageEngineResourceType(resourceType) : !isJsonMimeType(mimeType)) return undefined;

  const responseText = getHarResponseText(content, mimeType);
  const requestText = isRecord(request.postData) && typeof request.postData.text === 'string' ? request.postData.text : undefined;
  const method = request.method.toUpperCase();
  return {
    exchange: {
      id: '',
      tabId: -1,
      source: 'page',
      resourceType: resourceType ?? 'fetch',
      startedAt: 0,
      request: { url: request.url, method, headers: convertHarHeaders(request.headers), hasBody: requestText !== undefined },
      response: {
        status,
        statusText: typeof response.statusText === 'string' ? response.statusText : '',
        headers: convertHarHeaders(response.headers),
        mimeType,
        hasBody: responseText !== undefined,
        isBinary: responseText === undefined && typeof content.text === 'string',
        bodyTruncated: false,
      },
    },
    bodies: { id: '', requestBody: requestText, responseBody: responseText },
  };
}

export interface HarImportResult {
  rules: Rule[];
  /** Entradas que não viraram regra (outros recursos, sem resposta, repetidas, além do limite). */
  skippedCount: number;
}

/**
 * Regras de mock a partir do HAR. A mesma chamada (método + URL sem query) repetida fica só
 * com a última resposta gravada, que é a do estado final da tela.
 */
export function convertHarToRules(data: unknown, groupId: string | undefined): HarImportResult {
  const entries = isHarFile(data) ? ((data as { log: { entries: unknown[] } }).log.entries) : [];
  const rulesByRequest = new Map<string, Rule>();
  for (const entry of entries) {
    const converted = convertHarEntryToExchange(entry);
    if (!converted) continue;
    const { exchange, bodies } = converted;
    const partial = buildRulePartialFromExchange(exchange, bodies, { mode: 'mock', scope: { type: 'global' } });
    const key = `${exchange.request.method} ${getUrlWithoutQuery(exchange.request.url)}`;
    rulesByRequest.set(key, createEmptyRule({ ...partial, ...(groupId ? { groupId } : {}) }));
  }
  // O padrão é "contém": `/api/user` também casaria `/api/user/7`. URLs mais longas (mais
  // específicas) vêm antes, já que a primeira regra que casa é a que vale.
  const rules = [...rulesByRequest.values()]
    .sort((a, b) => b.match.url.length - a.match.url.length)
    .slice(0, HAR_RULE_LIMIT);
  return { rules, skippedCount: entries.length - rules.length };
}
