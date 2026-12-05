/**
 * Coleções de API (aba Coleções): requisições salvas, independentes de regra. Aqui ficam o
 * formato do arquivo exportado, a conferência do que é importado e a conversão entre requisição
 * salva e regra nova (como a Escuta faz).
 */
import { buildRulePartialFromExchange } from './capture-to-rule';
import { maskCurlRequest } from './sensitive-data';
import type { ApiCollection, CurlExecutionResult, CurlRequest, HeaderEntry, Rule, SavedRequest } from './types';

/** Identificador do arquivo exportado pela aba Coleções. */
export const API_COLLECTIONS_EXPORT_FORMAT = 'webhuttbr-api-collections';
export const API_COLLECTIONS_EXPORT_VERSION = 1;

export interface ApiCollectionsExport {
  format: typeof API_COLLECTIONS_EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  collections: ApiCollection[];
}

export function createSavedRequest(name: string, request: CurlRequest): SavedRequest {
  return { id: crypto.randomUUID(), name, request: structuredClone(request) };
}

/** Nome sugerido para uma requisição: `GET /api/users`. */
export function getDefaultSavedRequestName(request: CurlRequest): string {
  try {
    return `${request.method} ${new URL(request.url).pathname}`;
  } catch {
    return request.method;
  }
}

/** Arquivo de exportação; com a máscara LGPD, URL, headers e body saem mascarados. */
export function buildApiCollectionsExport(collections: ApiCollection[], isMaskEnabled: boolean): ApiCollectionsExport {
  return {
    format: API_COLLECTIONS_EXPORT_FORMAT,
    version: API_COLLECTIONS_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    collections: collections.map((collection) => ({
      ...collection,
      requests: collection.requests.map((saved) => ({ ...saved, request: isMaskEnabled ? maskCurlRequest(saved.request) : saved.request })),
    })),
  };
}

export function isApiCollectionsExport(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { format?: unknown }).format === API_COLLECTIONS_EXPORT_FORMAT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function convertImportedHeaders(value: unknown): HeaderEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((h): h is HeaderEntry => isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string')
    .map((h) => ({ name: h.name, value: h.value }));
}

/** Requisição conferida campo a campo; undefined = malformada. */
export function convertImportedDataToCurlRequest(value: unknown): CurlRequest | undefined {
  if (!isRecord(value) || typeof value.url !== 'string' || typeof value.method !== 'string') return undefined;
  return {
    url: value.url,
    method: value.method.toUpperCase(),
    headers: convertImportedHeaders(value.headers),
    ...(typeof value.body === 'string' ? { body: value.body } : {}),
  };
}

export interface ApiCollectionsImport {
  collections: ApiCollection[];
  /** Requisições malformadas que ficaram de fora. */
  skippedCount: number;
}

/** Coleções do arquivo exportado, com ids novos (importar duas vezes não sobrescreve). */
export function convertImportedDataToApiCollections(data: unknown): ApiCollectionsImport {
  const list = isRecord(data) && Array.isArray(data.collections) ? data.collections : [];
  let skippedCount = 0;
  const collections = list.filter(isRecord).map((collection): ApiCollection => {
    const requests = (Array.isArray(collection.requests) ? collection.requests : []).flatMap((saved): SavedRequest[] => {
      const request = isRecord(saved) ? convertImportedDataToCurlRequest(saved.request) : undefined;
      if (!request) {
        skippedCount++;
        return [];
      }
      const name = isRecord(saved) && typeof saved.name === 'string' && saved.name.trim() ? saved.name : getDefaultSavedRequestName(request);
      // Pastas (Postman/Insomnia): lista de nomes; qualquer outra coisa = raiz.
      const folder = isRecord(saved) && Array.isArray(saved.folder)
        ? saved.folder.filter((part): part is string => typeof part === 'string' && part.trim() !== '') : [];
      const created = createSavedRequest(name, request);
      return [folder.length ? { ...created, folder } : created];
    });
    const variables = convertImportedHeaders(collection.variables).filter((v) => v.name.trim());
    return {
      id: crypto.randomUUID(), name: typeof collection.name === 'string' && collection.name.trim() ? collection.name : 'Collection', requests,
      ...(variables.length ? { variables } : {}),
    };
  });
  return { collections, skippedCount };
}

/**
 * Regra nova a partir de uma requisição salva e da última resposta do Enviar: URL, método, cURL
 * e o body da resposta já no editor (como "Criar regra" da Escuta).
 */
export function buildRulePartialFromSavedRequest(request: CurlRequest, result: CurlExecutionResult | undefined): Partial<Rule> {
  const response = result?.ok ? result : undefined;
  return buildRulePartialFromExchange(
    {
      id: '', tabId: -1, source: 'page', resourceType: 'fetch', startedAt: 0,
      request: { url: request.url, method: request.method, headers: request.headers, hasBody: request.body !== undefined },
      ...(response ? {
        response: {
          status: response.status, statusText: response.statusText, headers: response.headers, mimeType: response.contentType,
          hasBody: true, isBinary: response.isBinary, bodyTruncated: response.isTruncated,
        },
      } : {}),
    },
    { id: '', requestBody: request.body, responseBody: response && !response.isBinary ? response.body : undefined },
    { mode: 'modify', scope: { type: 'global' } },
  );
}
