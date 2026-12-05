import { describe, expect, it } from 'vitest';
import {
  getDomainPatternFromUrl, getWildcardDomainPattern, isDomainPatternValid, isPageUrlInDomainScope, normalizeDomainPattern, parseDomainPattern,
} from '../src/shared/domain-scope';
import { findMatchingRule, isRuleApplicableToTab } from '../src/shared/match';
import { buildPageRulesPayload } from '../src/shared/page-rules';
import { isRuleMatchingListFilter, isRuleMatchingSearch } from '../src/shared/panel-lists';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { DEFAULT_LISTEN_STATE, createEmptyRule } from '../src/shared/storage';
import type { Rule } from '../src/shared/types';

describe('isPageUrlInDomainScope', () => {
  it.each([
    ['https://meusite.com/app', 'meusite.com', true],
    ['https://MEUSITE.com/', 'MeuSite.COM', true],
    ['https://app.meusite.com/x', 'meusite.com', false],
    ['https://app.meusite.com/x', '*.meusite.com', true],
    ['https://a.b.meusite.com/x', '*.meusite.com', true],
    ['https://meusite.com/x', '*.meusite.com', true],
    ['https://outromeusite.com/x', '*.meusite.com', false],
    ['https://meusite.com.evil.io/', '*.meusite.com', false],
    ['https://app-1.meusite.com/', 'app-*.meusite.com', true],
    ['https://web.meusite.com/', 'app-*.meusite.com', false],
    ['http://localhost:3000/', 'localhost:3000', true],
    ['http://localhost:4000/', 'localhost:3000', false],
    ['http://localhost:4000/', 'localhost', true],
    ['http://localhost/', 'localhost:80', true],
    ['https://meusite.com/', 'meusite.com:443', true],
    ['https://meusite.com:8443/', 'meusite.com:443', false],
    ['http://127.0.0.1:8080/a', '127.0.0.1:8080', true],
    ['http://127.0.0.1:8080/a', 'localhost:8080', false],
    ['http://localhost:9/', 'localhost:*', true],
    ['https://qualquer.io/', '*', true],
    // Esquema e caminho colados por engano são ignorados.
    ['https://meusite.com/app', 'https://meusite.com/outra', true],
  ])('%s em %s → %s', (pageUrl, pattern, expected) => {
    expect(isPageUrlInDomainScope(pageUrl, pattern)).toBe(expected);
  });

  it('sem URL, URL sem host ou padrão vazio/inválido = fora do escopo', () => {
    expect(isPageUrlInDomainScope(undefined, 'meusite.com')).toBe(false);
    expect(isPageUrlInDomainScope('about:blank', '*')).toBe(false);
    expect(isPageUrlInDomainScope('não é url', 'meusite.com')).toBe(false);
    expect(isPageUrlInDomainScope('https://meusite.com/', '')).toBe(false);
    expect(isPageUrlInDomainScope('https://meusite.com/', 'meu site.com')).toBe(false);
  });

  it('origem sem caminho (iframe usa a origem do topo) também casa', () => {
    expect(isPageUrlInDomainScope('https://app.meusite.com', '*.meusite.com')).toBe(true);
  });
});

describe('padrão de domínio', () => {
  it('normaliza esquema, caminho, credenciais e caixa', () => {
    expect(normalizeDomainPattern('  HTTPS://user@App.Com:3000/x?y#z ')).toBe('app.com:3000');
  });

  it('separa host e porta', () => {
    expect(parseDomainPattern('localhost:3000')).toEqual({ host: 'localhost', port: '3000' });
    expect(parseDomainPattern('*.a.com')).toEqual({ host: '*.a.com' });
    expect(parseDomainPattern('a.com:*')).toEqual({ host: 'a.com' });
  });

  it.each(['', '   ', 'a..com', '.a.com', 'a.com.', 'a.com:porta', 'meu site.com', 'a.com:123456'])('rejeita "%s"', (pattern) => {
    expect(isDomainPatternValid(pattern)).toBe(false);
  });

  it.each([
    ['api.meusite.com', '*.meusite.com'],
    ['meusite.com', '*.meusite.com'],
    ['www.meusite.com.br', '*.meusite.com.br'],
    ['meusite.com.br', '*.meusite.com.br'],
    ['app.meusite.com:8443', '*.meusite.com'],
    ['localhost:3000', undefined],
    ['127.0.0.1:8080', undefined],
    ['*.meusite.com', undefined],
  ])('curinga sugerido para %s → %s', (host, expected) => {
    expect(getWildcardDomainPattern(host)).toBe(expected);
  });

  it('sugere o host com a porta a partir de uma URL', () => {
    expect(getDomainPatternFromUrl('https://app.meusite.com/api?x=1')).toBe('app.meusite.com');
    expect(getDomainPatternFromUrl('http://localhost:3000/')).toBe('localhost:3000');
    expect(getDomainPatternFromUrl('/api/relativa')).toBe('');
    expect(getDomainPatternFromUrl('chrome://extensions')).toBe('');
    expect(getDomainPatternFromUrl(undefined)).toBe('');
  });
});

