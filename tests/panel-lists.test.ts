import { describe, expect, it } from 'vitest';
import { buildHitLogExport } from '../src/shared/hit-log-export';
import { applyGroupStateToRules } from '../src/shared/page-rules';
import {
  getRuleSearchTexts, isGraphqlUrl, isRuleListFilter, isRuleMatchingListFilter, isRuleMatchingSearch,
} from '../src/shared/panel-lists';
import { createEmptyRule } from '../src/shared/storage';
import type { HitLogEntry, Rule } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return createEmptyRule({ name: 'Regra', ...partial });
}

describe('busca funda da lista de regras', () => {
  const rule = makeRule({
    name: 'Checkout',
    match: {
      url: '/api/pedido', matchType: 'contains', methods: [], graphqlOperation: 'GetCart',
      requestHeaders: [{ name: 'X-Tenant', value: 'loja-azul' }], queryParams: [{ name: 'pagina', value: '2' }],
    },
    response: {
      headers: [{ name: 'X-Debug', value: 'fluxo-teste' }],
      body: { type: 'replace', content: '{"mensagem":"cartão recusado"}' },
    },
    sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'regex', pattern: 'estoque', flags: 'g', replacement: 'esgotado' }, delayMs: 0 }] },
  });

  it.each([
    ['nome', 'checkout'], ['URL', 'API/PEDIDO'], ['operação GraphQL', 'getcart'], ['header da condição', 'x-tenant'],
    ['valor da condição', 'loja-azul'], ['query param', 'pagina'], ['header da resposta', 'fluxo-teste'],
    ['body substituído', 'cartão recusado'], ['regex da sequência', 'esgotado'],
  ])('acha pelo %s', (_where, text) => {
    expect(isRuleMatchingSearch(rule, text)).toBe(true);
  });

  it('busca vazia passa todas e texto ausente não passa', () => {
    expect(isRuleMatchingSearch(rule, '   ')).toBe(true);
    expect(isRuleMatchingSearch(rule, 'inexistente')).toBe(false);
  });

  it('procura nos campos JSON (caminho e valor) e ignora campos vazios', () => {
    const patch = makeRule({
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'user.plano', value: '"premium"' }, { op: 'remove', path: 'token' }] } },
    });
    expect(isRuleMatchingSearch(patch, 'user.plano')).toBe(true);
    expect(isRuleMatchingSearch(patch, 'premium')).toBe(true);
    expect(getRuleSearchTexts(patch)).not.toContain('');
  });
});

describe('filtros da lista de regras', () => {
  const plain = makeRule();
  const mock = makeRule({ mode: 'mock' });
  const fail = makeRule({ mode: 'fail' });
  const delayed = makeRule({ delayMs: 300 });
  const stepFail = makeRule({ sequence: { loop: false, steps: [{ mode: 'fail', body: { type: 'none' }, delayMs: 2000 }] } });
  const tab = makeRule({ scope: { type: 'tab', tabId: 3 } });
  const off = makeRule({ enabled: false });

  it('reconhece os valores do select', () => {
    expect(isRuleListFilter('mockOrFail')).toBe(true);
    expect(isRuleListFilter('qualquer')).toBe(false);
  });

  it('escopo, mock/falha e atraso (inclusive nos passos da sequência)', () => {
    expect([plain, tab].map((r) => isRuleMatchingListFilter(r, 'global'))).toEqual([true, false]);
    expect([plain, tab].map((r) => isRuleMatchingListFilter(r, 'tab'))).toEqual([false, true]);
    expect([plain, mock, fail, stepFail].map((r) => isRuleMatchingListFilter(r, 'mockOrFail'))).toEqual([false, true, true, true]);
    expect([plain, delayed, stepFail].map((r) => isRuleMatchingListFilter(r, 'delayed'))).toEqual([false, true, true]);
    expect(isRuleMatchingListFilter(off, 'all')).toBe(true);
  });

  it('"só ativas" considera o grupo desligado', () => {
    const inGroupOff = makeRule({ groupId: 'g1' });
    const effective = applyGroupStateToRules([plain, off, inGroupOff], [{ id: 'g1', name: 'G', enabled: false, collapsed: false, createdAt: 1 }]);
    expect(effective.map((r) => isRuleMatchingListFilter(r, 'active'))).toEqual([true, false, false]);
  });
});

describe('escuta: GraphQL pela URL', () => {
  it('casa "graphql" sem diferenciar maiúsculas', () => {
    expect(isGraphqlUrl('https://api.site.com/GraphQL?op=x')).toBe(true);
    expect(isGraphqlUrl('https://api.site.com/v1/graphql')).toBe(true);
    expect(isGraphqlUrl('https://api.site.com/v1/users')).toBe(false);
  });
});

describe('exportar log (JSON)', () => {
  const entries: HitLogEntry[] = [
    { at: 1, tabId: 2, ruleId: 'r1', ruleName: 'A', engine: 'page', method: 'GET', url: 'http://x/a', status: 200 },
    { at: 3, tabId: 2, ruleId: 'r2', ruleName: 'B', engine: 'cdp', method: 'POST', url: 'http://x/b', status: 500, change: { originalStatus: 200 } },
  ];

  it('identifica o formato, a versão e a data, com as entradas em ordem', () => {
    const data = buildHitLogExport(entries, new Date('2026-12-04T10:00:00Z'));
    expect(data).toEqual({ format: 'webhuttbr-hit-log', version: 1, exportedAt: '2026-12-04T10:00:00.000Z', entries });
  });

  it('não devolve as entradas originais (quem exporta pode alterar a cópia)', () => {
    const data = buildHitLogExport(entries);
    expect(data.entries[1]).not.toBe(entries[1]);
    data.entries[1].change!.originalStatus = 999;
    expect(entries[1].change!.originalStatus).toBe(200);
  });
});
