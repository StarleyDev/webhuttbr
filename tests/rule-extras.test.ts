import { describe, expect, it } from 'vitest';
import { switchBodyActionType } from '../src/shared/body-action-switch';
import { buildHitChange, diffLines, dropOldHitBodies, HIT_BODY_LIMIT, HIT_ENTRIES_WITH_BODIES } from '../src/shared/hit-change';
import { findMatchingRule, isNameValueConditionMatching, isProbabilityPassing } from '../src/shared/match';
import { applyGroupStateToRules, convertRuleToPageEngineRule } from '../src/shared/page-rules';
import {
  getRuleModes, getSequenceIndexForHit, isResponseStatusAccepted, isStatusMatchingFilter, parseStatusFilter, resolveRuleForHit,
} from '../src/shared/response-sequence';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import { renderRuleTemplates, renderTemplate } from '../src/shared/template';
import type { BodyAction, HitLogEntry, Rule } from '../src/shared/types';

const baseRequest = { method: 'GET', tabId: 1, engine: 'page' as const };

describe('troca de tipo do body sem perder o que foi digitado', () => {
  it('Substituir → Regex → Substituir mantém os dois textos', () => {
    let action: BodyAction = { type: 'replace', content: '{"a":1}' };
    action = switchBodyActionType('regex', action);
    expect(action).toEqual({ type: 'regex', pattern: '', flags: 'g', replacement: '' });
    if (action.type === 'regex') action.pattern = 'x';
    action = switchBodyActionType('jsonPatch', action);
    action = switchBodyActionType('replace', action);
    expect(action).toEqual({ type: 'replace', content: '{"a":1}' });
    action = switchBodyActionType('regex', action);
    expect(action).toMatchObject({ type: 'regex', pattern: 'x' });
  });

  it('clicar no tipo que já está ativo não apaga nada', () => {
    const action: BodyAction = { type: 'regex', pattern: 'a', flags: 'g', replacement: 'b' };
    expect(switchBodyActionType('regex', action)).toBe(action);
  });
});

describe('condições de header e query', () => {
  it('valor vazio exige só a presença; * é curinga; header sem caixa no nome', () => {
    const headers = [{ name: 'Authorization', value: 'Bearer abc' }, { name: 'X-Tenant', value: 'acme' }];
    expect(isNameValueConditionMatching(headers, [{ name: 'authorization', value: '' }], true)).toBe(true);
    expect(isNameValueConditionMatching(headers, [{ name: 'authorization', value: 'Bearer *' }], true)).toBe(true);
    expect(isNameValueConditionMatching(headers, [{ name: 'x-tenant', value: 'outro' }], true)).toBe(false);
    expect(isNameValueConditionMatching(headers, [{ name: 'x-falta', value: '' }], true)).toBe(false);
    expect(isNameValueConditionMatching(headers, [{ name: '  ', value: 'x' }], true)).toBe(true);
  });

  it('findMatchingRule respeita headers e query (page=2 não casa page=20)', () => {
    const rule = createEmptyRule({
      match: { url: '/api', matchType: 'contains', methods: [], requestHeaders: [{ name: 'x-tenant', value: 'acme' }], queryParams: [{ name: 'page', value: '2' }] },
    });
    const url = 'https://a.com/api?page=2';
    expect(findMatchingRule([rule], { ...baseRequest, url, headers: [{ name: 'X-Tenant', value: 'acme' }] })).toBe(rule);
    expect(findMatchingRule([rule], { ...baseRequest, url: 'https://a.com/api?page=20', headers: [{ name: 'X-Tenant', value: 'acme' }] })).toBeUndefined();
    expect(findMatchingRule([rule], { ...baseRequest, url })).toBeUndefined();
  });
});

describe('chance de aplicar', () => {
  it('sem chance sempre aplica; com 30% depende do sorteio e cai para a próxima regra', () => {
    const chaos = createEmptyRule({ name: 'falha', mode: 'fail', match: { url: '/api', matchType: 'contains', methods: [], probability: 30 } });
    const normal = createEmptyRule({ name: 'normal', match: { url: '/api', matchType: 'contains', methods: [] } });
    expect(isProbabilityPassing(normal)).toBe(true);
    const url = 'https://a.com/api';
    expect(findMatchingRule([chaos, normal], { ...baseRequest, url, random: () => 0.1 })?.name).toBe('falha');
    expect(findMatchingRule([chaos, normal], { ...baseRequest, url, random: () => 0.5 })?.name).toBe('normal');
  });
});

