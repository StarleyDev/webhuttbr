import { describe, expect, it } from 'vitest';
import { buildSavedRecording } from '../src/shared/recording-db';
import {
  REPLAY_RESPONSE_SIZE_LIMIT, buildReplayRules, getSuggestedReplayEngine, hasTimestampInBody, type ReplayOptions, type ReplaySource,
} from '../src/shared/replay';
import {
  buildCompareMarkdown, compareCaptures, compareJsonSamples, getCompareRequestKey, isCompareRowVisible, type CompareMarkdownLabels,
} from '../src/shared/capture-compare';
import {
  buildRequestForEnvironment, compareEnvironmentResponses, flattenJsonFields, getEnvironmentVariableNames, getUnresolvedEnvironmentTokens,
} from '../src/shared/environment-compare';
import { findMatchingRule } from '../src/shared/match';
import { resolveRuleForHit } from '../src/shared/response-sequence';
import type { CapturedExchange, CurlExecutionResult, Environment } from '../src/shared/types';

let nextId = 0;
function source(
  method: string, url: string, status: number | undefined, body?: string,
  extra: { requestBody?: string; resourceType?: string; durationMs?: number; headers?: { name: string; value: string }[]; startedAt?: number; truncated?: boolean } = {},
): ReplaySource {
  const id = `e${++nextId}`;
  const exchange: CapturedExchange = {
    id, tabId: 1, source: 'page', resourceType: extra.resourceType ?? 'fetch', startedAt: extra.startedAt ?? nextId,
    durationMs: extra.durationMs,
    request: { url, method, headers: [], hasBody: extra.requestBody !== undefined },
    ...(status !== undefined ? {
      response: {
        status, statusText: '', mimeType: 'application/json', hasBody: body !== undefined, isBinary: false, bodyTruncated: !!extra.truncated,
        headers: extra.headers ?? [{ name: 'Content-Type', value: 'application/json' }, { name: 'Content-Length', value: '10' }, { name: 'Date', value: 'x' }],
      },
    } : { error: 'net::ERR_FAILED' }),
  };
  return { exchange, bodies: { id, requestBody: extra.requestBody, responseBody: body } };
}

const replayOptions: ReplayOptions = {
  groupId: 'g1', engine: 'page', isStrict: false, isBodyMatched: true, isMasked: false,
  getRuleName: (method, url) => `Replay ${method} ${new URL(url).pathname}`,
  getStrictRuleName: (origin) => `Offline ${origin}`,
};

function matches(rule: ReturnType<typeof buildReplayRules>['rules'][number], method: string, url: string, bodyText?: string): boolean {
  return findMatchingRule([rule], { url, method, tabId: 1, engine: rule.engine, headers: [], bodyText }) === rule;
}

