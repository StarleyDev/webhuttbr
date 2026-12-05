/**
 * Partes comuns da importação e exportação de coleções (Postman v2.1 e Insomnia v4): variáveis,
 * autenticação, bodies de formulário e o relatório do que ficou de fora.
 *
 * Variáveis: na coleção do WebHuttBr, `{{vars.nome}}` é variável da coleção (ApiCollection.variables)
 * e `{{env.nome}}`, do ambiente ativo. Ao importar, `{{nome}}` vira `vars.` quando a coleção define
 * a variável e `env.` quando não (vinha de um ambiente do Postman/Insomnia). Ao Enviar, as duas
 * são trocadas pelos valores (resolveCollectionRequestVariables).
 */
import { decodeBase64ToBytes, encodeTextToBase64 } from '../base64';
import { isEnvironmentVariableNameValid } from '../environments';
import type { ImportSkippedItem } from '../importers/import-result';
import { isSensitiveHeaderName, maskCurlRequest, maskSensitiveText, REDACTED_VALUE } from '../sensitive-data';
import type { ApiCollection, CurlRequest, HeaderEntry } from '../types';

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : fallback;
}

/** Resultado de uma importação de coleção: as coleções e a lista do que não deu para mapear. */
export interface CollectionImportResult {
  collections: ApiCollection[];
  skipped: ImportSkippedItem[];
}

/** Relatório sem repetir o mesmo item pelo mesmo motivo. */
export class SkipReport {
  readonly items: ImportSkippedItem[] = [];
  private readonly keys = new Set<string>();

  add(item: ImportSkippedItem): void {
    const key = `${item.name}\u0000${item.reason}\u0000${item.detail ?? ''}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.items.push(item);
  }
}

// ───────────────────────────── variáveis ─────────────────────────────

/** Nome aceito como variável do WebHuttBr (`{{vars.nome}}`). */
export function isCollectionVariableName(name: string): boolean {
  return isEnvironmentVariableNameValid(name);
}

/**
 * Troca as referências do app de origem (`{{nome}}`, `{{ _.nome }}`) pelas do WebHuttBr. Variável
 * dinâmica (`{{$guid}}`) ou nome inválido fica como está e vai para o relatório.
 */
export function convertVariableReferences(text: string, collectionVariableNames: Set<string>, onUnsupported: (reference: string) => void): string {
  return text.replace(/\{\{\s*(?:_\.)?([^{}\s]+?)\s*\}\}/g, (whole, name: string) => {
    if (name.startsWith('vars.') || name.startsWith('env.')) return whole;
    if (!isCollectionVariableName(name)) {
      onUnsupported(whole);
      return whole;
    }
    return collectionVariableNames.has(name) ? `{{vars.${name}}}` : `{{env.${name}}}`;
  });
}

/** `{{vars.x}}`/`{{env.x}}` → a sintaxe do app de destino (`{{x}}` no Postman, `{{ _.x }}` no Insomnia). */
export function convertToExternalVariableReferences(text: string, format: (name: string) => string): string {
  return text.replace(/\{\{\s*(?:vars|env)\.([\w-]+)\s*\}\}/g, (_whole, name: string) => format(name));
}

/** Troca `{{vars.x}}` (coleção) e `{{env.x}}` (ambiente ativo); o que não existir fica como está. */
export function resolveCollectionVariables(text: string, collectionVariables: HeaderEntry[], environmentVariables: HeaderEntry[]): string {
  return text.replace(/\{\{\s*(vars|env)\.([\w-]+)\s*\}\}/g, (whole, kind: string, name: string) => {
    const list = kind === 'vars' ? collectionVariables : environmentVariables;
    return list.find((v) => v.name === name)?.value ?? whole;
  });
}

/** Requisição pronta para o Enviar: URL, headers e body com as variáveis trocadas. */
export function resolveCollectionRequestVariables(request: CurlRequest, collectionVariables: HeaderEntry[] = [], environmentVariables: HeaderEntry[] = []): CurlRequest {
  if (collectionVariables.length === 0 && environmentVariables.length === 0) return request;
  const resolve = (text: string) => resolveCollectionVariables(text, collectionVariables, environmentVariables);
  return {
    ...request,
    url: resolve(request.url),
    headers: request.headers.map((h) => ({ name: resolve(h.name), value: resolve(h.value) })),
    ...(request.body !== undefined ? { body: resolve(request.body) } : {}),
  };
}

// ───────────────────────────── autenticação ─────────────────────────────

/** Header de Basic auth; com variável no usuário/senha não dá para codificar: undefined. */
export function buildBasicAuthHeader(username: string, password: string): string | undefined {
  if (/\{\{/.test(username) || /\{\{/.test(password)) return undefined;
  return `Basic ${encodeTextToBase64(`${username}:${password}`)}`;
}

export type ParsedAuthorization = { type: 'bearer'; token: string } | { type: 'basic'; username: string; password: string };

/** `Authorization` da requisição salva → auth do app de destino (o header sai da lista). */
export function parseAuthorizationHeader(value: string): ParsedAuthorization | undefined {
  const bearer = /^Bearer\s+(.+)$/i.exec(value.trim());
  if (bearer) return { type: 'bearer', token: bearer[1] };
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(value.trim());
  if (!basic) return undefined;
  try {
    const decoded = new TextDecoder().decode(decodeBase64ToBytes(basic[1]));
    const separator = decoded.indexOf(':');
    if (separator < 0) return undefined;
    return { type: 'basic', username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return undefined;
  }
}

export function hasHeader(headers: HeaderEntry[], name: string): boolean {
  return headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
}

export function getHeaderValue(headers: HeaderEntry[], name: string): string | undefined {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

// ───────────────────────────── bodies de formulário ─────────────────────────────

export function encodeUrlEncodedBody(fields: HeaderEntry[]): string {
  return fields.map((f) => `${encodeURIComponent(f.name)}=${encodeURIComponent(f.value)}`).join('&');
}

/** Campos do body `a=1&b=2` (o `+` vira espaço, como nos formulários). */
export function decodeUrlEncodedBody(body: string): HeaderEntry[] {
  return body.split('&').filter(Boolean).map((pair) => {
    const [name, ...rest] = pair.split('=');
    const decode = (text: string) => {
      try {
        return decodeURIComponent(text.replace(/\+/g, ' '));
      } catch {
        return text;
      }
    };
    return { name: decode(name), value: decode(rest.join('=')) };
  });
}

/** Fronteira fixa por requisição (o body fica estável entre exportações). */
const MULTIPART_BOUNDARY_PREFIX = '----WebHuttBrFormBoundary';

/** Campos de texto de um form-data → body multipart pronto e o Content-Type com a fronteira. */
export function encodeMultipartBody(fields: HeaderEntry[]): { body: string; contentType: string } {
  const boundary = `${MULTIPART_BOUNDARY_PREFIX}${Math.random().toString(36).slice(2, 12)}`;
  const parts = fields.map((f) => `--${boundary}\r\nContent-Disposition: form-data; name="${f.name.replace(/"/g, '%22')}"\r\n\r\n${f.value}\r\n`);
  return { body: `${parts.join('')}--${boundary}--\r\n`, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Body multipart (só campos de texto) → campos; undefined se não der para ler. */
export function decodeMultipartBody(body: string, contentType: string): HeaderEntry[] | undefined {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return undefined;
  const fields: HeaderEntry[] = [];
  for (const part of body.split(`--${boundary}`)) {
    const trimmed = part.replace(/^\r?\n/, '');
    if (!trimmed || trimmed.startsWith('--')) continue;
    const separator = trimmed.search(/\r?\n\r?\n/);
    if (separator < 0) return undefined;
    const head = trimmed.slice(0, separator);
    const name = /name="([^"]*)"/i.exec(head)?.[1];
    if (name === undefined || /filename=/i.test(head)) return undefined;
    const value = trimmed.slice(separator).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '');
    fields.push({ name: name.replace(/%22/g, '"'), value });
  }
  return fields;
}

