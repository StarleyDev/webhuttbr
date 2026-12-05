/**
 * Coleções do Postman (v2.1) e do Insomnia (v4): importação a partir de exportações reais (pastas,
 * variáveis, auth, bodies, relatório do que ficou de fora), exportação e ida e volta.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApiCollectionsExport, convertImportedDataToApiCollections } from '../src/shared/api-collections';
import {
  exportInsomniaCollection, exportPostmanCollection, importExternalCollection, importInsomniaExport, importPostmanCollection,
  resolveCollectionRequestVariables,
} from '../src/shared/collection-formats';
import { decodeMultipartBody } from '../src/shared/collection-formats/common';
import { convertExternalImport } from '../src/shared/importers';
import type { ApiCollection, SavedRequest } from '../src/shared/types';

const POSTMAN = JSON.parse(readFileSync(new URL('./fixtures/collections/loja.postman_collection.json', import.meta.url), 'utf8')) as unknown;
const INSOMNIA = JSON.parse(readFileSync(new URL('./fixtures/collections/loja.insomnia.json', import.meta.url), 'utf8')) as unknown;

function findRequest(collection: ApiCollection, name: string): SavedRequest {
  const found = collection.requests.find((saved) => saved.name === name);
  if (!found) throw new Error(`requisição não encontrada: ${name}`);
  return found;
}

const header = (saved: SavedRequest, name: string) => saved.request.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

describe('importar do Postman (v2.1)', () => {
  const { collections, skipped } = importPostmanCollection(POSTMAN);
  const collection = collections[0];

  it('mantém o nome, as pastas e as variáveis da coleção (sem as desligadas)', () => {
    expect(collections).toHaveLength(1);
    expect(collection.name).toBe('Loja API');
    expect(collection.variables).toEqual([{ name: 'apiVersion', value: 'v2' }, { name: 'accessToken', value: 'tok_live_123' }]);
    expect(findRequest(collection, 'Listar produtos').folder).toEqual(['Produtos']);
    expect(findRequest(collection, 'Login').folder).toEqual(['Conta']);
    expect(collection.requests).toHaveLength(8);
  });

  it('variável da coleção vira {{vars.x}}; a de ambiente, {{env.x}}; parâmetro de caminho com valor é trocado', () => {
    const list = findRequest(collection, 'Listar produtos');
    expect(list.request.url).toBe('{{env.baseUrl}}/{{vars.apiVersion}}/products?page=1&size=20');
    expect(header(list, 'Accept')).toBe('application/json');
    expect(header(list, 'X-Debug')).toBeUndefined();
    expect(findRequest(collection, 'Detalhe').request.url).toBe('{{env.baseUrl}}/{{vars.apiVersion}}/products/42');
  });

  it('auth herdada da coleção (Bearer) e da pasta (Basic); noauth e OAuth sem header', () => {
    expect(header(findRequest(collection, 'Listar produtos'), 'Authorization')).toBe('Bearer {{vars.accessToken}}');
    expect(header(findRequest(collection, 'Login'), 'Authorization')).toBe(`Basic ${btoa('ana:s3nha')}`);
    expect(header(findRequest(collection, 'Sem auth'), 'Authorization')).toBeUndefined();
    expect(header(findRequest(collection, 'Pedidos (OAuth)'), 'Authorization')).toBeUndefined();
  });

  it('bodies raw (JSON), GraphQL, urlencoded e form-data (só campos de texto)', () => {
    const create = findRequest(collection, 'Criar produto');
    expect(JSON.parse(create.request.body!)).toEqual({ name: 'Camiseta', price: 59.9 });
    expect(header(create, 'Content-Type')).toBe('application/json');
    const graphql = JSON.parse(findRequest(collection, 'Busca GraphQL').request.body!);
    expect(graphql).toEqual({ query: 'query Produtos($q: String) { products(q: $q) { id name } }', variables: { q: 'camisa' } });
    const login = findRequest(collection, 'Login');
    expect(login.request.body).toBe('user=ana%40exemplo.com&remember=true');
    expect(header(login, 'Content-Type')).toBe('application/x-www-form-urlencoded');
    const avatar = findRequest(collection, 'Avatar');
    expect(decodeMultipartBody(avatar.request.body!, header(avatar, 'Content-Type')!)).toEqual([{ name: 'nome', value: 'Ana' }]);
  });

  it('relatório: scripts, variável dinâmica, arquivo, OAuth e requisição sem URL', () => {
    const reasons = skipped.map((item) => `${item.reason}:${item.name}`);
    expect(reasons).toEqual(expect.arrayContaining([
      'scripts:Loja API', 'scripts:Produtos / Detalhe', 'unsupportedVariable:Produtos / Criar produto', 'formDataFile:Conta / Avatar',
      'unsupportedAuth:Conta / Pedidos (OAuth)', 'invalidRule:Quebrada',
    ]));
    expect(header(findRequest(collection, 'Criar produto'), 'X-Request-Id')).toBe('{{$guid}}');
  });
});

describe('importar do Insomnia (v4)', () => {
  const { collections, skipped } = importInsomniaExport(INSOMNIA);
  const collection = collections[0];

  it('workspace vira coleção; ambiente base e da pasta viram variáveis; pastas na ordem do Insomnia', () => {
    expect(collection.name).toBe('Loja (Insomnia)');
    expect(collection.variables).toEqual([
      { name: 'baseUrl', value: 'https://api.loja.test' }, { name: 'token', value: 'tok_insomnia' }, { name: 'pageSize', value: '20' },
    ]);
    expect(collection.requests.map((saved) => `${saved.folder?.join('/')}:${saved.name}`)).toEqual([
      'Produtos:Listar produtos', 'Produtos:Criar produto', 'Conta:Login', 'Conta:Avatar',
    ]);
  });

  it('{{ _.x }} vira {{vars.x}}, query params entram na URL, auth Bearer/Basic viram header', () => {
    const list = findRequest(collection, 'Listar produtos');
    expect(list.request.url).toBe('{{vars.baseUrl}}/products?page=1');
    expect(header(list, 'Authorization')).toBe('Bearer {{vars.token}}');
    expect(header(findRequest(collection, 'Login'), 'Authorization')).toBe(`Basic ${btoa('ana:s3nha')}`);
    expect(findRequest(collection, 'Login').request.body).toBe('user=ana%40exemplo.com&remember=true');
  });

  it('relatório: sub-ambiente, objeto aninhado, template tag, arquivo, Digest e WebSocket', () => {
    const reasons = skipped.map((item) => `${item.reason}:${item.name}`);
    expect(reasons).toEqual(expect.arrayContaining([
      'subEnvironment:Produção', 'nestedVariable:Base Environment', 'templateTag:Produtos / Criar produto', 'formDataFile:Conta / Avatar',
      'unsupportedAuth:Conta / Avatar', 'unsupportedType:Notificações',
    ]));
  });

  it('a importação geral (botão Importar do topo) também reconhece o Insomnia como coleção', () => {
    const result = convertExternalImport('', INSOMNIA, { getGroupName: (app) => app });
    expect(result?.format).toBe('insomnia');
    expect(result?.rules).toEqual([]);
    expect(result?.collections[0].requests).toHaveLength(4);
  });
});

describe('exportar e ida e volta', () => {
  const original = importPostmanCollection(POSTMAN).collections[0];

  it('Postman → WebHuttBr → Postman → WebHuttBr mantém pastas, variáveis, auth e bodies', () => {
    const exported = exportPostmanCollection(original, { isMaskEnabled: false });
    expect((exported.info as { schema: string }).schema).toContain('v2.1.0');
    // {{env.baseUrl}} vira {{baseUrl}} e não entra nas variáveis da coleção (fica para um ambiente do Postman).
    expect(exported.variable).toEqual([{ key: 'apiVersion', value: 'v2', type: 'string' }, { key: 'accessToken', value: 'tok_live_123', type: 'string' }]);
    const again = importPostmanCollection(JSON.parse(JSON.stringify(exported))).collections[0];
    const summarize = (collection: ApiCollection) => collection.requests.map((saved) => ({
      name: saved.name, folder: saved.folder, method: saved.request.method, url: saved.request.url,
      authorization: header(saved, 'Authorization'), body: saved.request.body?.replace(/----WebHuttBrFormBoundary\w+/g, 'B'),
    }));
    expect(summarize(again)).toEqual(summarize(original));
    expect(again.variables).toEqual(expect.arrayContaining(original.variables!));
  });

  it('Insomnia: exportação v4 reimportada dá o mesmo resultado', () => {
    const exported = exportInsomniaCollection(original, { isMaskEnabled: false });
    expect(exported.__export_format).toBe(4);
    const resources = exported.resources as Array<{ _type: string; name?: string; authentication?: unknown; url?: string }>;
    expect(resources.filter((r) => r._type === 'request_group').map((r) => r.name)).toEqual(['Produtos', 'Conta']);
    expect(resources.find((r) => r.name === 'Listar produtos')).toMatchObject({
      url: '{{ _.baseUrl }}/{{ _.apiVersion }}/products?page=1&size=20', authentication: { type: 'bearer', token: '{{ _.accessToken }}' },
    });
    const again = importInsomniaExport(JSON.parse(JSON.stringify(exported))).collections[0];
    expect(findRequest(again, 'Login').request.body).toBe('user=ana%40exemplo.com&remember=true');
    expect(header(findRequest(again, 'Login'), 'Authorization')).toBe(header(findRequest(original, 'Login'), 'Authorization'));
    expect(findRequest(again, 'Listar produtos').request.url).toBe('{{env.baseUrl}}/{{vars.apiVersion}}/products?page=1&size=20');
  });

  it('com a máscara LGPD, tokens e senhas saem mascarados', () => {
    const exported = JSON.stringify(exportPostmanCollection(original, { isMaskEnabled: true }));
    expect(exported).not.toContain('tok_live_123');
    expect(exported).not.toContain(btoa('ana:s3nha'));
    expect(exported).toContain('••••••');
  });

  it('o formato próprio da aba Coleções guarda pastas e variáveis', () => {
    const exported = JSON.parse(JSON.stringify(buildApiCollectionsExport([original], false)));
    const { collections } = convertImportedDataToApiCollections(exported);
    expect(collections[0].variables).toEqual(original.variables);
    expect(findRequest(collections[0], 'Login').folder).toEqual(['Conta']);
  });
});

describe('variáveis ao Enviar', () => {
  it('troca {{vars.x}} pela coleção e {{env.x}} pelo ambiente ativo; o resto fica', () => {
    const resolved = resolveCollectionRequestVariables(
      { url: '{{env.baseUrl}}/{{vars.apiVersion}}/x?{{vars.nada}}', method: 'GET', headers: [{ name: 'Authorization', value: 'Bearer {{vars.token}}' }], body: '{"v":"{{env.v}}"}' },
      [{ name: 'apiVersion', value: 'v2' }, { name: 'token', value: 'abc' }],
      [{ name: 'baseUrl', value: 'https://api.test' }, { name: 'v', value: '1' }],
    );
    expect(resolved).toEqual({
      url: 'https://api.test/v2/x?{{vars.nada}}', method: 'GET', headers: [{ name: 'Authorization', value: 'Bearer abc' }], body: '{"v":"1"}',
    });
  });

  it('formato desconhecido não é tratado como coleção externa', () => {
    expect(importExternalCollection({ foo: 1 })).toBeUndefined();
    expect(importExternalCollection(POSTMAN)?.format).toBe('postman');
    expect(importExternalCollection(INSOMNIA)?.format).toBe('insomnia');
  });
});
