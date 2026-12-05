/**
 * Map Remote: manda as requisições de um host para outro servidor (ex.: `www.loja.com` →
 * `http://localhost:3000`), mantendo caminho e query. Fica na tela Proxy, numa lista própria
 * (não é regra: não tem resposta, sequência nem escopo). Cada mapeamento escolhe o motor:
 *
 * - `dnr` (declarativeNetRequest): redireciona tudo, inclusive navegações, imagens e scripts; o
 *   navegador vê o redirecionamento (a barra de endereço muda numa navegação). Pode manter o header
 *   `Host` original (outra regra do DNR troca o Host das requisições ao destino).
 * - `cdp`: troca a URL por baixo (a página não percebe: sem CORS, cookies e origem continuam os do
 *   host original). Pega tudo da aba, com a barra de depuração. Não mantém o Host: o Chrome recusa
 *   trocar o Host pelo Fetch.continueRequest ("Unsafe header: Host").
 * - `page`: só fetch/XHR feitos pelo JS da página; navegação, imagens e scripts seguem para o host
 *   original. A requisição vira de outra origem (precisa de CORS: use "Corrigir CORS").
 *
 * `cdp` e `page` viram regras sintéticas (modo modify, redirecionamento por regex) acrescentadas
 * no fim das regras do usuário (regras do usuário têm prioridade). `dnr` e o "Corrigir CORS"
 * viram regras dinâmicas do declarativeNetRequest (faixa de ids própria).
 */
import type { Rule } from './types';

export type MapRemoteEngine = 'dnr' | 'cdp' | 'page';
export const MAP_REMOTE_ENGINES: readonly MapRemoteEngine[] = ['dnr', 'cdp', 'page'];
export const MAP_REMOTES_MAX = 100;

export interface MapRemote {
  id: string;
  enabled: boolean;
  /** Origem: `[esquema://]host[:porta]` (ex.: `www.loja.com`, `https://www.loja.com`). */
  source: string;
  /** Destino: `[esquema://]host[:porta]` (sem esquema = o mesmo da requisição). */
  target: string;
  engine: MapRemoteEngine;
  /**
   * Só no motor `dnr`: manda o header `Host` da origem ao servidor de destino (útil para virtual
   * host). Vale para toda requisição ao destino enquanto o mapeamento estiver ligado.
   */
  keepHostHeader?: boolean;
  /** Motores dnr e page: põe os headers CORS nas respostas do destino para a página da origem. */
  fixCors?: boolean;
}

export interface MapRemoteEndpoint {
  scheme?: 'http' | 'https';
  host: string;
  port?: number;
}

const HOST_LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

/**
 * Lê `[esquema://]host[:porta][/]`. Caminho, query, usuário e curingas não são aceitos (o
 * mapeamento troca só a origem). undefined = inválido.
 */
