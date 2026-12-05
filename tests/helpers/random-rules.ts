/**
 * Regras e requisições aleatórias (com semente) para o teste de equivalência do casamento e para
 * o benchmark (`npm run bench`). Mesma semente = mesma amostra.
 */
import type { HeaderEntry, NameValueCondition, Rule, RuleEngine, UrlMatchType } from '../../src/shared/types';
import type { RequestToMatch } from '../../src/shared/match';

/** PRNG pequeno e determinístico (mulberry32). Devolve 0 ≤ n < 1. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTS = ['https://api.exemplo.com', 'https://app.exemplo.com', 'http://localhost:3000', 'https://cdn.outro.net', 'http://127.0.0.1:8080', 'https://API.Exemplo.com'];
const PATHS = ['/api/users', '/api/users/42', '/api/orders', '/graphql', '/v2/products', '/static/app.js', '/api/data', '/health', '/api/users/42/orders', '/a*b', '/(x)'];
const QUERIES = ['', '?page=1', '?page=2&size=10', '?q=a%20b', '?debug', '?operationName=GetUser', '?page=1&page=2', '?Q=x'];
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
const MATCH_TYPES: UrlMatchType[] = ['contains', 'startsWith', 'equals', 'wildcard', 'regex'];
const PAGE_URLS = [undefined, 'https://app.exemplo.com/home', 'http://localhost:3000/', 'https://outro.net/x', 'about:blank', 'https://sub.app.exemplo.com:8443/'];
const DOMAIN_PATTERNS = ['app.exemplo.com', '*.exemplo.com', 'localhost:3000', 'localhost', '*', 'outro.net:443', 'https://Outro.net/caminho', 'app-*.exemplo.com', '', 'inválido!'];
const HEADER_NAMES = ['X-Tenant', 'authorization', 'Content-Type', ' x-debug ', ''];
const HEADER_VALUES = ['', 'a', 'b', 'Bearer *', '*json*', 'application/json'];
const QUERY_NAMES = ['page', 'size', 'q', 'debug', 'Q', ''];
const QUERY_VALUES = ['', '1', '2', '1*', 'a b', '*'];
const OPERATIONS = ['GetUser', 'ListOrders', ' GetUser ', 'Nada'];
const BODIES = [undefined, '', '{"operationName":"GetUser","query":"query GetUser { a }"}', '[{"query":"query ListOrders { b }"},{"operationName":"GetUser"}]', 'nome=ana&id=1', '{"id":1}', '{quebrado'];

function pick<T>(random: () => number, list: readonly T[]): T {
  return list[Math.floor(random() * list.length)];
}

function buildUrlPattern(random: () => number, matchType: UrlMatchType): string {
  const host = pick(random, HOSTS);
  const path = pick(random, PATHS);
  switch (matchType) {
    case 'contains': return random() < 0.2 ? '' : random() < 0.5 ? path : host + path.slice(0, 5);
    case 'startsWith': return host + (random() < 0.5 ? path : '');
    case 'equals': return host + path + pick(random, QUERIES);
    case 'wildcard': return random() < 0.3 ? `*${path}*` : random() < 0.5 ? `${host}/api/*` : `*://*${path}`;
    case 'regex': return pick(random, ['^https://api\\.exemplo\\.com/api/users/\\d+', 'orders$', '/graphql', '[', '(?i)x', 'products?\\?', '^http://(localhost|127\\.0\\.0\\.1)', 'USERS']);
  }
}

function buildConditions(random: () => number, names: string[], values: string[]): NameValueCondition[] | undefined {
  if (random() < 0.75) return undefined;
  const count = Math.floor(random() * 3);
  return Array.from({ length: count }, () => ({ name: pick(random, names), value: pick(random, values) }));
}

/** Regra com campos de casamento aleatórios (o resto é o mínimo para ser uma `Rule`). */
export function createRandomRule(random: () => number, index: number): Rule {
  const matchType = pick(random, MATCH_TYPES);
  const engine: RuleEngine = random() < 0.5 ? 'page' : 'cdp';
  const scopeRoll = random();
  const scope: Rule['scope'] = scopeRoll < 0.6 ? { type: 'global' }
    : scopeRoll < 0.8 ? { type: 'tab', tabId: 1 + Math.floor(random() * 3) }
    : { type: 'domain', pattern: pick(random, DOMAIN_PATTERNS) };
  const methods = random() < 0.6 ? [] : Array.from({ length: 1 + Math.floor(random() * 2) }, () => pick(random, METHODS));
  const match: Rule['match'] = { url: buildUrlPattern(random, matchType), matchType, methods };
  if (random() < 0.12) match.graphqlOperation = pick(random, OPERATIONS);
  if (random() < 0.08) match.bodyContains = pick(random, ['GetUser', 'id', 'ana', '']);
  const requestHeaders = buildConditions(random, HEADER_NAMES, HEADER_VALUES);
  if (requestHeaders) match.requestHeaders = requestHeaders;
  const queryParams = buildConditions(random, QUERY_NAMES, QUERY_VALUES);
  if (queryParams) match.queryParams = queryParams;
  if (random() < 0.08) match.hitLimit = 1 + Math.floor(random() * 3);
  if (random() < 0.08) match.probability = pick(random, [1, 50, 99, 100]);
  return {
    id: `r${index}`, name: `regra ${index}`, enabled: random() < 0.85, scope, engine, match,
    mode: random() < 0.1 ? 'stream' : pick(random, ['modify', 'mock', 'fail'] as const),
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: 0, updatedAt: index,
  };
}

export function createRandomRules(seed: number, count: number): Rule[] {
  const random = createSeededRandom(seed);
  return Array.from({ length: count }, (_, i) => createRandomRule(random, i));
}

/** Requisição aleatória com as mesmas peças de URL das regras (para casar de vez em quando). */
export function createRandomRequest(random: () => number, engine?: RuleEngine): RequestToMatch {
  const headers: HeaderEntry[] = Array.from({ length: Math.floor(random() * 3) }, () => ({ name: pick(random, HEADER_NAMES), value: pick(random, HEADER_VALUES) }));
  return {
    url: random() < 0.03 ? '/relativa?page=1' : pick(random, HOSTS) + pick(random, PATHS) + pick(random, QUERIES),
    method: pick(random, [...METHODS, 'get']),
    tabId: 1 + Math.floor(random() * 3),
    pageUrl: pick(random, PAGE_URLS),
    engine: engine ?? (random() < 0.5 ? 'page' : 'cdp'),
    bodyText: pick(random, BODIES),
    headers: random() < 0.1 ? undefined : headers,
  };
}
