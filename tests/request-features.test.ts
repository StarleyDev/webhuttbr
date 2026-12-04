import { describe, expect, it } from 'vitest';
import { convertHarToRules, isHarFile } from '../src/shared/har-import';
import { RuleHitCounter } from '../src/shared/hit-counter';
import { findMatchingRule } from '../src/shared/match';
import {
  applyRequestChanges,
  buildRedirectUrl,
  createEmptyRequestChanges,
  getGraphqlOperationNames,
  hasRequestChanges,
} from '../src/shared/request-transform';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import { renderRuleTemplates, renderTemplate } from '../src/shared/template';
import type { Rule } from '../src/shared/types';

const context = {
  url: 'https://loja.test/api/pedido?id=42',
  method: 'POST',
  headers: [{ name: 'X-Tenant', value: 'acme' }],
  bodyText: '{"cliente":{"nome":"Ana"},"itens":[1,2]}',
  hitCount: 3,
};

describe('variáveis {{…}}', () => {
  it('troca dados da requisição, do body e a contagem', () => {
    expect(renderTemplate('{{request.method}} {{request.path}} id={{query.id}} t={{header.x-tenant}}', context))
      .toBe('POST /api/pedido id=42 t=acme');
    expect(renderTemplate('{{body.cliente.nome}} {{body.itens}} #{{hit}}', context)).toBe('Ana [1,2] #3');
  });

  it('gera valores e deixa variável desconhecida intacta', () => {
    expect(renderTemplate('{{uuid}}', context)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    expect(Number(renderTemplate('{{randomInt 5 5}}', context))).toBe(5);
    expect(renderTemplate('<p>{{ user.name }}</p> {{query.falta}}!', context)).toBe('<p>{{ user.name }}</p> !');
  });

  it('só troca nas regras com templatesEnabled', () => {
    const rule = createEmptyRule({ response: { headers: [{ name: 'X-Id', value: '{{query.id}}' }], body: { type: 'replace', content: '{"n":{{hit}}}' } } });
    expect(renderRuleTemplates(rule, context)).toBe(rule);
    const rendered = renderRuleTemplates({ ...rule, templatesEnabled: true }, context);
    expect(rendered.response.headers[0].value).toBe('42');
    expect(rendered.response.body).toEqual({ type: 'replace', content: '{"n":3}' });
    expect(rule.response.headers[0].value).toBe('{{query.id}}');
  });
});

describe('GraphQL e condições de body', () => {
  it('acha a operação por operationName, pela query, em lote e no GET', () => {
    expect(getGraphqlOperationNames('https://a.test/graphql', '{"operationName":"GetProducts","query":"query GetProducts { x }"}')).toEqual(['GetProducts']);
    expect(getGraphqlOperationNames('https://a.test/graphql', '{"query":"mutation AddToCart($id: ID!) { add(id: $id) }"}')).toEqual(['AddToCart']);
    expect(getGraphqlOperationNames('https://a.test/graphql', '[{"operationName":"A"},{"operationName":"B"}]')).toEqual(['A', 'B']);
    expect(getGraphqlOperationNames('https://a.test/graphql?operationName=Me&query=x', undefined)).toEqual(['Me']);
    expect(getGraphqlOperationNames('https://a.test/graphql', 'não é json')).toEqual([]);
  });

  const graphqlRule = (operation: string, extra: Partial<Rule['match']> = {}) => createEmptyRule({
    name: operation,
    match: { url: '/graphql', matchType: 'contains', methods: [], graphqlOperation: operation, ...extra },
  });
  const request = (bodyText?: string) => ({ url: 'https://a.test/graphql', method: 'POST', tabId: 1, engine: 'page' as const, bodyText });

  it('regras no mesmo /graphql casam cada uma a sua operação', () => {
    const rules = [graphqlRule('GetProducts'), graphqlRule('GetCart')];
    expect(findMatchingRule(rules, request('{"operationName":"GetCart"}'))?.name).toBe('GetCart');
    expect(findMatchingRule(rules, request('{"operationName":"Outra"}'))).toBeUndefined();
    expect(findMatchingRule(rules, request(undefined))).toBeUndefined();
  });

  it('"body contém" filtra pelo texto do body', () => {
    const rule = createEmptyRule({ match: { url: '/pay', matchType: 'contains', methods: [], bodyContains: '"tipo":"pix"' } });
    const pay = (bodyText: string) => findMatchingRule([rule], { url: 'https://a.test/pay', method: 'POST', tabId: 1, engine: 'page', bodyText });
    expect(pay('{"tipo":"pix"}')).toBe(rule);
    expect(pay('{"tipo":"cartao"}')).toBeUndefined();
  });
});

describe('limite de chamadas', () => {
  it('depois de N aplicações vale a próxima regra; salvar zera', () => {
    const counter = new RuleHitCounter();
    const failing = createEmptyRule({ name: 'falha', mode: 'fail', match: { url: '/api', matchType: 'contains', methods: [], hitLimit: 2 } });
    const normal = createEmptyRule({ name: 'normal', match: { url: '/api', matchType: 'contains', methods: [] } });
    const pick = (rules: Rule[]) => {
      const rule = findMatchingRule(rules, {
        url: 'https://a.test/api', method: 'GET', tabId: 1, engine: 'page',
        isWithinHitLimit: (r) => counter.isWithinHitLimit(r),
      })!;
      counter.registerHit(rule);
      return rule.name;
    };
    expect([pick([failing, normal]), pick([failing, normal]), pick([failing, normal])]).toEqual(['falha', 'falha', 'normal']);
    const saved = { ...failing, updatedAt: failing.updatedAt + 1 };
    expect(pick([saved, normal])).toBe('falha');
  });

  it('conta separado por escopo (aba) e zera o escopo', () => {
    const counter = new RuleHitCounter();
    const rule = createEmptyRule({ match: { url: '/a', matchType: 'contains', methods: [], hitLimit: 1 } });
    counter.registerHit(rule, '1');
    expect(counter.isWithinHitLimit(rule, '1')).toBe(false);
    expect(counter.isWithinHitLimit(rule, '2')).toBe(true);
    counter.clearScope('1');
    expect(counter.isWithinHitLimit(rule, '1')).toBe(true);
  });
});

describe('alterações da requisição', () => {
  const match = (url: string, matchType: Rule['match']['matchType']): Rule['match'] => ({ url, matchType, methods: [] });

  it('redireciona: URL inteira ou, com regex, só o trecho (com grupos)', () => {
    expect(buildRedirectUrl(match('/api', 'contains'), 'http://localhost:3000/x', 'https://prod.test/api?a=1')).toBe('http://localhost:3000/x');
    expect(buildRedirectUrl(match('^https://prod\\.test', 'regex'), 'http://localhost:3000', 'https://prod.test/api?a=1')).toBe('http://localhost:3000/api?a=1');
    expect(buildRedirectUrl(match('/v1/(\\w+)', 'regex'), '/v2/$1', 'https://a.test/v1/users')).toBe('https://a.test/v2/users');
    expect(buildRedirectUrl(match('/api', 'contains'), '  ', 'https://a.test/api')).toBe('https://a.test/api');
  });

  it('aplica headers (sem caixa), query e body; tira o content-length', () => {
    const changes = {
      ...createEmptyRequestChanges(),
      headers: [{ op: 'set' as const, name: 'authorization', value: 'Bearer novo' }, { op: 'remove' as const, name: 'X-Debug', value: '' }],
      queryParams: [{ op: 'set' as const, name: 'page', value: '2' }, { op: 'remove' as const, name: 'cache', value: '' }],
      body: { type: 'jsonPatch' as const, operations: [{ op: 'set' as const, path: 'qtd', value: '3' }] },
    };
    const result = applyRequestChanges({ match: match('/api', 'contains') }, changes, {
      url: 'https://a.test/api?page=1&cache=0&q=x',
      headers: [{ name: 'Authorization', value: 'Bearer velho' }, { name: 'X-Debug', value: '1' }, { name: 'Content-Length', value: '9' }],
      bodyText: '{"qtd":1}',
    });
    expect(result.url).toBe('https://a.test/api?q=x&page=2');
    expect(result.headers).toEqual([{ name: 'authorization', value: 'Bearer novo' }]);
    expect(result.bodyText).toBe('{"qtd":3}');
  });

  it('bloco vazio não conta como alteração', () => {
    expect(hasRequestChanges(createEmptyRequestChanges())).toBe(false);
    expect(hasRequestChanges({ ...createEmptyRequestChanges(), headers: [{ op: 'set', name: ' ', value: 'x' }] })).toBe(false);
    expect(hasRequestChanges({ ...createEmptyRequestChanges(), redirectUrl: 'http://x.test' })).toBe(true);
  });
});

describe('validação e importação dos campos novos', () => {
  const base = { name: 'r', match: { url: '/api', matchType: 'contains', methods: [] }, response: {} };

  it('importa falha, condições, alterações de requisição e variáveis', () => {
    const rule = convertImportedDataToRule({
      ...base,
      mode: 'fail',
      failureReason: 'timeout',
      templatesEnabled: true,
      match: { ...base.match, graphqlOperation: ' GetCart ', bodyContains: 'pix', hitLimit: 2 },
    });
    expect(rule).toMatchObject({ mode: 'fail', failureReason: 'timeout', templatesEnabled: true, match: { graphqlOperation: 'GetCart', bodyContains: 'pix', hitLimit: 2 } });

    const modify = convertImportedDataToRule({ ...base, request: { redirectUrl: 'http://localhost:1/a', headers: [{ op: 'remove', name: 'Cookie' }] } });
    expect(modify?.request).toEqual({ redirectUrl: 'http://localhost:1/a', headers: [{ op: 'remove', name: 'Cookie', value: '' }], queryParams: [], body: { type: 'none' } });
  });

  it.each([
    ['falha desconhecida', { ...base, mode: 'fail', failureReason: 'explode' }],
    ['limite zero', { ...base, match: { ...base.match, hitLimit: 0 } }],
    ['operação GraphQL com espaço', { ...base, match: { ...base.match, graphqlOperation: 'Get Cart' } }],
    ['redirecionamento sem http', { ...base, request: { redirectUrl: 'localhost:3000' } }],
    ['header de requisição malformado', { ...base, request: { headers: [{ op: 'set', name: 1 }] } }],
  ])('rejeita %s', (_label, data) => {
    expect(convertImportedDataToRule(data)).toBeUndefined();
  });

  it('redirecionamento com variável só é validado na hora', () => {
    const rule = createEmptyRule({ name: 'r', match: { url: '/a', matchType: 'contains', methods: [] }, templatesEnabled: true });
    rule.request = { ...createEmptyRequestChanges(), redirectUrl: '{{header.x-destino}}' };
    expect(getRuleValidationErrors(rule)).toEqual([]);
  });
});

describe('importar HAR', () => {
  const entry = (url: string, extra: Record<string, unknown> = {}, text = '{"ok":true}') => ({
    _resourceType: 'fetch',
    request: { method: 'GET', url, headers: [{ name: ':authority', value: 'a.test' }] },
    response: {
      status: 200, statusText: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }, { name: ':status', value: '200' }, { name: 'content-length', value: '11' }],
      content: { mimeType: 'application/json', text },
    },
    ...extra,
  });

  it('cria um mock por chamada fetch/XHR, mais específicas primeiro, última resposta vale', () => {
    const har = {
      log: {
        entries: [
          entry('https://a.test/api/user'),
          entry('https://a.test/api/user/7'),
          entry('https://a.test/api/user?x=1', {}, '{"ok":"última"}'),
          entry('https://a.test/app.js', { _resourceType: 'script' }),
          entry('https://a.test/api/blocked', { response: { status: 0, content: {} } }),
        ],
      },
    };
    expect(isHarFile(har)).toBe(true);
    const { rules, skippedCount } = convertHarToRules(har, 'grupo-1');
    expect(rules.map((r) => r.match.url)).toEqual(['https://a.test/api/user/7', 'https://a.test/api/user']);
    expect(skippedCount).toBe(3);
    const user = rules[1];
    expect(user).toMatchObject({ mode: 'mock', engine: 'page', groupId: 'grupo-1', response: { status: 200 } });
    expect(user.response.body).toEqual({ type: 'replace', content: '{\n  "ok": "última"\n}' });
    expect(user.response.headers).toEqual([{ name: 'content-type', value: 'application/json' }]);
    expect(rules.every((rule) => getRuleValidationErrors(rule).length === 0)).toBe(true);
  });

  it('decodifica base64 e, sem _resourceType, aceita só JSON', () => {
    const encoded = entry('https://a.test/api/b64', {}, Buffer.from('{"b":1}').toString('base64'));
    (encoded.response.content as Record<string, unknown>).encoding = 'base64';
    const html = entry('https://a.test/page', { _resourceType: undefined });
    html.response.content.mimeType = 'text/html';
    const { rules } = convertHarToRules({ log: { entries: [encoded, html] } }, undefined);
    expect(rules).toHaveLength(1);
    expect(rules[0].response.body).toEqual({ type: 'replace', content: '{\n  "b": 1\n}' });
  });
});