describe('replay: gravação → regras de mock', () => {
  it('casa por método + URL exata, guarda status/headers/body e tira headers de transporte', () => {
    const { rules, report } = buildReplayRules([
      source('GET', 'https://api.ex.com/users?page=1', 200, '{"users":[1]}'),
      source('GET', 'https://api.ex.com/users?page=2', 200, '{"users":[2]}'),
    ], replayOptions);
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({
      name: 'Replay GET /users', groupId: 'g1', engine: 'page', mode: 'mock',
      match: { url: 'https://api.ex.com/users?page=1', matchType: 'equals', methods: ['GET'] },
      response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: { type: 'replace', content: '{"users":[1]}' } },
    });
    expect(matches(rules[0], 'GET', 'https://api.ex.com/users?page=2')).toBe(false);
    expect(matches(rules[1], 'GET', 'https://api.ex.com/users?page=2')).toBe(true);
    expect(report).toMatchObject({ replayedCount: 2, requestRuleCount: 2, sequenceRuleCount: 0, origins: ['https://api.ex.com'] });
  });

  it('chamadas repetidas viram sequência na ordem gravada (depois repete a última); iguais não viram sequência', () => {
    const { rules, report } = buildReplayRules([
      source('GET', 'https://api.ex.com/counter', 200, '{"n":1}', { startedAt: 10 }),
      source('GET', 'https://api.ex.com/same', 200, '{"ok":1}', { startedAt: 11 }),
      source('GET', 'https://api.ex.com/counter', 503, '{"n":2}', { startedAt: 12 }),
      source('GET', 'https://api.ex.com/same', 200, '{"ok":1}', { startedAt: 13 }),
    ], replayOptions);
    const counter = rules.find((rule) => rule.match.url.endsWith('/counter'))!;
    const same = rules.find((rule) => rule.match.url.endsWith('/same'))!;
    expect(counter.sequence).toEqual({ loop: false, steps: [{ mode: 'mock', status: 503, body: { type: 'replace', content: '{"n":2}' }, delayMs: 0 }] });
    expect(resolveRuleForHit(counter, 1).response.status).toBe(200);
    expect(resolveRuleForHit(counter, 2).response.status).toBe(503);
    expect(resolveRuleForHit(counter, 5).response.body).toEqual({ type: 'replace', content: '{"n":2}' });
    expect(same.sequence).toBeUndefined();
    expect(report.sequenceRuleCount).toBe(1);
  });

  it('POST com bodies diferentes na mesma URL: uma regra por body (mais específicas antes); sem a opção, sequência', () => {
    const sources = [
      source('POST', 'https://api.ex.com/search', 200, '{"r":"a"}', { requestBody: '{"q":"a"}' }),
      source('POST', 'https://api.ex.com/search', 200, '{"r":"b"}', { requestBody: '{"q":"b"}' }),
      source('GET', 'https://api.ex.com/search', 200, '[]'),
    ];
    const withBody = buildReplayRules(sources, replayOptions).rules;
    expect(withBody.map((rule) => rule.match.bodyContains)).toEqual(['{"q":"a"}', '{"q":"b"}', undefined]);
    expect(matches(withBody[1], 'POST', 'https://api.ex.com/search', '{"q":"b"}')).toBe(true);
    expect(matches(withBody[0], 'POST', 'https://api.ex.com/search', '{"q":"b"}')).toBe(false);
    const withoutBody = buildReplayRules(sources, { ...replayOptions, isBodyMatched: false }).rules;
    expect(withoutBody).toHaveLength(2);
    expect(withoutBody[0].sequence?.steps).toHaveLength(1);
  });

  it('GraphQL: casa pela operação mesmo sem casar pelo body', () => {
    const { rules } = buildReplayRules([
      source('POST', 'https://api.ex.com/graphql', 200, '{"data":{"me":1}}', { requestBody: '{"operationName":"Me","query":"query Me { me }"}' }),
      source('POST', 'https://api.ex.com/graphql', 200, '{"data":{"cart":1}}', { requestBody: '{"operationName":"Cart","query":"query Cart { cart }"}' }),
    ], { ...replayOptions, isBodyMatched: false });
    expect(rules.map((rule) => rule.match.graphqlOperation)).toEqual(['Me', 'Cart']);
  });

  it('modo estrito: uma regra por origem no fim que falha como sem rede; motor página pula documento; CDP inclui', () => {
    const sources = [
      source('GET', 'https://site.ex.com/', 200, '<html></html>', { resourceType: 'document' }),
      source('GET', 'https://api.ex.com/a', 200, '{}'),
    ];
    const page = buildReplayRules(sources, { ...replayOptions, isStrict: true });
    expect(page.report.skippedEngineCount).toBe(1);
    expect(page.rules.map((rule) => rule.mode)).toEqual(['mock', 'fail']);
    expect(page.rules[1]).toMatchObject({
      name: 'Offline https://api.ex.com', mode: 'fail', failureReason: 'offline', match: { url: 'https://api.ex.com/', matchType: 'startsWith', methods: [] },
    });
    expect(matches(page.rules[1], 'GET', 'https://api.ex.com/nao-gravado')).toBe(true);
    expect(matches(page.rules[1], 'GET', 'https://api.ex.com.evil.com/x')).toBe(false);
    const cdp = buildReplayRules(sources, { ...replayOptions, engine: 'cdp', isStrict: true });
    expect(cdp.rules.map((rule) => `${rule.engine}:${rule.mode}`)).toEqual(['cdp:mock', 'cdp:mock', 'cdp:fail', 'cdp:fail']);
    expect(getSuggestedReplayEngine(sources)).toBe('cdp');
    expect(getSuggestedReplayEngine([sources[1]])).toBe('page');
  });

  it('pula stream, sem resposta, binário sem body e grandes demais; conta cortados e datas; 204 vira body vazio', () => {
    const stream = source('GET', 'wss://api.ex.com/ws', 101);
    const streamInHttp = source('GET', 'https://api.ex.com/sse', 200);
    streamInHttp.exchange.stream = { protocol: 'sse', messageCount: 1, state: 'open' } as unknown as CapturedExchange['stream'];
    const binary = source('GET', 'https://api.ex.com/logo.png', 200);
    binary.exchange.response!.isBinary = true;
    const { rules, report } = buildReplayRules([
      stream, streamInHttp, binary,
      source('GET', 'https://api.ex.com/fail', undefined),
      source('GET', 'https://api.ex.com/big', 200, 'x'.repeat(REPLAY_RESPONSE_SIZE_LIMIT + 1)),
      source('GET', 'https://api.ex.com/cut', 200, '{"a":', { truncated: true }),
      source('GET', 'https://api.ex.com/now', 200, '{"at":"2026-12-05T10:00:00Z"}'),
      source('DELETE', 'https://api.ex.com/item/1', 204),
    ], replayOptions);
    expect(report).toMatchObject({
      skippedStreamCount: 1, skippedNoResponseCount: 1, skippedBinaryCount: 1, skippedLargeCount: 1, truncatedCount: 1, timestampResponseCount: 1,
    });
    expect(rules.map((rule) => rule.match.url.split('/').pop())).toEqual(['cut', 'now', '1']);
    expect(rules[2].response).toMatchObject({ status: 204, body: { type: 'replace', content: '' } });
  });

  it('máscara LGPD nos bodies e headers guardados; base64 de Protobuf vira arquivo', () => {
    const masked = buildReplayRules([
      source('GET', 'https://api.ex.com/me', 200, '{"cpf":"123.456.789-09"}', { headers: [{ name: 'Authorization', value: 'Bearer abc' }] }),
    ], { ...replayOptions, isMasked: true });
    expect(JSON.stringify(masked.rules[0].response)).not.toContain('456.789');
    expect(JSON.stringify(masked.rules[0].response)).not.toContain('abc');
    const proto = source('POST', 'https://api.ex.com/grpc/Svc/Get', 200);
    proto.bodies = { id: proto.exchange.id, responseBodyBase64: 'AAAA' };
    proto.exchange.response!.mimeType = 'application/grpc-web+proto';
    const { rules } = buildReplayRules([proto], replayOptions);
    expect(rules[0].response.body).toEqual({ type: 'file', name: 'replay.bin', mimeType: 'application/grpc-web+proto', dataBase64: 'AAAA' });
  });

  it('datas no body: ISO e epoch em milissegundos', () => {
    expect(hasTimestampInBody('{"at":"2026-01-02T03:04"}')).toBe(true);
    expect(hasTimestampInBody('{"at":1733400000000}')).toBe(true);
    expect(hasTimestampInBody('{"id":12345}')).toBe(false);
  });

  it('gravação salva: contagem, tamanho dos bodies e origens na ordem', () => {
    const recording = buildSavedRecording('ontem', [
      source('GET', 'https://b.ex.com/x', 200, '12345'), source('GET', 'https://a.ex.com/y', 200, '1'), source('GET', 'https://b.ex.com/z', 200),
    ], 42);
    expect(recording).toMatchObject({ name: 'ontem', createdAt: 42, exchangeCount: 3, totalBodySize: 6, origins: ['https://b.ex.com', 'https://a.ex.com'] });
  });
});

