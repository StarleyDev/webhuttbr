import { describe, expect, it } from 'vitest';
import { isRuleMatchingListFilter } from '../src/shared/panel-lists';
import {
  RULE_HISTORY_GROUPING_MS, RULE_HISTORY_MAX_VERSIONS, RULE_TRASH_RETENTION_MS, addRuleVersion, formatRuleForDiff, getRuleChangeFields,
  insertRuleAtPosition, isTrashedRuleExpired, limitRuleHistorySize, removeRulesFromHistory, type RuleHistory,
} from '../src/shared/rule-history';
import { addRuleHitsToUsage, getLocalDayKey, getRuleUsageToday, isRuleNeverHit, removeRulesFromUsage } from '../src/shared/rule-usage';
import { createEmptyRule } from '../src/shared/storage';
import type { Rule } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return createEmptyRule({ id: 'r1', name: 'Regra', updatedAt: 1, ...partial });
}

const T0 = new Date(2026, 11, 4, 10, 0, 0).getTime();

describe('histórico das regras', () => {
  it('guarda a versão anterior e junta salvamentos em menos de 60 s numa versão só', () => {
    const v1 = makeRule({ match: { url: '/a', matchType: 'contains', methods: [] } });
    const v2 = { ...v1, match: { ...v1.match, url: '/ab' } };
    const v3 = { ...v1, match: { ...v1.match, url: '/abc' } };
    const v4 = { ...v1, match: { ...v1.match, url: '/abcd' } };
    let history: RuleHistory = {};
    history = addRuleVersion(history, v1, v2, T0);
    history = addRuleVersion(history, v2, v3, T0 + 30_000); // dentro da janela: fica só a de antes da sequência
    expect(history.r1.map((v) => v.rule.match.url)).toEqual(['/a']);
    history = addRuleVersion(history, v3, v4, T0 + RULE_HISTORY_GROUPING_MS + 1);
    expect(history.r1.map((v) => v.rule.match.url)).toEqual(['/a', '/abc']);
  });

  it('restaurar (isForced) guarda mesmo dentro da janela', () => {
    const v1 = makeRule({ name: 'A' });
    const v2 = { ...v1, name: 'B' };
    let history = addRuleVersion({}, v1, v2, T0);
    history = addRuleVersion(history, v2, v1, T0 + 1000, { isForced: true });
    expect(history.r1.map((v) => v.rule.name)).toEqual(['A', 'B']);
  });

  it('só ligar/desligar ou salvar igual não vira versão', () => {
    const rule = makeRule();
    expect(addRuleVersion({}, rule, { ...rule, enabled: false, updatedAt: 99 }, T0)).toEqual({});
    expect(addRuleVersion({}, rule, { ...rule, updatedAt: 99 }, T0)).toEqual({});
  });

  it(`guarda no máximo ${RULE_HISTORY_MAX_VERSIONS} versões por regra`, () => {
    let history: RuleHistory = {};
    for (let i = 0; i < RULE_HISTORY_MAX_VERSIONS + 5; i++) {
      history = addRuleVersion(history, makeRule({ name: `v${i}` }), makeRule({ name: `v${i + 1}` }), T0 + i * RULE_HISTORY_GROUPING_MS);
    }
    expect(history.r1).toHaveLength(RULE_HISTORY_MAX_VERSIONS);
    expect(history.r1[0].rule.name).toBe('v5');
  });

  it('limite total de tamanho corta as versões mais antigas de todas as regras', () => {
    const big = 'x'.repeat(1000);
    const history: RuleHistory = {
      a: [{ rule: makeRule({ id: 'a', name: big }), replacedAt: 1 }, { rule: makeRule({ id: 'a', name: big }), replacedAt: 3 }],
      b: [{ rule: makeRule({ id: 'b', name: big }), replacedAt: 2 }],
    };
    const limited = limitRuleHistorySize(history, 2 * JSON.stringify(history.a[0]).length + 10);
    expect(limited.a.map((v) => v.replacedAt)).toEqual([3]);
    expect(limited.b.map((v) => v.replacedAt)).toEqual([2]);
    expect(removeRulesFromHistory(limited, ['a'])).toEqual({ b: limited.b });
  });

  it('resume o que mudou entre duas versões, na ordem do editor', () => {
    const before = makeRule();
    const after: Rule = {
      ...before, name: 'Outra', delayMs: 300, updatedAt: 50,
      response: { ...before.response, status: 500, body: { type: 'replace', content: '{}' } },
    };
    expect(getRuleChangeFields(before, after)).toEqual(['name', 'status', 'body', 'delay']);
    expect(getRuleChangeFields(before, { ...before, updatedAt: 99 })).toEqual([]);
  });

  it('JSON da comparação: chaves em ordem e sem a hora de atualização', () => {
    const text = formatRuleForDiff(makeRule({ updatedAt: 123 }));
    expect(text).not.toContain('updatedAt');
    expect(text.split('\n').length).toBeGreaterThan(5);
  });
});

describe('lixeira', () => {
  it('a regra volta para a posição de antes (ou para o fim se a lista encolheu)', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => makeRule({ id }));
    expect(insertRuleAtPosition([a, c], b, 1).map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(insertRuleAtPosition([a], c, 5).map((r) => r.id)).toEqual(['a', 'c']);
    expect(insertRuleAtPosition([a, b], b, 0).map((r) => r.id)).toEqual(['a', 'b']); // já está na lista
  });

  it('vence depois de 7 dias', () => {
    const item = { rule: makeRule(), deletedAt: T0, position: 0 };
    expect(isTrashedRuleExpired(item, T0 + RULE_TRASH_RETENTION_MS - 1)).toBe(false);
    expect(isTrashedRuleExpired(item, T0 + RULE_TRASH_RETENTION_MS)).toBe(true);
  });
});

describe('contador de uso', () => {
  it('soma o lote, conta hoje e total e zera o "hoje" na virada do dia', () => {
    let usage = addRuleHitsToUsage({}, { r1: { count: 3, lastAt: T0 } });
    usage = addRuleHitsToUsage(usage, { r1: { count: 2, lastAt: T0 + 60_000 }, r2: { count: 1, lastAt: T0 } });
    expect(usage.r1).toEqual({ total: 5, today: 5, day: getLocalDayKey(T0), lastAt: T0 + 60_000 });
    const tomorrow = T0 + 24 * 60 * 60 * 1000;
    expect(getRuleUsageToday(usage.r1, tomorrow)).toBe(0);
    usage = addRuleHitsToUsage(usage, { r1: { count: 1, lastAt: tomorrow } });
    expect(usage.r1).toMatchObject({ total: 6, today: 1 });
    expect(removeRulesFromUsage(usage, ['r1'])).toEqual({ r2: usage.r2 });
  });

  it('filtro "Nunca agiram" usa a contagem', () => {
    const usage = addRuleHitsToUsage({}, { usada: { count: 1, lastAt: T0 } });
    expect(isRuleNeverHit(usage, 'usada')).toBe(false);
    expect(isRuleNeverHit(usage, 'nova')).toBe(true);
    expect(isRuleMatchingListFilter(makeRule({ id: 'usada' }), 'neverHit', usage)).toBe(false);
    expect(isRuleMatchingListFilter(makeRule({ id: 'nova' }), 'neverHit', usage)).toBe(true);
  });
});