function createDomainRule(pattern: string, overrides: Partial<Rule> = {}): Rule {
  return { ...createEmptyRule(), name: 'dom', match: { url: '/api', matchType: 'contains', methods: [] }, scope: { type: 'domain', pattern }, ...overrides };
}

describe('regra de escopo por domínio nos motores', () => {
  it('vale só quando a página de topo casa (a URL da requisição não importa)', () => {
    const rule = createDomainRule('*.meusite.com');
    expect(isRuleApplicableToTab(rule, 1, 'https://app.meusite.com/')).toBe(true);
    expect(isRuleApplicableToTab(rule, 1, 'https://outro.com/')).toBe(false);
    expect(isRuleApplicableToTab(rule, 1)).toBe(false);
    const request = { url: 'https://api.terceiro.io/api', method: 'GET', tabId: 1, engine: 'page' as const };
    expect(findMatchingRule([rule], { ...request, pageUrl: 'https://meusite.com/' })).toBe(rule);
    expect(findMatchingRule([rule], { ...request, pageUrl: 'https://outro.com/' })).toBeUndefined();
  });

  it('payload do motor página inclui só as regras de domínio da página e leva a URL', () => {
    const rules = [createDomainRule('meusite.com', { id: 'a' }), createDomainRule('outro.com', { id: 'b' })];
    const settings = { enabled: true } as Parameters<typeof buildPageRulesPayload>[2];
    const payload = buildPageRulesPayload(3, rules, settings, DEFAULT_LISTEN_STATE, 'https://meusite.com/x');
    expect(payload.rules.map((r) => r.id)).toEqual(['a']);
    expect(payload.pageUrl).toBe('https://meusite.com/x');
    expect(buildPageRulesPayload(3, rules, settings, DEFAULT_LISTEN_STATE).rules).toEqual([]);
  });
});

describe('validação, importação e lista', () => {
  it('padrão vazio ou inválido não salva', () => {
    expect(getRuleValidationErrors(createDomainRule(''))).toHaveLength(1);
    expect(getRuleValidationErrors(createDomainRule('a..b'))).toHaveLength(1);
    expect(getRuleValidationErrors(createDomainRule('*.meusite.com'))).toEqual([]);
  });

  const imported = { name: 'x', match: { url: '/a' }, response: {} };

  it('importa o escopo de domínio normalizado e ativo', () => {
    const rule = convertImportedDataToRule({ ...imported, scope: { type: 'domain', pattern: 'https://App.MeuSite.com/' } });
    expect(rule?.scope).toEqual({ type: 'domain', pattern: 'app.meusite.com' });
    expect(rule?.enabled).toBe(true);
  });

  it.each([
    ['vazio', { type: 'domain', pattern: '' }],
    ['sem padrão', { type: 'domain' }],
    ['padrão não texto', { type: 'domain', pattern: 3 }],
  ])('rejeita domínio %s', (_label, scope) => {
    expect(convertImportedDataToRule({ ...imported, scope })).toBeUndefined();
  });

  it('filtro "Só de domínio" e busca pelo padrão', () => {
    const rule = createDomainRule('*.meusite.com');
    expect(isRuleMatchingListFilter(rule, 'domain')).toBe(true);
    expect(isRuleMatchingListFilter(rule, 'tab')).toBe(false);
    expect(isRuleMatchingListFilter({ ...rule, scope: { type: 'global' } }, 'domain')).toBe(false);
    expect(isRuleMatchingSearch(rule, 'MEUSITE')).toBe(true);
  });
});