describe('comparar capturas', () => {
  it('chave: método + URL com ids generalizados e sem query', () => {
    expect(getCompareRequestKey('get', 'https://api.ex.com/users/42/orders/9f1c2a3b4d5e6f70?x=1').key)
      .toBe('GET https://api.ex.com/users/:id/orders/:id');
  });

  it('só em A, só em B, status, tempo, formato do JSON e headers relevantes', () => {
    const a = [
      source('GET', 'https://api.ex.com/users/1', 200, '{"id":1,"name":"Ana","tags":["a"]}', { durationMs: 100 }),
      source('GET', 'https://api.ex.com/status', 200, '{}', { durationMs: 50 }),
      source('GET', 'https://api.ex.com/only-a', 200, '{}'),
      source('GET', 'https://api.ex.com/cache', 200, '{}', { headers: [{ name: 'Cache-Control', value: 'max-age=60' }, { name: 'Date', value: '1' }] }),
      source('GET', 'https://api.ex.com/equal', 200, '{"a":1}', { durationMs: 10 }),
    ];
    const b = [
      source('GET', 'https://api.ex.com/users/2', 200, '{"id":"2","tags":["b"],"novo":true}', { durationMs: 900 }),
      source('GET', 'https://api.ex.com/status', 500, '{}', { durationMs: 60 }),
      source('GET', 'https://api.ex.com/only-b', 200, '{}'),
      source('GET', 'https://api.ex.com/cache', 200, '{}', { headers: [{ name: 'cache-control', value: 'no-store' }, { name: 'Date', value: '2' }] }),
      source('GET', 'https://api.ex.com/equal', 200, '{"a":2}', { durationMs: 20 }),
    ];
    const { rows, counts } = compareCaptures(a, b);
    expect(counts).toEqual({ onlyA: 1, onlyB: 1, changed: 3, same: 1 });
    const byPath = Object.fromEntries(rows.map((row) => [new URL(row.urlPattern).pathname, row]));
    expect(byPath['/users/:id']).toMatchObject({ kind: 'changed', changes: ['duration', 'shape'], durationChange: 'slower' });
    expect(byPath['/users/:id'].shapeDiffs.map((diff) => `${diff.kind}:${diff.path}`)).toEqual(['typeChanged:id', 'missing:name', 'added:novo']);
    expect(byPath['/status']).toMatchObject({ kind: 'changed', changes: ['status'], a: { statuses: [200] }, b: { statuses: [500] } });
    expect(byPath['/cache'].headerDiffs).toEqual([{ name: 'cache-control', a: 'max-age=60', b: 'no-store' }]);
    expect(byPath['/equal'].kind).toBe('same');
    expect(rows.map((row) => row.kind).slice(-1)).toEqual(['onlyB']);
    expect(rows.filter((row) => isCompareRowVisible(row, 'differences', ''))).toHaveLength(5);
    expect(rows.filter((row) => isCompareRowVisible(row, 'onlyA', ''))).toHaveLength(1);
    expect(rows.filter((row) => isCompareRowVisible(row, 'all', 'STATUS'))).toHaveLength(1);
  });

  it('formato: campo opcional em A (falta numa amostra) não acusa diferença', () => {
    expect(compareJsonSamples([{ a: 1, b: 1 }, { a: 2 }], [{ a: 3 }])).toEqual([]);
    expect(compareJsonSamples([], [{ a: 3 }])).toEqual([]);
  });

  it('Markdown: tabela com resumo, lados, detalhes e pipes escapados', () => {
    const { rows } = compareCaptures(
      [source('GET', 'https://api.ex.com/a', 200, '{"x":1}', { durationMs: 10 })],
      [source('GET', 'https://api.ex.com/a', 404, '{"x":"1"}', { durationMs: 12 })],
    );
    const labels: CompareMarkdownLabels = {
      title: 'Comparação', summary: '1 diferente', request: 'Requisição', change: 'Mudança', details: 'Detalhes', rootPath: '(raiz)', none: 'nada',
      kindLabels: { onlyA: 'só A', onlyB: 'só B', changed: 'mudou', same: 'igual' },
      changeLabels: { status: 'status', duration: 'tempo', shape: 'formato', headers: 'headers' },
      diffKindLabels: { missing: 'sumiu', added: 'novo', typeChanged: 'tipo mudou', unexpectedNull: 'null' },
    };
    const markdown = buildCompareMarkdown(rows, 'ontem | A', 'hoje', labels);
    expect(markdown).toContain('| Requisição | Mudança | ontem \\| A | hoje | Detalhes |');
    expect(markdown).toContain('| `GET https://api.ex.com/a` | status, formato | 200 · 10 ms · 1× | 404 · 12 ms · 1× | `x` tipo mudou (number → string) |');
  });
});