describe('sequência de respostas', () => {
  const rule = createEmptyRule({
    mode: 'mock',
    response: { status: 200, headers: [{ name: 'X-A', value: '1' }], body: { type: 'replace', content: 'primeira' } },
    sequence: {
      loop: false,
      steps: [
        { mode: 'fail', body: { type: 'none' }, delayMs: 10 },
        { mode: 'mock', status: 503, body: { type: 'replace', content: 'terceira' }, delayMs: 0 },
      ],
    },
  });

  it('cada chamada pega a sua resposta; depois do fim repete a última', () => {
    expect(resolveRuleForHit(rule, 1)).toBe(rule);
    expect(resolveRuleForHit(rule, 2)).toMatchObject({ mode: 'fail', failureReason: 'failed', delayMs: 10 });
    expect(resolveRuleForHit(rule, 3).response).toEqual({ status: 503, headers: [{ name: 'X-A', value: '1' }], body: { type: 'replace', content: 'terceira' } });
    expect(getSequenceIndexForHit(rule, 9)).toBe(2);
  });

  it('com loop recomeça da 1ª', () => {
    const looping = { ...rule, sequence: { ...rule.sequence!, loop: true } };
    expect(getSequenceIndexForHit(looping, 4)).toBe(0);
    expect(getSequenceIndexForHit(looping, 5)).toBe(1);
  });

  it('lista os modos usados (o CDP pausa na ida quando algum não é modify)', () => {
    expect(getRuleModes({ ...rule, mode: 'modify' })).toEqual(['modify', 'fail', 'mock']);
  });
});

describe('só alterar quando o servidor responder', () => {
  it('entende números, faixas e famílias', () => {
    expect(parseStatusFilter('500, 502-504, 4xx')).toEqual([{ min: 500, max: 500 }, { min: 502, max: 504 }, { min: 400, max: 499 }]);
    expect(parseStatusFilter('abc')).toBeUndefined();
    expect(parseStatusFilter('504-502')).toBeUndefined();
    expect(isStatusMatchingFilter(503, '500, 502-504')).toBe(true);
    expect(isStatusMatchingFilter(200, '5xx')).toBe(false);
    expect(isStatusMatchingFilter(200, '')).toBe(true);
  });

  it('só vale no modify', () => {
    const modify = createEmptyRule({ response: { headers: [], body: { type: 'none' }, whenStatus: '5xx' } });
    expect(isResponseStatusAccepted(modify, 200)).toBe(false);
    expect(isResponseStatusAccepted(modify, 500)).toBe(true);
    expect(isResponseStatusAccepted({ ...modify, mode: 'mock' }, 200)).toBe(true);
  });
});

describe('variáveis novas', () => {
  const context = { url: 'https://a.com/x', method: 'GET', headers: [], hitCount: 1 };

  it('date com deslocamento, nome e e-mail aleatórios', () => {
    const tomorrow = new Date(renderTemplate('{{date +1d}}', context)).getTime();
    expect(Math.abs(tomorrow - (Date.now() + 86_400_000))).toBeLessThan(5000);
    expect(renderTemplate('{{date +1x}}', context)).toBe('{{date +1x}}');
    expect(renderTemplate('{{randomName}}', context)).toMatch(/^\S+ \S+$/);
    expect(renderTemplate('{{randomEmail}}', context)).toMatch(/^[a-z]+\.[a-z]+\d*@exemplo\.com$/);
  });

  it('vars.* vem do grupo; variável que o grupo não define fica como está', () => {
    const rule = {
      templatesEnabled: true,
      groupVariables: [{ name: 'baseUrl', value: 'http://localhost:3000' }],
      response: { headers: [], body: { type: 'replace' as const, content: '{{vars.baseUrl}}/a {{vars.outra}}' } },
    };
    expect(renderRuleTemplates(rule, context).response.body).toEqual({ type: 'replace', content: 'http://localhost:3000/a {{vars.outra}}' });
  });

  it('o motor recebe as variáveis do grupo; a página só quando a regra usa variáveis', () => {
    const group = { id: 'g', name: 'Dev', enabled: true, collapsed: false, createdAt: 0, variables: [{ name: 'baseUrl', value: 'x' }, { name: ' ', value: 'y' }] };
    const [withVars] = applyGroupStateToRules([createEmptyRule({ groupId: 'g' })], [group]);
    expect(withVars.groupVariables).toEqual([{ name: 'baseUrl', value: 'x' }]);
    expect(convertRuleToPageEngineRule(withVars).groupVariables).toBeUndefined();
    expect(convertRuleToPageEngineRule({ ...withVars, templatesEnabled: true }).groupVariables).toEqual([{ name: 'baseUrl', value: 'x' }]);
  });
});

