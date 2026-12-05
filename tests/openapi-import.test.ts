import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  convertOpenApiOperations, convertOpenApiPathToRegex, generateExampleFromSchema, getOpenApiDocumentInfo, getOpenApiGroupName,
  isOpenApiDocument,
} from '../src/shared/importers/openapi';
import { parseYaml, YamlParseError } from '../src/shared/importers/yaml';
import { isUrlMatching } from '../src/shared/match';
import { getRuleValidationErrors } from '../src/shared/rule-validation';
import { renderRuleTemplates } from '../src/shared/template';
import type { Rule } from '../src/shared/types';

const FIXTURES = path.join(__dirname, 'fixtures', 'openapi');
const readFixture = (name: string) => readFileSync(path.join(FIXTURES, name), 'utf8');

const petstore = parseYaml(readFixture('petstore-3.0.yaml'));
const orders = parseYaml(readFixture('orders-3.1.yaml'));
const users = JSON.parse(readFixture('users-swagger-2.0.json')) as unknown;

function convertAll(data: unknown, hostMode: 'server' | 'any' = 'server') {
  const info = getOpenApiDocumentInfo(data);
  return convertOpenApiOperations(data, { operationKeys: info.operations.map((op) => op.key), hostMode, groupName: getOpenApiGroupName(info) });
}

function findRule(rules: Rule[], name: string): Rule {
  const rule = rules.find((r) => r.name === name);
  if (!rule) throw new Error(`regra ${name} não encontrada: ${rules.map((r) => r.name).join(', ')}`);
  return rule;
}

function getBodyJson(rule: Rule): unknown {
  return rule.response.body.type === 'replace' ? JSON.parse(rule.response.body.content) : undefined;
}

// ───────────────────────────── YAML ─────────────────────────────

describe('parseYaml', () => {
  it('lê mapas, listas, listas de mapas, comentários e tipos simples', () => {
    expect(parseYaml([
      '# comentário',
      'nome: Ana  # depois do valor',
      'idade: 30',
      'altura: 1.75',
      'ativo: true',
      'nada: ~',
      'versao: 1.0.0',
      "aspas: 'it''s'",
      'duplas: "a\\tb \\u00e9"',
      'url: http://x.com/a#b',
      'lista:',
      '  - um',
      '  - 2',
      'mesmaColuna:',
      '- a',
      '- b',
      'objetos:',
      '  - id: 1',
      '    nome: x',
      '  - id: 2',
      '    tags: [a, "b c", {k: v}]',
      'vazio: {}',
      'listaVazia: []',
    ].join('\n'))).toEqual({
      nome: 'Ana', idade: 30, altura: 1.75, ativo: true, nada: null, versao: '1.0.0', aspas: "it's", duplas: 'a\tb é',
      url: 'http://x.com/a#b', lista: ['um', 2], mesmaColuna: ['a', 'b'],
      objetos: [{ id: 1, nome: 'x' }, { id: 2, tags: ['a', 'b c', { k: 'v' }] }], vazio: {}, listaVazia: [],
    });
  });

  it('lê blocos | e > com indicadores, textos em várias linhas e flow em várias linhas', () => {
    expect(parseYaml([
      'literal: |',
      '  linha 1',
      '    recuada',
      '',
      '  linha 3',
      'sem: |-',
      '  fim',
      'dobrado: >',
      '  uma',
      '  frase',
      '',
      '  nova',
      'plain: começa aqui',
      '  e continua',
      'quoted: "a',
      '  b"',
      'flow: [1,',
      '  2, 3]',
      'chave "estranha": 1',
      '"200": ok',
    ].join('\n'))).toEqual({
      literal: 'linha 1\n  recuada\n\nlinha 3\n', sem: 'fim', dobrado: 'uma frase\nnova\n', plain: 'começa aqui e continua',
      quoted: 'a b', flow: [1, 2, 3], 'chave "estranha"': 1, '200': 'ok',
    });
  });

  it('âncoras, referências e merge (<<)', () => {
    expect(parseYaml('base: &b\n  a: 1\n  b: 2\nfilho:\n  <<: *b\n  b: 3\nlista: [*b]\n')).toEqual({
      base: { a: 1, b: 2 }, filho: { a: 1, b: 3 }, lista: [{ a: 1, b: 2 }],
    });
  });

  it('JSON também é YAML', () => {
    const json = { a: [1, { b: 'c: d' }], e: null, f: 'x#y' };
    expect(parseYaml(JSON.stringify(json))).toEqual(json);
    expect(parseYaml(JSON.stringify(json, null, 2))).toEqual(json);
  });

  it('lê só o primeiro documento e erros de sintaxe dizem a linha', () => {
    expect(parseYaml('---\na: 1\n---\nb: 2\n')).toEqual({ a: 1 });
    expect(() => parseYaml('a: 1\n  b: 2\n')).toThrow(YamlParseError);
    expect(() => parseYaml('a: [1, 2\n')).toThrow(/linha 1/);
    expect(() => parseYaml('a: *nada\n')).toThrow(/âncora/);
    expect(() => parseYaml('a:\n\t- 1\n')).toThrow(/tab/);
  });
});

