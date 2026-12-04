import { describe, expect, it } from 'vitest';
import { applyBodyAction, buildMockBody, mergeResponseHeaders, parseJsonPath } from '../src/shared/body-transform';
import { createEmptyRule } from '../src/shared/storage';

describe('parseJsonPath', () => {
  it('aceita ponto, colchetes e prefixo $', () => {
    expect(parseJsonPath('$.data.items[0].preco')).toEqual(['data', 'items', '0', 'preco']);
    expect(parseJsonPath("a['b c'].d")).toEqual(['a', 'b c', 'd']);
    expect(parseJsonPath('$')).toEqual([]);
  });
});

describe('applyBodyAction', () => {
  const body = JSON.stringify({ data: { items: [{ preco: 10 }, { preco: 20 }], ativo: false } });

  it('jsonPatch: define valores tipados, cria caminhos e remove', () => {
    const result = JSON.parse(applyBodyAction(body, {
      type: 'jsonPatch',
      operations: [
        { op: 'set', path: 'data.items[0].preco', value: '99.9' },
        { op: 'set', path: 'data.ativo', value: 'true' },
        { op: 'set', path: 'data.nome', value: 'texto sem aspas' },
        { op: 'set', path: 'novo.lista[1]', value: '{"a":1}' },
        { op: 'remove', path: 'data.items[1]' },
      ],
    }));
    expect(result).toEqual({
      data: { items: [{ preco: 99.9 }], ativo: true, nome: 'texto sem aspas' },
      novo: { lista: [null, { a: 1 }] },
    });
  });

  it('jsonPatch na raiz troca o JSON inteiro', () => {
    expect(applyBodyAction(body, { type: 'jsonPatch', operations: [{ op: 'set', path: '$', value: '[1,2]' }] })).toBe('[1,2]');
  });

  it('jsonPatch ignora linha com caminho vazio (não apaga o body)', () => {
    const result = applyBodyAction(body, {
      type: 'jsonPatch',
      operations: [{ op: 'set', path: 'price', value: '1' }, { op: 'set', path: '', value: '' }],
    });
    expect(JSON.parse(result).price).toBe(1);
    expect(JSON.parse(result).user).toBeUndefined();
    expect(JSON.parse(result).data.items).toHaveLength(2);
  });

  it('jsonPatch lança erro se o body não é JSON', () => {
    expect(() => applyBodyAction('<html>', { type: 'jsonPatch', operations: [] })).toThrow();
  });

  it('regex e replace', () => {
    expect(applyBodyAction('a1 b2', { type: 'regex', pattern: '(\\w)(\\d)', flags: 'g', replacement: '$2$1' })).toBe('1a 2b');
    expect(applyBodyAction('x', { type: 'replace', content: 'y' })).toBe('y');
    expect(applyBodyAction('x', { type: 'none' })).toBe('x');
  });

  it('mock com jsonPatch parte de {}', () => {
    expect(buildMockBody({ type: 'jsonPatch', operations: [{ op: 'set', path: 'ok', value: 'true' }] })).toBe('{"ok":true}');
  });
});

describe('mergeResponseHeaders', () => {
  it('remove content-length/encoding quando o body muda e aplica os da regra', () => {
    const rule = createEmptyRule({ response: { headers: [{ name: 'X-Novo', value: '1' }, { name: 'cache-control', value: 'no-store' }], body: { type: 'replace', content: '' } } });
    const merged = mergeResponseHeaders(
      [{ name: 'Content-Length', value: '10' }, { name: 'Content-Encoding', value: 'gzip' }, { name: 'Cache-Control', value: 'max-age=60' }, { name: 'ETag', value: 'a' }],
      rule,
      { bodyChanged: true },
    );
    expect(merged).toEqual([{ name: 'ETag', value: 'a' }, { name: 'X-Novo', value: '1' }, { name: 'cache-control', value: 'no-store' }]);
  });

  it('mock ganha content-type e CORS (origem quando há credenciais)', () => {
    const rule = createEmptyRule({ mode: 'mock' });
    expect(mergeResponseHeaders([], rule, { bodyChanged: true, finalBody: '{"a":1}', requestOrigin: 'https://app.com' })).toEqual([
      { name: 'Content-Type', value: 'application/json; charset=utf-8' },
      { name: 'Access-Control-Allow-Origin', value: 'https://app.com' },
      { name: 'Access-Control-Allow-Credentials', value: 'true' },
    ]);
  });
});