// ───────────────────────────── exportação ─────────────────────────────

const SENSITIVE_VARIABLE_PATTERN = /token|secret|password|passwd|senha|api[-_]?key|auth|cookie/i;

/** Coleção como vai no arquivo: com a máscara LGPD, requisições e variáveis de credencial mascaradas. */
export function prepareCollectionForExport(collection: ApiCollection, isMaskEnabled: boolean): ApiCollection {
  if (!isMaskEnabled) return collection;
  return {
    ...collection,
    requests: collection.requests.map((saved) => ({ ...saved, request: maskCurlRequest(saved.request) })),
    ...(collection.variables ? {
      variables: collection.variables.map((v) => ({
        name: v.name,
        value: SENSITIVE_VARIABLE_PATTERN.test(v.name) || isSensitiveHeaderName(v.name) ? (v.value ? REDACTED_VALUE : '') : maskSensitiveText(v.value),
      })),
    } : {}),
  };
}

/** Árvore de pastas a partir de `SavedRequest.folder` (na ordem em que aparecem). */
export interface FolderNode<T> {
  name: string;
  folders: FolderNode<T>[];
  items: T[];
}

export function buildFolderTree<T extends { folder?: string[] }>(items: T[]): FolderNode<T> {
  const root: FolderNode<T> = { name: '', folders: [], items: [] };
  for (const item of items) {
    let node = root;
    for (const name of item.folder ?? []) {
      let child = node.folders.find((folder) => folder.name === name);
      if (!child) {
        child = { name, folders: [], items: [] };
        node.folders.push(child);
      }
      node = child;
    }
    node.items.push(item);
  }
  return root;
}

/** Linguagem do body raw do Postman pelo Content-Type. */
export function getRawLanguage(contentType: string): 'json' | 'xml' | 'html' | 'javascript' | 'text' {
  const type = contentType.toLowerCase();
  if (type.includes('json')) return 'json';
  if (type.includes('xml')) return 'xml';
  if (type.includes('html')) return 'html';
  if (type.includes('javascript')) return 'javascript';
  return 'text';
}

export const RAW_LANGUAGE_CONTENT_TYPES: Record<string, string> = {
  json: 'application/json', xml: 'application/xml', html: 'text/html', javascript: 'application/javascript', text: 'text/plain',
};