// ───────────────────────────── detecção e lista ─────────────────────────────

describe('OpenAPI: detecção e lista de operações', () => {
  it('reconhece OpenAPI 3.0/3.1 e Swagger 2.0, e nada mais', () => {
    expect(isOpenApiDocument(petstore)).toBe(true);
    expect(isOpenApiDocument(orders)).toBe(true);
    expect(isOpenApiDocument(users)).toBe(true);
    expect(isOpenApiDocument({ swagger: '1.2', paths: {} })).toBe(false);
    expect(isOpenApiDocument({ openapi: '3.0.0' })).toBe(false);
    expect(isOpenApiDocument({ log: { entries: [] } })).toBe(false);
  });

  it('lista as operações com tag, método, caminho, operationId e o servidor', () => {
    const info = getOpenApiDocumentInfo(petstore);
    expect(info).toMatchObject({ specVersion: 'OpenAPI 3.0.0', title: 'Swagger Petstore', version: '1.0.0', serverUrl: 'http://petstore.swagger.io/v1' });
    expect(info.operations.map((op) => op.key)).toEqual(['GET /pets', 'POST /pets', 'GET /pets/mine', 'GET /pets/{petId}', 'DELETE /pets/{petId}']);
    expect(info.operations[3]).toMatchObject({ method: 'GET', path: '/pets/{petId}', operationId: 'showPetById', tags: ['pets'] });
    expect(getOpenApiGroupName(info)).toBe('Swagger Petstore v1.0.0');
    expect(getOpenApiDocumentInfo(orders).serverUrl).toBe('https://sa.api.loja.com/v2');
    expect(getOpenApiDocumentInfo(users).serverUrl).toBe('https://api.empresa.com.br/api');
    expect(getOpenApiGroupName({ title: 'Orders API', version: '2024-05' })).toBe('Orders API v2024-05');
  });
});

// ───────────────────────────── padrão de URL ─────────────────────────────

describe('OpenAPI: padrão de URL', () => {
  it('parâmetro de caminho vira um segmento; aceita query e não casa subcaminho', () => {
    const regex = convertOpenApiPathToRegex('/pets/{petId}', { origin: 'http://petstore.swagger.io', basePath: '/v1' });
    expect(regex).toBe('^http://petstore\\.swagger\\.io/v1/pets/[^/?#]+(?:[?#].*)?$');
    expect(isUrlMatching('http://petstore.swagger.io/v1/pets/1', regex, 'regex')).toBe(true);
    expect(isUrlMatching('http://petstore.swagger.io/v1/pets/1?full=1', regex, 'regex')).toBe(true);
    expect(isUrlMatching('http://petstore.swagger.io/v1/pets/1/photos', regex, 'regex')).toBe(false);
    expect(isUrlMatching('http://petstore.swagger.io/v1/pets', regex, 'regex')).toBe(false);
    expect(isUrlMatching('http://outro.com/v1/pets/1', regex, 'regex')).toBe(false);
  });

  it('qualquer host mantém o caminho base', () => {
    const regex = convertOpenApiPathToRegex('/pets/{petId}', { basePath: '/v1' });
    expect(isUrlMatching('http://127.0.0.1:4000/v1/pets/1', regex, 'regex')).toBe(true);
    expect(isUrlMatching('https://staging.loja.com/v1/pets/abc', regex, 'regex')).toBe(true);
    expect(isUrlMatching('https://staging.loja.com/pets/abc', regex, 'regex')).toBe(false);
  });

  it('parâmetro no meio do segmento e caracteres especiais escapados', () => {
    const regex = convertOpenApiPathToRegex('/users/{id}/avatar.png', { basePath: '' });
    expect(isUrlMatching('https://a.com/users/9/avatar.png', regex, 'regex')).toBe(true);
    expect(isUrlMatching('https://a.com/users/9/avatarXpng', regex, 'regex')).toBe(false);
  });
});

