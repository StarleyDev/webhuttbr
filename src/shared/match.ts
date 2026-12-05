import { isPageUrlInDomainScope } from './domain-scope';
import { isRequestBodyConditionMatching } from './request-transform';
import type { HeaderEntry, NameValueCondition, Rule, RuleEngine, UrlMatchType } from './types';

/** Tipos de casamento de URL aceitos (ordem do select do editor). */
export const URL_MATCH_TYPES: readonly UrlMatchType[] = ['contains', 'startsWith', 'equals', 'wildcard', 'regex'];

/** O valor (lido de um JSON importado, por exemplo) é um tipo de casamento conhecido? */
export function isUrlMatchType(value: unknown): value is UrlMatchType {
  return URL_MATCH_TYPES.includes(value as UrlMatchType);
}

const regexCache = new Map<string, RegExp | null>();

function getCachedRegex(source: string): RegExp | null {
  if (!regexCache.has(source)) {
    try {
      regexCache.set(source, new RegExp(source));
    } catch {
      regexCache.set(source, null);
    }
  }
  return regexCache.get(source) ?? null;
}

function escapeRegex(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** `*` = qualquer sequência; o padrão precisa cobrir a URL inteira. */
export function convertWildcardToRegex(pattern: string): string {
  return '^' + pattern.split('*').map(escapeRegex).join('.*') + '$';
}

export function isUrlMatching(url: string, pattern: string, matchType: UrlMatchType): boolean {
  if (!pattern) return false;
  switch (matchType) {
    case 'contains':
      return url.includes(pattern);
    case 'startsWith':
      return url.startsWith(pattern);
    case 'equals':
      return url === pattern;
    case 'wildcard':
      return getCachedRegex(convertWildcardToRegex(pattern))?.test(url) ?? false;
    case 'regex':
      return getCachedRegex(pattern)?.test(url) ?? false;
  }
}

/**
 * A regra vale na aba? `pageUrl` é a URL da página de topo da aba, usada só no escopo por domínio:
 * sem ela, regra de domínio não vale.
 */
export function isRuleApplicableToTab(rule: Pick<Rule, 'scope'>, tabId: number, pageUrl?: string): boolean {
  switch (rule.scope.type) {
    case 'global': return true;
    case 'tab': return rule.scope.tabId === tabId;
    case 'domain': return isPageUrlInDomainScope(pageUrl, rule.scope.pattern);
    default: return false;
  }
}

/** Valor da condição: vazio = qualquer; com `*` = curinga; senão, igual. */
function isConditionValueMatching(actual: string, expected: string): boolean {
  if (expected === '') return true;
  if (!expected.includes('*')) return actual === expected;
  return getCachedRegex(convertWildcardToRegex(expected))?.test(actual) ?? false;
}

/**
 * Todas as condições casam com a lista? Nome sem caixa nos headers (`ignoreCase`); cada condição
 * precisa de pelo menos uma entrada com o nome e o valor pedidos. Condição sem nome é ignorada.
 */
export function isNameValueConditionMatching(
  entries: HeaderEntry[],
  conditions: NameValueCondition[] | undefined,
  ignoreCase: boolean,
): boolean {
  if (!conditions) return true;
  const normalize = (name: string) => (ignoreCase ? name.trim().toLowerCase() : name.trim());
  return conditions.every((condition) => {
    const name = normalize(condition.name);
    if (!name) return true;
    return entries.some((entry) => normalize(entry.name) === name && isConditionValueMatching(entry.value, condition.value));
  });
}

/** Query params da URL como lista nome/valor (URL inválida = nenhum). */
export function getQueryEntries(url: string): HeaderEntry[] {
  try {
    return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

/** Condições de header e query da regra. */
export function isRequestEntryConditionMatching(
  rule: Pick<Rule, 'match'>,
  request: { url: string; headers?: HeaderEntry[] },
): boolean {
  return isNameValueConditionMatching(request.headers ?? [], rule.match.requestHeaders, true)
    && isNameValueConditionMatching(getQueryEntries(request.url), rule.match.queryParams, false);
}

/** A regra casa nesta chamada pelo sorteio? (sem `probability` = sempre) */
export function isProbabilityPassing(rule: Pick<Rule, 'match'>, random: () => number = Math.random): boolean {
  const probability = rule.match.probability;
  if (probability === undefined || probability >= 100) return true;
  return random() * 100 < probability;
}

export interface RequestToMatch {
  url: string;
  method: string;
  tabId: number;
  /** URL da página de topo da aba (escopo por domínio). Ausente = regras de domínio não valem. */
  pageUrl?: string;
  engine: RuleEngine;
  /** Body em texto, para as condições de body (GraphQL, "body contém"). */
  bodyText?: string;
  /** Headers da requisição, para as condições de header. Ausente = nenhum header. */
  headers?: HeaderEntry[];
  /** A regra ainda pode ser aplicada? (limite de chamadas). Ausente = sem limite. */
  isWithinHitLimit?: (rule: Pick<Rule, 'id' | 'updatedAt' | 'match'>) => boolean;
  /** Sorteio da chance de aplicar (0 ≤ n < 1). Ausente = Math.random. */
  random?: () => number;
}

/**
 * Primeira regra ativa (na ordem da lista) que casa com a requisição. O sorteio da chance vem
 * por último: uma regra que não casa por outro motivo não gasta sorteio.
 */
export function findMatchingRule<T extends Pick<Rule, 'id' | 'updatedAt' | 'enabled' | 'engine' | 'scope' | 'match'>>(
  rules: T[],
  request: RequestToMatch,
): T | undefined {
  const method = request.method.toUpperCase();
  return rules.find(
    (rule) =>
      rule.enabled &&
      rule.engine === request.engine &&
      isRuleApplicableToTab(rule, request.tabId, request.pageUrl) &&
      (rule.match.methods.length === 0 || rule.match.methods.includes(method)) &&
      isUrlMatching(request.url, rule.match.url, rule.match.matchType) &&
      isRequestBodyConditionMatching(rule, request) &&
      isRequestEntryConditionMatching(rule, request) &&
      (request.isWithinHitLimit?.(rule) ?? true) &&
      isProbabilityPassing(rule, request.random),
  );
}

/**
 * Padrão de URL do CDP (`Fetch.enable`) só aceita `*` e `?`. Serve como pré-filtro
 * para não pausar toda requisição da aba; o casamento exato é refeito em findMatchingRule.
 */
export function convertRuleToCdpUrlPattern(rule: Rule): string {
  const url = rule.match.url;
  switch (rule.match.matchType) {
    case 'contains':
      return `*${url.replace(/[*?\\]/g, (c) => '\\' + c)}*`;
    case 'startsWith':
      return `${url.replace(/[*?\\]/g, (c) => '\\' + c)}*`;
    case 'equals':
      return url.replace(/[*?\\]/g, (c) => '\\' + c);
    case 'wildcard':
      return url;
    case 'regex':
      return '*';
  }
}
