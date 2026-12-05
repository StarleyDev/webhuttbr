import { describe, expect, it } from 'vitest';
import { createRuleMatcher, findMatchingRule, type RequestToMatch } from '../src/shared/match';
import { compileDomainScopePattern, isPageUrlInDomainScope, parseScopePageLocation } from '../src/shared/domain-scope';
import type { Rule } from '../src/shared/types';
import { createRandomRequest, createRandomRules, createSeededRandom } from './helpers/random-rules';

/** Limite de chamadas determinístico (depende da regra e de um contador), igual para os dois caminhos. */
function createHitLimit(): RequestToMatch['isWithinHitLimit'] {
  let calls = 0;
  return (rule) => {
    calls++;
    return rule.match.hitLimit === undefined || (calls + rule.updatedAt) % (rule.match.hitLimit + 1) !== 0;
  };
}

/** Resultado de um caminho: o id da regra, nenhuma ou o erro lançado. */
function getOutcome(run: () => Rule | undefined): string {
  try {
    return run()?.id ?? '(nenhuma)';
  } catch {
    return '(erro)';
  }
}

describe('createRuleMatcher: mesmo resultado de findMatchingRule', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('amostra aleatória, semente %i (300 regras × 3.000 requisições)', (seed) => {
    const rules = createRandomRules(seed, 300);
    const matcher = createRuleMatcher(rules);
    const random = createSeededRandom(seed * 1000);
    const originalLimit = createHitLimit();
    const indexedLimit = createHitLimit();
    const originalDraw = createSeededRandom(seed + 77);
    const indexedDraw = createSeededRandom(seed + 77);
    let matched = 0;
    for (let i = 0; i < 3000; i++) {
      const request = createRandomRequest(random);
      const original = findMatchingRule(rules, { ...request, isWithinHitLimit: originalLimit, random: originalDraw });
      const indexed = matcher.findMatchingRule({ ...request, isWithinHitLimit: indexedLimit, random: indexedDraw });
      expect(indexed?.id, JSON.stringify(request)).toBe(original?.id);
      if (original) matched++;
    }
    // A amostra precisa casar de vez em quando para o teste valer alguma coisa.
    expect(matched).toBeGreaterThan(300);
  });

  it('a ordem da lista decide: a primeira regra que casa vence', () => {
    const rules = createRandomRules(11, 50).map((rule, i) => ({
      ...rule, enabled: true, engine: 'page' as const, scope: { type: 'global' as const },
      match: { url: '/api/', matchType: 'contains' as const, methods: [] }, id: `ordem-${i}`,
    }));
    const request: RequestToMatch = { url: 'https://x.com/api/1', method: 'GET', tabId: 1, engine: 'page' };
    expect(createRuleMatcher(rules).findMatchingRule(request)?.id).toBe('ordem-0');
    expect(createRuleMatcher(rules.slice(7)).findMatchingRule(request)?.id).toBe('ordem-7');
  });

  it('isRequestBodyNeeded = false garante que o body não muda o resultado', () => {
    for (const seed of [21, 22, 23, 24]) {
      const rules = createRandomRules(seed, 200);
      const matcher = createRuleMatcher(rules);
      const random = createSeededRandom(seed);
      let skipped = 0;
      for (let i = 0; i < 2000; i++) {
        const request = { ...createRandomRequest(random), random: () => 0 };
        if (matcher.isRequestBodyNeeded(request)) continue;
        skipped++;
        expect(matcher.findMatchingRule({ ...request, bodyText: undefined })?.id).toBe(findMatchingRule(rules, request)?.id);
      }
      expect(skipped).toBeGreaterThan(100);
    }
  });

  it('sem regra com condição de body, o body nunca é necessário', () => {
    const rules = createRandomRules(31, 200).map((rule) => ({ ...rule, match: { ...rule.match, graphqlOperation: undefined, bodyContains: undefined } }));
    const matcher = createRuleMatcher(rules);
    const random = createSeededRandom(31);
    for (let i = 0; i < 500; i++) expect(matcher.isRequestBodyNeeded(createRandomRequest(random))).toBe(false);
  });

  it('condição de body só pede o body quando a regra pode casar pela URL', () => {
    const rule = createRandomRules(1, 1)[0];
    const graphqlRule: Rule = {
      ...rule, enabled: true, engine: 'page', scope: { type: 'global' },
      match: { url: '/graphql', matchType: 'contains', methods: ['POST'], graphqlOperation: 'GetUser' },
    };
    const matcher = createRuleMatcher([graphqlRule]);
    const base = { tabId: 1, engine: 'page' as const };
    expect(matcher.isRequestBodyNeeded({ ...base, url: 'https://x.com/graphql', method: 'post' })).toBe(true);
    expect(matcher.isRequestBodyNeeded({ ...base, url: 'https://x.com/rest', method: 'POST' })).toBe(false);
    expect(matcher.isRequestBodyNeeded({ ...base, url: 'https://x.com/graphql', method: 'GET' })).toBe(false);
    expect(matcher.isRequestBodyNeeded({ ...base, url: 'https://x.com/graphql', method: 'POST', engine: 'cdp' })).toBe(false);
  });

  it('regra malformada: mesmo resultado (ou o mesmo erro) do caminho original', () => {
    const valid = createRandomRules(41, 60).map((rule) => ({ ...rule, enabled: true }));
    const malformed = [
      { ...valid[0], id: 'sem-metodos', match: { ...valid[0].match, methods: undefined } },
      { ...valid[1], id: 'sem-escopo', scope: undefined },
      { ...valid[2], id: 'condicao-numero', match: { ...valid[2].match, requestHeaders: [{ name: 1, value: 2 }] } },
      { ...valid[3], id: 'graphql-numero', match: { ...valid[3].match, graphqlOperation: 5 } },
      { ...valid[4], id: 'sem-match', match: undefined },
    ] as unknown as Rule[];
    const random = createSeededRandom(41);
    for (let position = 0; position <= valid.length; position += 6) {
      for (const bad of malformed) {
        const rules = [...valid.slice(0, position), bad, ...valid.slice(position)];
        const matcher = createRuleMatcher(rules);
        for (let i = 0; i < 100; i++) {
          const request = { ...createRandomRequest(random), random: () => 0 };
          expect(getOutcome(() => matcher.findMatchingRule(request))).toBe(getOutcome(() => findMatchingRule(rules, request)));
        }
      }
    }
  });
});

describe('compileDomainScopePattern: mesmo resultado de isPageUrlInDomainScope', () => {
  it('padrões e páginas variados', () => {
    const patterns = ['app.exemplo.com', '*.exemplo.com', 'localhost:3000', 'localhost', '*', 'outro.net:443', 'https://Outro.net/caminho', 'app-*.exemplo.com', '', 'inválido!', 'EXEMPLO.com:*', 'a.b:80'];
    const pages = [undefined, '', 'https://app.exemplo.com/home', 'http://localhost:3000/', 'https://outro.net/x', 'about:blank', 'https://sub.app.exemplo.com:8443/', 'http://a.b/', 'não é url', 'https://exemplo.com', 'file:///tmp/x.html', 'https://[::1]:3000/'];
    for (const pattern of patterns) {
      const isInScope = compileDomainScopePattern(pattern);
      for (const page of pages) expect(isInScope(parseScopePageLocation(page)), `${pattern} × ${page}`).toBe(isPageUrlInDomainScope(page, pattern));
    }
  });
});