// ───────────────────────────── conversão ─────────────────────────────

describe('OpenAPI 3.0 (petstore)', () => {
  const result = convertAll(petstore);

  it('cria um grupo desligado com nome e versão e uma regra mock válida por operação', () => {
    expect(result.format).toBe('openapi');
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({ name: 'Swagger Petstore v1.0.0', enabled: false });
    expect(result.rules).toHaveLength(5);
    for (const rule of result.rules) {
      expect(rule.mode).toBe('mock');
      expect(rule.groupId).toBe(result.groups[0].id);
      expect(rule.match.matchType).toBe('regex');
      expect(rule.request).toBeUndefined();
      expect(getRuleValidationErrors(rule)).toEqual([]);
    }
    expect(result.skipped).toEqual([]);
  });

  it('caminho fixo antes do caminho com parâmetro', () => {
    const names = result.rules.map((r) => r.name);
    expect(names.indexOf('GET /pets/mine')).toBeLessThan(names.indexOf('showPetById'));
  });

  it('body gerado do schema: tipos, formatos com variáveis, enum, sem ciclo', () => {
    const rule = findRule(result.rules, 'showPetById');
    expect(rule.match.methods).toEqual(['GET']);
    expect(rule.response.status).toBe(200);
    expect(rule.response.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }]);
    expect(rule.templatesEnabled).toBe(true);
    expect(getBodyJson(rule)).toEqual({ id: 1, uid: '{{uuid}}', name: 'string', status: 'available', bornAt: '{{date}}', tag: 'string' });
    const rendered = renderRuleTemplates(rule, { url: 'http://x/pets/1', method: 'GET', headers: [], hitCount: 1 });
    const body = JSON.parse(rendered.response.body.type === 'replace' ? rendered.response.body.content : '{}');
    expect(body.uid).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(body.bornAt))).toBe(false);
  });

  it('lista com 2 itens, exemplo pronto do media type, status 201/204 sem body', () => {
    expect(getBodyJson(findRule(result.rules, 'listPets'))).toHaveLength(2);
    const mine = findRule(result.rules, 'GET /pets/mine');
    expect(getBodyJson(mine)).toEqual([{ id: 7, name: 'Rex' }]);
    expect(mine.templatesEnabled).toBeUndefined();
    const create = findRule(result.rules, 'createPets');
    expect(create).toMatchObject({ response: { status: 201, headers: [], body: { type: 'none' } }, match: { methods: ['POST'] } });
    expect(findRule(result.rules, 'deletePet').response).toMatchObject({ status: 204, body: { type: 'none' } });
  });

  it('host do contrato ou qualquer host', () => {
    const server = findRule(result.rules, 'showPetById').match.url;
    expect(isUrlMatching('http://petstore.swagger.io/v1/pets/1', server, 'regex')).toBe(true);
    expect(isUrlMatching('http://localhost:3000/v1/pets/1', server, 'regex')).toBe(false);
    const any = findRule(convertAll(petstore, 'any').rules, 'showPetById').match.url;
    expect(isUrlMatching('http://localhost:3000/v1/pets/1', any, 'regex')).toBe(true);
  });

  it('só as operações escolhidas; nenhuma escolhida = nenhum grupo', () => {
    const partial = convertOpenApiOperations(petstore, { operationKeys: ['GET /pets/{petId}', 'POST /pets'], hostMode: 'any', groupName: 'X' });
    expect(partial.rules.map((r) => r.name).sort()).toEqual(['createPets', 'showPetById']);
    const none = convertOpenApiOperations(petstore, { operationKeys: [], hostMode: 'any', groupName: 'X' });
    expect(none.rules).toEqual([]);
    expect(none.groups).toEqual([]);
  });
});

