import { isRequestBodyConditionMatching } from './request-transform';
import type { Rule, RuleEngine, UrlMatchType } from './types';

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
    case 'equals':
      return url === pattern;
    case 'wildcard':
      return getCachedRegex(convertWildcardToRegex(pattern))?.test(url) ?? false;
    case 'regex':
      return getCachedRegex(pattern)?.test(url) ?? false;
  }
}

export function isRuleApplicableToTab(rule: Pick<Rule, 'scope'>, tabId: number): boolean {
  return rule.scope.type === 'global' || rule.scope.tabId === tabId;
}

export interface RequestToMatch {
  url: string;
  method: string;
  tabId: number;
  engine: RuleEngine;
  /** Body em texto, para as condições de body (GraphQL, "body contém"). */
  bodyText?: string;
  /** A regra ainda pode ser aplicada? (limite de chamadas). Ausente = sem limite. */
  isWithinHitLimit?: (rule: Pick<Rule, 'id' | 'updatedAt' | 'match'>) => boolean;
}

/** Primeira regra ativa (na ordem da lista) que casa com a requisição. */
export function findMatchingRule<T extends Pick<Rule, 'id' | 'updatedAt' | 'enabled' | 'engine' | 'scope' | 'match'>>(
  rules: T[],
  request: RequestToMatch,
): T | undefined {
  const method = request.method.toUpperCase();
  return rules.find(
    (rule) =>
      rule.enabled &&
      rule.engine === request.engine &&
      isRuleApplicableToTab(rule, request.tabId) &&
      (rule.match.methods.length === 0 || rule.match.methods.includes(method)) &&
      isUrlMatching(request.url, rule.match.url, rule.match.matchType) &&
      isRequestBodyConditionMatching(rule, request) &&
      (request.isWithinHitLimit?.(rule) ?? true),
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
    case 'equals':
      return url.replace(/[*?\\]/g, (c) => '\\' + c);
    case 'wildcard':
      return url;
    case 'regex':
      return '*';
  }
}
