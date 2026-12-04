import { describe, expect, it } from 'vitest';
import { convertRuleToCdpUrlPattern, findMatchingRule, isUrlMatching } from '../src/shared/match';
import { createEmptyRule } from '../src/shared/storage';

describe('isUrlMatching', () => {
  const url = 'https://api.exemplo.com/v1/usuarios?page=1';
  it.each([
    ['contains', '/v1/usuarios', true],
    ['contains', '/v2/', false],
    ['equals', url, true],
    ['equals', 'https://api.exemplo.com/v1/usuarios', false],
    ['wildcard', 'https://*.exemplo.com/v1/*', true],
    ['wildcard', 'https://*.exemplo.com/v2/*', false],
    ['regex', 'usuarios\\?page=\\d+$', true],
    ['regex', '([', false],
  ] as const)('%s %s → %s', (type, pattern, expected) => {
    expect(isUrlMatching(url, pattern, type)).toBe(expected);
  });
});

describe('findMatchingRule', () => {
  const base = { url: 'https://x.com/api/a', method: 'GET', tabId: 7, engine: 'page' as const };

  it('respeita escopo de aba, motor, método e ordem', () => {
    const tabRule = createEmptyRule({ name: 'aba', scope: { type: 'tab', tabId: 9 }, match: { url: '/api', matchType: 'contains', methods: [] } });
    const postRule = createEmptyRule({ name: 'post', match: { url: '/api', matchType: 'contains', methods: ['POST'] } });
    const cdpRule = createEmptyRule({ name: 'cdp', engine: 'cdp', match: { url: '/api', matchType: 'contains', methods: [] } });
    const off = createEmptyRule({ name: 'off', enabled: false, match: { url: '/api', matchType: 'contains', methods: [] } });
    const first = createEmptyRule({ name: 'first', match: { url: '/api', matchType: 'contains', methods: ['GET'] } });
    const second = createEmptyRule({ name: 'second', match: { url: '/api', matchType: 'contains', methods: [] } });
    const rules = [tabRule, postRule, cdpRule, off, first, second];

    expect(findMatchingRule(rules, base)?.name).toBe('first');
    expect(findMatchingRule(rules, { ...base, tabId: 9 })?.name).toBe('aba');
    expect(findMatchingRule(rules, { ...base, method: 'post' })?.name).toBe('post');
    expect(findMatchingRule(rules, { ...base, engine: 'cdp' })?.name).toBe('cdp');
  });
});

describe('convertRuleToCdpUrlPattern', () => {
  it('gera pré-filtro compatível com o CDP', () => {
    const rule = (url: string, matchType: 'contains' | 'equals' | 'wildcard' | 'regex') =>
      createEmptyRule({ match: { url, matchType, methods: [] } });
    expect(convertRuleToCdpUrlPattern(rule('/api?x', 'contains'))).toBe('*/api\\?x*');
    expect(convertRuleToCdpUrlPattern(rule('https://x.com/*', 'wildcard'))).toBe('https://x.com/*');
    expect(convertRuleToCdpUrlPattern(rule('^a.*', 'regex'))).toBe('*');
  });
});