describe('OpenAPI 3.1 (examples, servidor com variáveis)', () => {
  const result = convertAll(orders);

  it('examples do media type JSON (com $ref) antes do text/plain; 2XX vira 200', () => {
    const rule = findRule(result.rules, 'getOrder');
    expect(rule.response.status).toBe(200);
    expect(rule.response.headers).toEqual([{ name: 'Content-Type', value: 'application/vnd.loja+json' }]);
    expect(getBodyJson(rule)).toEqual({ id: 'o-1', status: 'paid', total: 99.9 });
    expect(isUrlMatching('https://sa.api.loja.com/v2/orders/o-1', rule.match.url, 'regex')).toBe(true);
  });

  it('schema 3.1: tipo em lista, const, minimum, merge do YAML; $ref externo no relatório', () => {
    const rule = findRule(result.rules, 'listOrders');
    const body = getBodyJson(rule) as { items: unknown[]; next: string };
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toEqual({ id: '{{uuid}}', total: 10, status: 'open', paid: true, createdAt: '{{date}}', email: 'user@example.com' });
    expect(body.next).toBe('https://example.com');
    expect(body).not.toHaveProperty('customer');
    expect(result.skipped).toContainEqual({ name: 'listOrders', reason: 'externalRef' });
  });

  it('operação sem 2xx/default entra com 200, sem body, e vai no relatório', () => {
    const rule = findRule(result.rules, 'GET /health');
    expect(rule.response).toMatchObject({ status: 200, body: { type: 'none' } });
    expect(result.skipped).toContainEqual({ name: 'GET /health', reason: 'noSuccessResponse' });
  });

  it('bloco | do YAML vira texto com quebras', () => {
    expect((orders as { info: { description: string } }).info.description).toBe('API de pedidos.\nSegunda linha.\n');
  });
});

describe('Swagger 2.0', () => {
  const result = convertAll(users);

  it('host + basePath + schemes; definitions com ciclo; exemplo do schema', () => {
    const rule = findRule(result.rules, 'listUsers');
    expect(isUrlMatching('https://api.empresa.com.br/api/users', rule.match.url, 'regex')).toBe(true);
    expect(getBodyJson(rule)).toEqual([{ id: 1, name: 'Ana', roles: ['admin', 'admin'] }, { id: 1, name: 'Ana', roles: ['admin', 'admin'] }]);
    expect(rule.templatesEnabled).toBeUndefined();
  });

  it('examples da resposta e produces da operação', () => {
    const create = findRule(result.rules, 'POST /users');
    expect(create.response.status).toBe(201);
    expect(getBodyJson(create)).toEqual({ id: 10, name: 'Nova' });
    const avatar = findRule(result.rules, 'getAvatar');
    expect(avatar.response.headers).toEqual([{ name: 'Content-Type', value: 'image/png' }]);
    expect(isUrlMatching('https://api.empresa.com.br/api/users/3/avatar.png', avatar.match.url, 'regex')).toBe(true);
  });
});

describe('generateExampleFromSchema', () => {
  it('profundidade limitada: lá no fundo só os obrigatórios, e para', () => {
    const deep = { type: 'object', required: ['next'], properties: { next: { $ref: '#/definitions/Node' }, extra: { type: 'string' } } };
    const doc = { definitions: { Node: deep } };
    // O próprio $ref interrompe o ciclo: Node → next (Node de novo) não entra.
    expect(generateExampleFromSchema({ $ref: '#/definitions/Node' }, doc).value).toEqual({ next: null, extra: 'string' });
    let nested: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 12; i++) nested = { type: 'object', properties: { child: nested, optional: { type: 'integer' } }, required: ['child'] };
    const value = JSON.stringify(generateExampleFromSchema(nested, {}).value);
    expect(value.split('child').length - 1).toBeLessThanOrEqual(9);
    expect(value.split('optional').length - 1).toBe(4);
  });

  it('allOf junta, oneOf pega o primeiro não nulo, additionalProperties vira uma chave', () => {
    expect(generateExampleFromSchema({ allOf: [{ type: 'object', properties: { a: { type: 'integer' } } }, { type: 'object', properties: { b: { type: 'boolean' } } }] }, {}).value)
      .toEqual({ a: 1, b: true });
    expect(generateExampleFromSchema({ oneOf: [{ type: 'null' }, { type: 'string', format: 'email' }] }, {}).value).toBe('user@example.com');
    expect(generateExampleFromSchema({ type: 'object', additionalProperties: { type: 'number' } }, {}).value).toEqual({ key: 1.5 });
  });
});
