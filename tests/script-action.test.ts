import { describe, expect, it } from 'vitest';
import { applyBodyAction } from '../src/shared/body-transform';
import { createDefaultBodyAction } from '../src/shared/body-action-switch';
import { convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { applyRequestChanges, hasRequestChanges } from '../src/shared/request-transform';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import {
  buildScriptArguments,
  convertHeaderEntriesToObject,
  convertScriptOutcome,
  convertScriptReturnValue,
  isScriptResponseEnvelope,
  mergeScriptHeaders,
} from '../src/shared/script-action';
import { renderRuleTemplates } from '../src/shared/template';
import type { Rule } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: 'r1', name: 'script', enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '/api', matchType: 'contains', methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'script', code: 'return response.json' } },
    delayMs: 0, createdAt: 1, updatedAt: 1,
    ...partial,
  };
}

describe('código JS: argumentos da função', () => {
  it('monta request e response com headers em minúsculas e o JSON já lido', () => {
    const args = buildScriptArguments({
      request: { url: 'https://x/api', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer a' }], bodyText: '{"q":1}' },
      response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], bodyText: '{"items":[1,2]}' },
      hitCount: 3,
      rule: makeRule(),
    });
    expect(args.request).toEqual({ url: 'https://x/api', method: 'POST', headers: { authorization: 'Bearer a' }, body: '{"q":1}', json: { q: 1 } });
    expect(args.response).toEqual({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"items":[1,2]}', json: { items: [1, 2] } });
    expect(args.context).toEqual({ hit: 3, env: {}, vars: {} });
  });

  it('no mock a resposta vem vazia (body "" e json undefined), com o status da regra', () => {
    const args = buildScriptArguments({
      request: { url: 'u', method: 'GET', headers: [] }, hitCount: 1,
      rule: makeRule({ mode: 'mock', response: { status: 201, headers: [], body: { type: 'script', code: 'x' } } }),
    });
    expect(args.response).toEqual({ status: 201, headers: {}, body: '', json: undefined });
    expect(args.request.body).toBe('');
    expect(args.request.json).toBeUndefined();
  });

  it('body que não é JSON fica com json undefined', () => {
    const args = buildScriptArguments({
      request: { url: 'u', method: 'GET', headers: [] },
      response: { status: 200, headers: [], bodyText: '<html>' }, hitCount: 1, rule: makeRule(),
    });
    expect(args.response.json).toBeUndefined();
  });

  it('variáveis do ambiente e do grupo só com "Usar variáveis" ligado', () => {
    const variables = { groupVariables: [{ name: 'tenant', value: 'acme' }], environmentVariables: [{ name: 'baseUrl', value: 'http://dev' }, { name: ' ', value: 'x' }] };
    const input = { request: { url: 'u', method: 'GET', headers: [] }, hitCount: 2 };
    expect(buildScriptArguments({ ...input, rule: makeRule({ ...variables, templatesEnabled: true }) }).context)
      .toEqual({ hit: 2, env: { baseUrl: 'http://dev' }, vars: { tenant: 'acme' } });
    expect(buildScriptArguments({ ...input, rule: makeRule(variables) }).context).toEqual({ hit: 2, env: {}, vars: {} });
  });

  it('headers repetidos são juntados com vírgula', () => {
    expect(convertHeaderEntriesToObject([{ name: 'Set-Cookie', value: 'a' }, { name: 'set-cookie', value: 'b' }, { name: '', value: 'x' }]))
      .toEqual({ 'set-cookie': 'a, b' });
  });
});