export function parseMapRemoteEndpoint(text: string): MapRemoteEndpoint | undefined {
  const value = text.trim().toLowerCase();
  if (!value || value.length > 300) return undefined;
  const schemeMatch = /^([a-z]+):\/\//.exec(value);
  if (schemeMatch && schemeMatch[1] !== 'http' && schemeMatch[1] !== 'https') return undefined;
  let url: URL;
  try {
    url = new URL(schemeMatch ? value : `http://${value}`);
  } catch {
    return undefined;
  }
  const rest = schemeMatch ? value.slice(schemeMatch[0].length) : value;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || /[/?#@]/.test(rest.replace(/\/$/, ''))) return undefined;
  const host = url.hostname;
  const isIpv6 = host.startsWith('[');
  if (!isIpv6 && !host.split('.').every((label) => HOST_LABEL.test(label))) return undefined;
  const port = url.port ? Number(url.port) : undefined;
  return {
    ...(schemeMatch ? { scheme: schemeMatch[1] as 'http' | 'https' } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
  };
}

export function formatMapRemoteEndpoint(endpoint: MapRemoteEndpoint): string {
  return `${endpoint.scheme ? `${endpoint.scheme}://` : ''}${endpoint.host}${endpoint.port !== undefined ? `:${endpoint.port}` : ''}`;
}

/**
 * Problema de um mapeamento (código + valor), traduzido por quem mostra (`describeMapRemoteProblem`
 * no painel). Sem i18n aqui: este arquivo entra no content script, que não carrega os textos.
 */
export interface MapRemoteProblem {
  code: 'source' | 'target' | 'engine' | 'same' | 'duplicate' | 'tooMany';
  value: string;
}

/** Problemas de um mapeamento (vazio = válido). */
export function getMapRemoteProblems(mapping: MapRemote): MapRemoteProblem[] {
  const problems: MapRemoteProblem[] = [];
  const source = parseMapRemoteEndpoint(mapping.source);
  const target = parseMapRemoteEndpoint(mapping.target);
  if (!source) problems.push({ code: 'source', value: mapping.source });
  if (!target) problems.push({ code: 'target', value: mapping.target });
  if (!MAP_REMOTE_ENGINES.includes(mapping.engine)) problems.push({ code: 'engine', value: String(mapping.engine) });
  if (source && target && source.host === target.host && (source.port ?? 0) === (target.port ?? 0)
    && (source.scheme ?? '') === (target.scheme ?? '')) {
    problems.push({ code: 'same', value: mapping.source });
  }
  return problems;
}

/** Problemas da lista: cada mapeamento e origens repetidas entre os ligados (o segundo nunca valeria). */
export function getMapRemoteListProblems(mappings: MapRemote[]): MapRemoteProblem[] {
  const problems: MapRemoteProblem[] = [];
  if (mappings.length > MAP_REMOTES_MAX) problems.push({ code: 'tooMany', value: String(MAP_REMOTES_MAX) });
  const sources = new Set<string>();
  for (const mapping of mappings) {
    problems.push(...getMapRemoteProblems(mapping));
    const source = parseMapRemoteEndpoint(mapping.source);
    if (!mapping.enabled || !source) continue;
    const key = formatMapRemoteEndpoint(source);
    if (sources.has(key)) problems.push({ code: 'duplicate', value: key });
    sources.add(key);
  }
  return problems;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex da origem, no começo da URL até a primeira `/` do caminho (toda URL normalizada tem).
 * Compatível com JS e com o RE2 do declarativeNetRequest (sem lookahead). Grupo 1 = esquema.
 */
export function buildMapRemoteSourceRegex(source: MapRemoteEndpoint): string {
  const scheme = source.scheme ?? 'https?';
  const port = source.port !== undefined ? `:${source.port}` : '(?::[0-9]+)?';
  return `^(${scheme})://${escapeRegex(source.host)}${port}/`;
}

/** O que substitui o trecho casado pela regex da origem (`$1` = esquema da requisição). */
export function buildMapRemoteReplacement(target: MapRemoteEndpoint): string {
  return `${target.scheme ?? '$1'}://${target.host}${target.port !== undefined ? `:${target.port}` : ''}/`;
}

/** URL depois do mapeamento (testes e a prévia da tela). undefined = a URL não é da origem. */
export function applyMapRemoteToUrl(mapping: MapRemote, url: string): string | undefined {
  const source = parseMapRemoteEndpoint(mapping.source);
  const target = parseMapRemoteEndpoint(mapping.target);
  if (!source || !target) return undefined;
  const regex = new RegExp(buildMapRemoteSourceRegex(source));
  return regex.test(url) ? url.replace(regex, buildMapRemoteReplacement(target)) : undefined;
}

export const MAP_REMOTE_RULE_ID_PREFIX = 'map-remote-';

/** Regras sintéticas dos mapeamentos nos motores `cdp` e `page` (ligados e válidos). */
export function buildMapRemoteRules(mappings: MapRemote[]): Rule[] {
  const rules: Rule[] = [];
  for (const mapping of mappings) {
    if (!mapping.enabled || mapping.engine === 'dnr' || getMapRemoteProblems(mapping).length) continue;
    const source = parseMapRemoteEndpoint(mapping.source)!;
    const target = parseMapRemoteEndpoint(mapping.target)!;
    rules.push({
      id: `${MAP_REMOTE_RULE_ID_PREFIX}${mapping.id}`,
      name: `Map Remote: ${formatMapRemoteEndpoint(source)} → ${formatMapRemoteEndpoint(target)}`,
      enabled: true,
      scope: { type: 'global' },
      engine: mapping.engine,
      match: { url: buildMapRemoteSourceRegex(source), matchType: 'regex', methods: [] },
      mode: 'modify',
      request: {
        redirectUrl: buildMapRemoteReplacement(target),
        headers: [],
        queryParams: [],
        body: { type: 'none' },
      },
      response: { headers: [], body: { type: 'none' } },
      delayMs: 0,
      createdAt: 0,
      updatedAt: 0,
    });
  }
  return rules;
}

/** É uma regra sintética do Map Remote? (não existe no storage de regras) */
export function isMapRemoteRuleId(ruleId: string): boolean {
  return ruleId.startsWith(MAP_REMOTE_RULE_ID_PREFIX);
}

/** Faixa de ids das regras dinâmicas do declarativeNetRequest do Map Remote. */
export const MAP_REMOTE_DNR_ID_FIRST = 7_200_000;
export const MAP_REMOTE_DNR_ID_LAST = 7_209_999;

const ALL_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media',
  'websocket', 'webtransport', 'webbundle', 'other',
] as chrome.declarativeNetRequest.ResourceType[];

const CORS_RESOURCE_TYPES = ['xmlhttprequest', 'other', 'font', 'script', 'stylesheet', 'image', 'media'] as chrome.declarativeNetRequest.ResourceType[];

/** Headers aceitos no preflight quando o "Corrigir CORS" está ligado. */
const CORS_ALLOWED_HEADERS = 'accept, accept-language, authorization, content-type, x-requested-with, x-csrf-token, x-api-key';

/**
 * Regras do declarativeNetRequest: redirecionamento (motor `dnr`) e headers CORS (motores `dnr`
 * e `page` com "Corrigir CORS"). Mapeamentos desligados ou inválidos ficam de fora.
 */
export function buildMapRemoteDnrRules(mappings: MapRemote[]): chrome.declarativeNetRequest.Rule[] {
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let nextId = MAP_REMOTE_DNR_ID_FIRST;
  for (const mapping of mappings) {
    if (!mapping.enabled || mapping.engine === 'cdp' || getMapRemoteProblems(mapping).length) continue;
    if (nextId + 2 > MAP_REMOTE_DNR_ID_LAST) break;
    const source = parseMapRemoteEndpoint(mapping.source)!;
    const target = parseMapRemoteEndpoint(mapping.target)!;
    if (mapping.engine === 'dnr') {
      rules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: 'redirect' as chrome.declarativeNetRequest.RuleActionType,
          redirect: {
            transform: {
              ...(target.scheme ? { scheme: target.scheme } : {}),
              host: target.host,
              // Vazio tira a porta da origem (a padrão do esquema).
              port: target.port !== undefined ? String(target.port) : '',
            },
          },
        },
        condition: { regexFilter: buildMapRemoteSourceRegex(source), resourceTypes: ALL_RESOURCE_TYPES },
      });
      if (mapping.keepHostHeader) {
        rules.push({
          id: nextId++,
          priority: 1,
          action: {
            type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
            requestHeaders: [{
              header: 'host', operation: 'set' as chrome.declarativeNetRequest.HeaderOperation,
              value: `${source.host}${source.port !== undefined ? `:${source.port}` : ''}`,
            }],
          },
          condition: { regexFilter: buildMapRemoteSourceRegex(target), resourceTypes: ALL_RESOURCE_TYPES },
        });
      }
    }
    if (mapping.fixCors) {
      // A página está na origem: é ela que o destino precisa autorizar.
      const pageOrigin = `${source.scheme ?? 'https'}://${source.host}${source.port !== undefined ? `:${source.port}` : ''}`;
      const set = (header: string, value: string) => ({ header, operation: 'set' as chrome.declarativeNetRequest.HeaderOperation, value });
      rules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
          responseHeaders: [
            set('access-control-allow-origin', pageOrigin),
            set('access-control-allow-credentials', 'true'),
            set('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD'),
            set('access-control-allow-headers', CORS_ALLOWED_HEADERS),
            set('access-control-expose-headers', '*'),
            set('vary', 'Origin'),
          ],
        },
        condition: {
          regexFilter: buildMapRemoteSourceRegex({ ...target, scheme: target.scheme }),
          initiatorDomains: [source.host.replace(/^\[|\]$/g, '')],
          resourceTypes: CORS_RESOURCE_TYPES,
        },
      });
    }
  }
  return rules;
}

