import { describe, expect, it } from 'vitest';
import { buildPageRulesPayload, convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { convertImportedDataToRule } from '../src/shared/rule-validation';
import { DEFAULT_LISTEN_STATE, createEmptyRule } from '../src/shared/storage';

const validRule = {
  name: 'preço',
  enabled: true,
  scope: { type: 'global' },
  engine: 'page',
  match: { url: '/api/data', matchType: 'contains', methods: ['get'] },
  mode: 'modify',
  response: { headers: [{ name: 'x-a', value: '1' }], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '5' }] } },
  delayMs: 0,
  curl: { url: 'https://a.test/api/data', method: 'GET', headers: [{ name: 'Cookie', value: 'sessao=segredo' }] },
};

describe('convertImportedDataToRule', () => {
  it('aceita uma regra completa, com id novo e métodos em maiúsculas', () => {
    const rule = convertImportedDataToRule({ ...validRule, id: 'id-antigo' });
    expect(rule).toBeDefined();
    expect(rule!.id).not.toBe('id-antigo');
    expect(rule!.match.methods).toEqual(['GET']);
    expect(rule!.curl?.headers[0].value).toBe('sessao=segredo');
  });

  it('preenche campos opcionais ausentes (methods, headers, body, delay)', () => {
    const rule = convertImportedDataToRule({ name: 'x', match: { url: '/a' }, response: {} });
    expect(rule).toMatchObject({ match: { methods: [], matchType: 'contains' }, response: { headers: [], body: { type: 'none' } }, delayMs: 0 });
  });

  it.each([
    ['sem match', { ...validRule, match: undefined }],
    ['methods não é lista', { ...validRule, match: { url: '/a', methods: 'GET' } }],
    ['headers malformados', { ...validRule, response: { headers: [{ name: 1 }], body: { type: 'none' } } }],
    ['body de tipo desconhecido', { ...validRule, response: { headers: [], body: { type: 'xpto' } } }],
    ['status fora de 100–599', { ...validRule, response: { status: 1000, headers: [], body: { type: 'none' } } }],
    ['regex inválida', { ...validRule, match: { url: '(', matchType: 'regex', methods: [] } }],
    ['motor desconhecido', { ...validRule, engine: 'xhr' }],
  ])('rejeita regra %s', (_label, data) => {
    expect(convertImportedDataToRule(data)).toBeUndefined();
  });

  it('regra de aba chega desligada e desvinculada', () => {
    const rule = convertImportedDataToRule({ ...validRule, scope: { type: 'tab', tabId: 42, tabTitle: 'Loja' } });
    expect(rule).toMatchObject({ enabled: false, scope: { type: 'tab', tabId: -1, tabTitle: 'Loja' } });
  });
});

describe('payload do motor página', () => {
  it('não leva o cURL (Cookie/Authorization) para o mundo da página', () => {
    const rule = createEmptyRule({ match: { url: '/a', matchType: 'contains', methods: [] }, curl: validRule.curl });
    const payload = buildPageRulesPayload(1, [rule], { enabled: true }, DEFAULT_LISTEN_STATE);
    expect(payload.rules).toHaveLength(1);
    expect(JSON.stringify(payload)).not.toContain('segredo');
    expect(Object.keys(convertRuleToPageEngineRule(rule)).sort()).toEqual(
      ['delayMs', 'enabled', 'engine', 'id', 'match', 'mode', 'name', 'response', 'scope', 'updatedAt'],
    );
  });
});