describe('código JS: conversão do retorno', () => {
  it('string vira o body; objeto, array e número viram JSON; undefined mantém', () => {
    expect(convertScriptReturnValue('texto')).toEqual({ body: 'texto' });
    expect(convertScriptReturnValue({ items: [1] })).toEqual({ body: '{"items":[1]}' });
    expect(convertScriptReturnValue([1, 2])).toEqual({ body: '[1,2]' });
    expect(convertScriptReturnValue(42)).toEqual({ body: '42' });
    expect(convertScriptReturnValue(null)).toEqual({ body: 'null' });
    expect(convertScriptReturnValue(undefined)).toEqual({});
  });

  it('{ status, headers, body } troca status e headers também', () => {
    expect(convertScriptReturnValue({ status: 503, headers: { 'Retry-After': 5 }, body: { erro: true } }))
      .toEqual({ status: 503, headers: [{ name: 'Retry-After', value: '5' }], body: '{"erro":true}' });
    expect(convertScriptReturnValue({ status: 404 })).toEqual({ status: 404 });
    expect(convertScriptReturnValue({ headers: [{ name: 'X-A', value: '1' }], body: 'ok' }))
      .toEqual({ headers: [{ name: 'X-A', value: '1' }], body: 'ok' });
  });

  it('objeto com outras chaves além de status/headers/body é só dado', () => {
    expect(isScriptResponseEnvelope({ status: 'ativo', nome: 'x' })).toBe(false);
    expect(isScriptResponseEnvelope({})).toBe(false);
    expect(convertScriptReturnValue({ status: 'ativo', nome: 'x' })).toEqual({ body: '{"status":"ativo","nome":"x"}' });
  });

  it('status fora de 200–599 ou headers malformados são erro', () => {
    expect(() => convertScriptReturnValue({ status: 99 })).toThrow();
    expect(() => convertScriptReturnValue({ status: 200.5 })).toThrow();
    expect(() => convertScriptReturnValue({ status: '200' })).toThrow();
    expect(() => convertScriptReturnValue({ headers: 'x' })).toThrow();
    expect(() => convertScriptReturnValue({ headers: [{ value: 'sem nome' }] })).toThrow();
  });

  it('resultado da sandbox: string, JSON, undefined e erro/tempo esgotado', () => {
    expect(convertScriptOutcome({ ok: true, kind: 'string', text: '{"a":1}' })).toEqual({ body: '{"a":1}' });
    expect(convertScriptOutcome({ ok: true, kind: 'json', text: '{"status":201,"body":"x"}' })).toEqual({ status: 201, body: 'x' });
    expect(convertScriptOutcome({ ok: true, kind: 'undefined' })).toEqual({});
    expect(() => convertScriptOutcome({ ok: false, error: 'TypeError: x is undefined' })).toThrow('TypeError: x is undefined');
    expect(() => convertScriptOutcome({ ok: false, error: 'timeout', isTimeout: true })).toThrow(/2000 ms/);
  });

  it('headers do código ficam por cima dos da resposta', () => {
    expect(mergeScriptHeaders([{ name: 'Content-Type', value: 'text/plain' }, { name: 'X-A', value: '1' }], [{ name: 'content-type', value: 'application/json' }]))
      .toEqual([{ name: 'X-A', value: '1' }, { name: 'content-type', value: 'application/json' }]);
    const headers = [{ name: 'X', value: '1' }];
    expect(mergeScriptHeaders(headers, undefined)).toBe(headers);
  });
});

describe('código JS: regra, validação e motores', () => {
  it('código vazio não salva; código no body da requisição é recusado', () => {
    expect(getRuleValidationErrors(makeRule({ response: { headers: [], body: { type: 'script', code: '  ' } } })).length).toBe(1);
    expect(getRuleValidationErrors(makeRule())).toEqual([]);
    const withRequestScript = makeRule({ request: { redirectUrl: '', headers: [], queryParams: [], body: { type: 'script', code: 'return 1' } } });
    expect(getRuleValidationErrors(withRequestScript).length).toBe(1);
  });

  it('importa a ação script e recusa sem código', () => {
    const data = { name: 'x', match: { url: '/a' }, response: { headers: [], body: { type: 'script', code: 'return 1' } } };
    expect(convertImportedDataToRule(data)?.response.body).toEqual({ type: 'script', code: 'return 1' });
    expect(convertImportedDataToRule({ ...data, response: { headers: [], body: { type: 'script' } } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...data, response: { headers: [], body: { type: 'script', code: '' } } })).toBeUndefined();
  });

  it('o payload do motor página não leva o código (nem nos passos da sequência)', () => {
    const rule = makeRule({
      sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'script', code: 'return "segredo"' }, delayMs: 0 }] },
    });
    const payload = convertRuleToPageEngineRule(rule);
    expect(payload.response.body).toEqual({ type: 'script', code: '' });
    expect(payload.sequence?.steps[0].body).toEqual({ type: 'script', code: '' });
    expect(JSON.stringify(payload)).not.toContain('response.json');
    // A regra original continua com o código.
    expect(rule.response.body).toEqual({ type: 'script', code: 'return response.json' });
  });

  it('applyBodyAction não roda código (só a sandbox); variáveis {{…}} não mexem no código', () => {
    expect(() => applyBodyAction('{}', { type: 'script', code: 'return 1' })).toThrow();
    const rule = makeRule({ templatesEnabled: true, response: { headers: [], body: { type: 'script', code: 'return "{{uuid}}"' } } });
    const rendered = renderRuleTemplates(rule, { url: 'u', method: 'GET', headers: [], hitCount: 1 });
    expect(rendered.response.body).toEqual({ type: 'script', code: 'return "{{uuid}}"' });
  });

  it('script no body da requisição não altera nem conta como alteração', () => {
    const changes = { redirectUrl: '', headers: [], queryParams: [], body: { type: 'script' as const, code: 'return 1' } };
    expect(hasRequestChanges(changes)).toBe(false);
    expect(applyRequestChanges(makeRule(), changes, { url: 'https://x/a', headers: [], bodyText: 'b' }).bodyText).toBeUndefined();
  });

  it('a ação padrão do seletor começa com código vazio', () => {
    expect(createDefaultBodyAction('script')).toEqual({ type: 'script', code: '' });
  });
});