describe('validação e importação dos campos novos', () => {
  const full: Rule = createEmptyRule({
    name: 'completa',
    match: {
      url: '/api', matchType: 'contains', methods: [],
      requestHeaders: [{ name: 'X-Tenant', value: 'acme' }], queryParams: [{ name: 'page', value: '2' }], probability: 30,
    },
    response: { headers: [], body: { type: 'none' }, whenStatus: '5xx' },
    sequence: { loop: true, steps: [{ mode: 'fail', failureReason: 'timeout', body: { type: 'none' }, delayMs: 0 }] },
  });

  it('regra completa é válida e volta igual da exportação', () => {
    expect(getRuleValidationErrors(full)).toEqual([]);
    const imported = convertImportedDataToRule(JSON.parse(JSON.stringify(full)));
    expect(imported?.match).toEqual(full.match);
    expect(imported?.response.whenStatus).toBe('5xx');
    expect(imported?.sequence).toEqual(full.sequence);
  });

  it('recusa chance, status e passos fora da faixa', () => {
    const invalid: Rule = {
      ...full,
      match: { ...full.match, probability: 100, requestHeaders: [{ name: 'nome inválido', value: '' }] },
      response: { ...full.response, whenStatus: 'abc' },
      sequence: { loop: false, steps: [{ mode: 'mock', status: 700, body: { type: 'none' }, delayMs: -1 }] },
    };
    expect(getRuleValidationErrors(invalid)).toHaveLength(5);
    expect(convertImportedDataToRule({ ...full, sequence: { steps: [{ mode: 'outro' }] } })).toBeUndefined();
  });
});

describe('antes × depois no log', () => {
  it('corta bodies grandes e marca o corte', () => {
    const change = buildHitChange({ originalStatus: 200, originalBody: 'a'.repeat(HIT_BODY_LIMIT + 10), finalBody: 'b' });
    expect(change.originalBody).toHaveLength(HIT_BODY_LIMIT);
    expect(change.isTruncated).toBe(true);
  });

  it('só as entradas mais recentes guardam os bodies', () => {
    const entry = (i: number): HitLogEntry => ({
      at: i, tabId: 1, ruleId: 'r', ruleName: 'r', engine: 'page', method: 'GET', url: 'u', status: 200,
      change: { originalStatus: 200, originalBody: 'a', finalBody: 'b' },
    });
    const entries = dropOldHitBodies(Array.from({ length: HIT_ENTRIES_WITH_BODIES + 2 }, (_, i) => entry(i)));
    expect(entries[0].change).toEqual({ originalStatus: 200 });
    expect(entries.at(-1)!.change?.finalBody).toBe('b');
  });

  it('compara linha a linha', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc')).toEqual([
      { kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'B' }, { kind: 'same', text: 'c' },
    ]);
  });
});

describe('exportar a gravação como HAR', () => {
  it('o HAR exportado volta pelo Importar como mock', async () => {
    const { buildHarFromExchanges } = await import('../src/shared/har-export');
    const { convertHarToRules } = await import('../src/shared/har-import');
    const exchange = {
      id: 'x1', tabId: 1, source: 'page' as const, resourceType: 'fetch', startedAt: Date.now(), durationMs: 12,
      request: { url: 'https://api.exemplo.com/produtos?page=2', method: 'GET', headers: [], hasBody: false },
      response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json' }], mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false },
    };
    const har = buildHarFromExchanges([exchange], new Map([['x1', { id: 'x1', responseBody: '{"itens":[]}' }]]), '1.0.0');
    const { rules } = convertHarToRules(JSON.parse(JSON.stringify(har)), undefined);
    expect(rules).toHaveLength(1);
    expect(rules[0].mode).toBe('mock');
    expect(rules[0].response.body).toMatchObject({ type: 'replace' });
    expect(JSON.stringify(rules[0].response.body)).toContain('itens');
  });
});