describe('comparar ambientes', () => {
  const dev: Environment = { id: 'd', name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://localhost:3000/' }, { name: 'token', value: 'dev-t' }] };
  const prod: Environment = { id: 'p', name: 'Produção', variables: [{ name: 'baseUrl', value: 'https://api.ex.com' }] };

  it('troca {{env.*}} na URL, headers e body; variável ausente fica como está', () => {
    const request = { url: '{{env.baseUrl}}api/x', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer {{env.token}}' }], body: '{"t":"{{ env.token }}"}' };
    const forDev = buildRequestForEnvironment(request, dev);
    expect(forDev).toEqual({ url: 'http://localhost:3000/api/x', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer dev-t' }], body: '{"t":"dev-t"}' });
    const forProd = buildRequestForEnvironment(request, prod);
    expect(getUnresolvedEnvironmentTokens(forProd)).toEqual(['token']);
    expect(getEnvironmentVariableNames([dev, prod])).toEqual(['baseUrl', 'token']);
  });

  it('troca a origem da URL pela variável escolhida (sem barra dobrada; mantém caminho e query)', () => {
    const request = { url: 'https://staging.ex.com/api/users?id=1#x', method: 'GET', headers: [] };
    expect(buildRequestForEnvironment(request, dev, 'baseUrl').url).toBe('http://localhost:3000/api/users?id=1#x');
    expect(buildRequestForEnvironment(request, prod, 'baseUrl').url).toBe('https://api.ex.com/api/users?id=1#x');
    expect(buildRequestForEnvironment({ ...request, url: '/api/u' }, prod, 'baseUrl').url).toBe('https://api.ex.com/api/u');
  });

  const result = (partial: Partial<CurlExecutionResult>): CurlExecutionResult => ({
    ok: true, status: 200, statusText: 'OK', headers: [], body: '', isBinary: false, isTruncated: false, totalBytes: 0, contentType: '', durationMs: 10, ...partial,
  });

  it('respostas: status, tempo, headers (sem os voláteis) e body JSON campo a campo', () => {
    const comparison = compareEnvironmentResponses([
      { environmentName: 'Dev', result: result({ headers: [{ name: 'X-Env', value: 'dev' }, { name: 'Date', value: 'a' }], body: '{"env":"dev","price":10,"items":[{"id":1}]}' }) },
      { environmentName: 'Prod', result: result({ status: 500, durationMs: 250, headers: [{ name: 'x-env', value: 'prod' }, { name: 'Date', value: 'b' }], body: '{"env":"prod","price":10,"items":[{"id":1},{"id":2}],"extra":true}' }) },
    ]);
    expect(comparison).toMatchObject({ isStatusDifferent: true, durationSpreadMs: 240, isJsonBody: true, isTextBodyDifferent: false, hiddenFieldDiffCount: 0 });
    expect(comparison.headerDiffs).toEqual([{ name: 'x-env', values: ['dev', 'prod'] }]);
    expect(comparison.fieldDiffs).toEqual([
      { name: 'env', values: ['"dev"', '"prod"'] },
      { name: 'items[1].id', values: [undefined, '2'] },
      { name: 'extra', values: [undefined, 'true'] },
    ]);
  });

  it('texto que não é JSON e falha de rede', () => {
    const comparison = compareEnvironmentResponses([
      { environmentName: 'A', result: result({ body: 'ok' }) },
      { environmentName: 'B', result: result({ ok: false, status: 0, error: 'Failed to fetch' }) },
    ]);
    expect(comparison).toMatchObject({ isStatusDifferent: true, isJsonBody: false, isTextBodyDifferent: true, fieldDiffs: [] });
    expect([...flattenJsonFields({ a: { b: [] }, 'x-y': null }).entries()]).toEqual([['a.b', '[]'], ['["x-y"]', 'null']]);
  });
});
