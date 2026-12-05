/**
 * Regra nova a partir de um cURL colado: casa pela URL (sem a query, "contém") e pelo método, e o
 * cURL fica no card de requisição da regra. Com `mock`, responde o body informado sem ir ao servidor.
 */
import { getUrlWithoutQuery } from './capture-to-rule';
import type { CurlRequest, HeaderEntry, Rule } from './types';

export type CurlRuleKind = 'match' | 'mock';

export interface CurlRuleOptions {
  kind: CurlRuleKind;
  /** Só no mock: status da resposta (padrão 200). */
  mockStatus?: number;
  /** Só no mock: body da resposta (vazio = resposta sem body). */
  mockBody?: string;
}

function getUrlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Content-Type do mock pelo conteúdo: JSON válido, HTML/XML pelo começo, o resto texto. */
export function guessMockContentType(body: string): string {
  const text = body.trim();
  if (/^[{[]/.test(text)) {
    try {
      JSON.parse(text);
      return 'application/json';
    } catch {
      // segue como texto
    }
  }
  if (/^<!doctype html|^<html/i.test(text)) return 'text/html; charset=utf-8';
  if (/^<\?xml|^<[a-z][\w:-]*[\s>]/i.test(text)) return 'application/xml';
  return 'text/plain; charset=utf-8';
}

/** Status aceito para o mock: inteiro de 100 a 599; fora disso, 200. */
export function normalizeMockStatus(status: number | undefined): number {
  return Number.isInteger(status) && status! >= 100 && status! <= 599 ? status! : 200;
}

export function buildRulePartialFromCurlRequest(request: CurlRequest, options: CurlRuleOptions): Partial<Rule> {
  const isMock = options.kind === 'mock';
  const mockBody = options.mockBody ?? '';
  const headers: HeaderEntry[] = isMock && mockBody.trim() ? [{ name: 'Content-Type', value: guessMockContentType(mockBody) }] : [];
  return {
    name: `${request.method} ${getUrlPath(request.url)}`,
    scope: { type: 'global' },
    engine: 'page',
    match: { url: getUrlWithoutQuery(request.url), matchType: 'contains', methods: [request.method] },
    mode: isMock ? 'mock' : 'modify',
    response: {
      status: isMock ? normalizeMockStatus(options.mockStatus) : undefined,
      headers,
      body: isMock && mockBody !== '' ? { type: 'replace', content: mockBody } : { type: 'none' },
    },
    curl: { ...request, headers: request.headers.map((header) => ({ ...header })) },
  };
}