/** Mapeamentos lidos de JSON (importação e storage), campo a campo. */
export function convertToMapRemotes(value: unknown): { mappings: MapRemote[]; skippedCount: number } {
  const mappings: MapRemote[] = [];
  let skippedCount = 0;
  for (const item of Array.isArray(value) ? value.slice(0, MAP_REMOTES_MAX) : []) {
    if (typeof item !== 'object' || item === null) {
      skippedCount++;
      continue;
    }
    const record = item as Record<string, unknown>;
    const engine = MAP_REMOTE_ENGINES.find((e) => e === record.engine);
    const id = typeof record.id === 'string' && /^[\w-]{1,100}$/.test(record.id) ? record.id : crypto.randomUUID();
    const mapping: MapRemote = {
      id,
      enabled: record.enabled === true,
      source: typeof record.source === 'string' ? record.source.trim() : '',
      target: typeof record.target === 'string' ? record.target.trim() : '',
      engine: engine ?? 'dnr',
      ...(record.keepHostHeader === true ? { keepHostHeader: true } : {}),
      ...(record.fixCors === true ? { fixCors: true } : {}),
    };
    if (!engine || getMapRemoteProblems(mapping).length || mappings.some((m) => m.id === id)) {
      skippedCount++;
      continue;
    }
    mappings.push(mapping);
  }
  return { mappings, skippedCount };
}
