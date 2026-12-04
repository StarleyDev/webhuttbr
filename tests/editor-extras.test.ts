import { describe, expect, it } from 'vitest';
import { convertRuleToCdpUrlPattern, findMatchingRule, isUrlMatching, isUrlMatchType } from '../src/shared/match';
import { buildRedirectUrl } from '../src/shared/request-transform';
import { convertImportedDataToRule } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import { isJsonTextIgnoringTemplates } from '../src/shared/template';

describe('casamento "Começa com"', () => {
  const url = 'https://api.exemplo.com/v1/usuarios?page=1';

  it.each([
    ['https://api.exemplo.com/v1', true],
    ['https://api.exemplo.com/v1/usuarios?page=1', true],
    ['/v1/usuarios', false],
    ['https://api.exemplo.com/v2', false],
    ['', false],
  ])('%s → %s', (pattern, expected) => {
    expect(isUrlMatching(url, pattern, 'startsWith')).toBe(expected);
  });

  it('não trata * e ? como curinga', () => {
    expect(isUrlMatching('https://x.com/a*b', 'https://x.com/a*', 'startsWith')).toBe(true);
    expect(isUrlMatching('https://x.com/abc', 'https://x.com/a*', 'startsWith')).toBe(false);
  });

  it('padrão do CDP: prefixo escapado + *', () => {
    const rule = createEmptyRule({ match: { url: 'https://x.com/api?q=*', matchType: 'startsWith', methods: [] } });
    expect(convertRuleToCdpUrlPattern(rule)).toBe('https://x.com/api\\?q=\\**');
    const plain = createEmptyRule({ match: { url: 'https://x.com/api/', matchType: 'startsWith', methods: [] } });
    expect(convertRuleToCdpUrlPattern(plain)).toBe('https://x.com/api/*');
  });

  it('findMatchingRule usa o prefixo', () => {
    const rule = createEmptyRule({ match: { url: 'https://x.com/api/', matchType: 'startsWith', methods: [] } });
    const request = { method: 'GET', tabId: 1, engine: 'page' as const };
    expect(findMatchingRule([rule], { ...request, url: 'https://x.com/api/itens' })).toBe(rule);
    expect(findMatchingRule([rule], { ...request, url: 'https://y.com/https://x.com/api/' })).toBeUndefined();
  });

  it('redirect troca só o prefixo e mantém caminho e query', () => {
    const match = { url: 'https://api.site.com', matchType: 'startsWith' as const, methods: [] };
    expect(buildRedirectUrl(match, 'http://localhost:3000', 'https://api.site.com/v1/itens?p=2'))
      .toBe('http://localhost:3000/v1/itens?p=2');
    // URL que não começa com o prefixo (não deveria chegar aqui): destino inteiro, como nos outros tipos.
    expect(buildRedirectUrl(match, 'http://localhost:3000', 'https://outra.com/x')).toBe('http://localhost:3000');
    // Destino vazio = a mesma URL.
    expect(buildRedirectUrl(match, '  ', 'https://api.site.com/v1')).toBe('https://api.site.com/v1');
  });

  it('importação aceita startsWith e recusa tipo desconhecido', () => {
    const base = { name: 'r', response: { headers: [], body: { type: 'none' } } };
    expect(convertImportedDataToRule({ ...base, match: { url: 'https://x.com', matchType: 'startsWith' } })?.match.matchType)
      .toBe('startsWith');
    expect(convertImportedDataToRule({ ...base, match: { url: 'https://x.com', matchType: 'prefix' } })).toBeUndefined();
    expect(isUrlMatchType('startsWith')).toBe(true);
    expect(isUrlMatchType(42)).toBe(false);
  });
});

describe('isJsonTextIgnoringTemplates', () => {
  it.each([
    ['{"id": "{{uuid}}", "n": {{randomInt 1 100}}}', true],
    ['[{{hit}}, {{ hit }}]', true],
    ['{"a": 1}', true],
    ['  [1, 2]  ', true],
    ['{"a": 1,}', false],
    ['{"a": {{uuid}} "b"}', false],
    ['[1, 2', false],
  ])('%s → %s', (text, expected) => {
    expect(isJsonTextIgnoringTemplates(text)).toBe(expected);
  });

  it.each(['', '   ', 'texto puro', '<html></html>', '{{uuid}}', '42'])('sem selo para %j', (text) => {
    expect(isJsonTextIgnoringTemplates(text)).toBeUndefined();
  });
});
