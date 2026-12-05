import { describe, expect, it } from 'vitest';
import {
  buildApiCollectionsExport, buildRulePartialFromSavedRequest, convertImportedDataToApiCollections, getDefaultSavedRequestName,
  isApiCollectionsExport,
} from '../src/shared/api-collections';
import { REDACTED_VALUE } from '../src/shared/sensitive-data';
import type { ApiCollection, CurlExecutionResult } from '../src/shared/types';

const COLLECTION: ApiCollection = {
  id: 'c1', name: 'Loja',
  requests: [{
    id: 'r1', name: 'Pedido',
    request: { url: 'https://api.loja.com/orders?token=abc', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer xyz' }], body: '{"cpf":"123.456.789-09"}' },
  }],
};

describe('coleções de API', () => {
  it('exporta no formato próprio; com a máscara LGPD, URL, headers e body saem mascarados', () => {
    const plain = buildApiCollectionsExport([COLLECTION], false);
    expect(isApiCollectionsExport(plain)).toBe(true);
    expect(plain.collections[0].requests[0].request).toEqual(COLLECTION.requests[0].request);

    const masked = buildApiCollectionsExport([COLLECTION], true).collections[0].requests[0].request;
    expect(masked.headers[0].value).toBe(REDACTED_VALUE);
    expect(masked.url).not.toContain('abc');
    expect(masked.body).toBe('{"cpf":"123.***.***-09"}');
    // A coleção original não muda.
    expect(COLLECTION.requests[0].request.headers[0].value).toBe('Bearer xyz');
  });

  it('importa com ids novos e confere cada requisição', () => {
    const exported = JSON.parse(JSON.stringify(buildApiCollectionsExport([COLLECTION], false)));
    exported.collections[0].requests.push({ name: 'quebrada', request: { url: 1 } }, { request: { url: 'https://x.com/a', method: 'get' } });
    const { collections, skippedCount } = convertImportedDataToApiCollections(exported);
    expect(skippedCount).toBe(1);
    expect(collections[0].id).not.toBe('c1');
    expect(collections[0].requests.map((r) => r.name)).toEqual(['Pedido', 'GET /a']);
    expect(collections[0].requests[1].request).toEqual({ url: 'https://x.com/a', method: 'GET', headers: [] });
  });

  it('regra a partir da requisição: URL sem query, método e o body da última resposta', () => {
    const result: CurlExecutionResult = {
      ok: true, status: 201, statusText: 'Created', headers: [{ name: 'content-type', value: 'application/json' }], body: '{"id":1}',
      isBinary: false, isTruncated: false, totalBytes: 8, contentType: 'application/json', durationMs: 5,
    };
    const partial = buildRulePartialFromSavedRequest(COLLECTION.requests[0].request, result);
    expect(partial.match).toEqual({ url: 'https://api.loja.com/orders', matchType: 'contains', methods: ['POST'] });
    expect(partial.mode).toBe('modify');
    expect(partial.response?.body).toEqual({ type: 'replace', content: '{\n  "id": 1\n}' });
    expect(partial.curl?.body).toBe('{"cpf":"123.456.789-09"}');
    // Sem resposta (não enviou ainda): só URL e método.
    expect(buildRulePartialFromSavedRequest(COLLECTION.requests[0].request, undefined).response?.body).toEqual({ type: 'none' });
    expect(getDefaultSavedRequestName({ url: 'https://x.com/a/b?c=1', method: 'PUT', headers: [] })).toBe('PUT /a/b');
  });
});
