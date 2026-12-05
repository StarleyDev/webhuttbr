import { describe, expect, it } from 'vitest';
import { buildPageRulesPayload, isListeningOnTabInAnyEngine } from '../src/shared/page-rules';
import { DEFAULT_SETTINGS } from '../src/shared/storage';
import {
  STREAM_CAPTURE_MESSAGES_MAX, STREAM_CAPTURE_MESSAGE_LIMIT, STREAM_MOCK_DELAY_MAX_MS, buildStreamMockRulePartial,
  describeStreamMessageData, getStreamExchangeId, isPageStreamCapturePayloadValid,
} from '../src/shared/stream-capture';
import {
  buildTrafficAssertionFromExchange, convertImportedDataToTrafficAssertion, createEmptyTrafficAssertion, evaluateTrafficAssertions,
  getFailedCheckCount, getJsonValueAtPath, isAssertionCheckValid, isAssertionMatchingExchange,
} from '../src/shared/traffic-assertions';
import type { AssertionCheck, CapturedExchange, CapturedStreamMessage, ListenState, TrafficAssertion } from '../src/shared/types';

function makeExchange(partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'e1', tabId: 7, source: 'page', resourceType: 'fetch', startedAt: 1000, durationMs: 120,
    request: { url: 'https://api.test/users/1?x=1', method: 'GET', headers: [], hasBody: false },
    response: {
      status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
      mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false,
    },
    ...partial,
  };
}

const body = JSON.stringify({ id: 1, name: 'Ana', tags: ['a'], data: { items: [{ price: 10 }] }, active: true, extra: null });

function makeAssertion(checks: AssertionCheck[], partial: Partial<TrafficAssertion> = {}): TrafficAssertion {
  return createEmptyTrafficAssertion({ name: 'usuário', match: { url: '/users/', matchType: 'contains', methods: [] }, checks, ...partial });
}

describe('asserções da escuta: casamento', () => {
  it('casa URL e método; desligada, sem URL ou conexão de stream não casa', () => {
    const exchange = makeExchange();
    expect(isAssertionMatchingExchange(makeAssertion([]), exchange)).toBe(true);
    expect(isAssertionMatchingExchange(makeAssertion([], { match: { url: '/users/', matchType: 'contains', methods: ['post'] } }), exchange)).toBe(false);
    expect(isAssertionMatchingExchange(makeAssertion([], { match: { url: '/users/', matchType: 'contains', methods: ['get'] } }), exchange)).toBe(true);
    expect(isAssertionMatchingExchange(makeAssertion([], { enabled: false }), exchange)).toBe(false);
    expect(isAssertionMatchingExchange(makeAssertion([], { match: { url: '  ', matchType: 'contains', methods: [] } }), exchange)).toBe(false);
    const stream = makeExchange({ stream: { protocol: 'websocket', messageCount: 0, isOpen: true, isTruncated: false } });
    expect(isAssertionMatchingExchange(makeAssertion([]), stream)).toBe(false);
  });
});

describe('asserções da escuta: avaliação', () => {
  it('passa quando tudo confere', () => {
    const results = evaluateTrafficAssertions([makeAssertion([
      { type: 'status', statuses: '2xx, 304' },
      { type: 'duration', maxMs: 500 },
      { type: 'header', name: 'content-type', value: 'application/json*' },
      { type: 'header', name: 'Content-Type', value: '' },
      { type: 'jsonField', path: 'id', condition: 'exists' },
      { type: 'jsonField', path: 'tags', condition: 'type', valueType: 'array' },
      { type: 'jsonField', path: 'extra', condition: 'type', valueType: 'null' },
      { type: 'jsonField', path: 'data.items[0].price', condition: 'equals', value: '10' },
      { type: 'jsonField', path: 'name', condition: 'equals', value: '"Ana"' },
      { type: 'jsonField', path: 'data', condition: 'equals', value: '{"items":[{"price":10}]}' },
      { type: 'bodyContains', text: '"Ana"' },
    ])], makeExchange(), { id: 'e1', responseBody: body });
    expect(results).toHaveLength(1);
    expect(results[0].checks.every((check) => check.passed)).toBe(true);
    expect(getFailedCheckCount(results)).toBe(0);
  });

  it('falha com o dado real ou o motivo', () => {
    const exchange = makeExchange({
      durationMs: 900,
      response: { ...makeExchange().response!, status: 404 },
    });
    const [result] = evaluateTrafficAssertions([makeAssertion([
      { type: 'status', statuses: '200' },
      { type: 'duration', maxMs: 500 },
      { type: 'header', name: 'content-type', value: 'text/html' },
      { type: 'header', name: 'x-trace', value: '' },
      { type: 'jsonField', path: 'missing.field', condition: 'exists' },
      { type: 'jsonField', path: 'id', condition: 'type', valueType: 'string' },
      { type: 'jsonField', path: 'name', condition: 'equals', value: 'Bia' },
      { type: 'bodyContains', text: 'Bia' },
    ])], exchange, { id: 'e1', responseBody: body });
    expect(result.checks).toEqual([
      { passed: false, actual: '404' },
      { passed: false, actual: '900' },
      { passed: false, actual: 'application/json; charset=utf-8' },
      { passed: false, reason: 'missing' },
      { passed: false, reason: 'missing' },
      { passed: false, actual: 'number' },
      { passed: false, actual: '"Ana"' },
      { passed: false },
    ]);
    expect(result.failedCount).toBe(8);
  });

  it('sem resposta, sem body, não JSON e body cortado têm motivo próprio', () => {
    const failed = makeExchange({ response: undefined, error: 'net::ERR_FAILED' });
    const checks: AssertionCheck[] = [{ type: 'status', statuses: '2xx' }, { type: 'jsonField', path: 'id', condition: 'exists' }];
    expect(evaluateTrafficAssertions([makeAssertion(checks)], failed, undefined)[0].checks.map((c) => c.reason)).toEqual(['noResponse', 'noResponse']);
    expect(evaluateTrafficAssertions([makeAssertion(checks)], makeExchange(), undefined)[0].checks[1].reason).toBe('noBody');
    expect(evaluateTrafficAssertions([makeAssertion(checks)], makeExchange(), { id: 'e1', responseBody: '<html>' })[0].checks[1].reason).toBe('notJson');
    const truncated = makeExchange({ response: { ...makeExchange().response!, bodyTruncated: true } });
    expect(evaluateTrafficAssertions([makeAssertion(checks)], truncated, { id: 'e1', responseBody: '{"id":' })[0].checks[1].reason).toBe('truncated');
  });

  it('caminho JSON aceita índice e não confunde herança do protótipo', () => {
    expect(getJsonValueAtPath({ a: [{ b: 2 }] }, 'a[0].b')).toEqual({ found: true, value: 2 });
    expect(getJsonValueAtPath({ a: {} }, 'a.toString')).toEqual({ found: false });
    expect(getJsonValueAtPath({ a: 1 }, '$')).toEqual({ found: true, value: { a: 1 } });
  });
});

describe('asserções da escuta: criar a partir de uma requisição', () => {
  it('sugere status igual, tempo < 2× e os campos JSON de primeiro nível', () => {
    const assertion = buildTrafficAssertionFromExchange(makeExchange({ request: { ...makeExchange().request, method: 'post' } }), {
      id: 'e1', responseBody: JSON.stringify({ id: 1, 'com ponto.x': 2, nome: 'Ana' }),
    });
    expect(assertion.name).toBe('post /users/1');
    expect(assertion.match).toEqual({ url: 'https://api.test/users/1', matchType: 'startsWith', methods: ['POST'] });
    expect(assertion.checks).toEqual([
      { type: 'status', statuses: '200' },
      { type: 'duration', maxMs: 240 },
      { type: 'jsonField', path: 'id', condition: 'exists' },
      { type: 'jsonField', path: 'nome', condition: 'exists' },
    ]);
    // A sugestão passa na própria requisição de onde veio.
    const results = evaluateTrafficAssertions([assertion], makeExchange({ request: { ...makeExchange().request, method: 'POST' } }), {
      id: 'e1', responseBody: JSON.stringify({ id: 1, nome: 'Ana' }),
    });
    expect(getFailedCheckCount(results)).toBe(0);
  });

  it('body que não é JSON (ou array) fica só com status e tempo', () => {
    expect(buildTrafficAssertionFromExchange(makeExchange(), { id: 'e1', responseBody: '[1,2]' }).checks.map((c) => c.type)).toEqual(['status', 'duration']);
    expect(buildTrafficAssertionFromExchange(makeExchange({ durationMs: undefined }), undefined).checks.map((c) => c.type)).toEqual(['status']);
  });
});

describe('asserções da escuta: importação validada', () => {
  const valid = {
    id: 'x', name: 'contrato', enabled: false, match: { url: '/api', matchType: 'contains', methods: ['get'] },
    checks: [
      { type: 'status', statuses: '2xx' },
      { type: 'duration', maxMs: 300 },
      { type: 'header', name: 'x-a' },
      { type: 'jsonField', path: 'id', condition: 'type', valueType: 'number' },
      { type: 'jsonField', path: 'id', condition: 'equals', value: '1' },
      { type: 'bodyContains', text: 'ok' },
    ],
  };

  it('aceita o formato exportado (id novo, métodos em maiúsculas)', () => {
    const assertion = convertImportedDataToTrafficAssertion(valid)!;
    expect(assertion.id).not.toBe('x');
    expect(assertion.enabled).toBe(false);
    expect(assertion.match.methods).toEqual(['GET']);
    expect(assertion.checks[2]).toEqual({ type: 'header', name: 'x-a', value: '' });
    expect(assertion.checks).toHaveLength(6);
  });

  it.each([
    ['sem checks', { ...valid, checks: [] }],
    ['status inválido', { ...valid, checks: [{ type: 'status', statuses: '9xx' }] }],
    ['tempo negativo', { ...valid, checks: [{ type: 'duration', maxMs: -1 }] }],
    ['tipo JSON desconhecido', { ...valid, checks: [{ type: 'jsonField', path: 'a', condition: 'type', valueType: 'date' }] }],
    ['equals sem valor', { ...valid, checks: [{ type: 'jsonField', path: 'a', condition: 'equals' }] }],
    ['check desconhecido', { ...valid, checks: [{ type: 'eval', code: 'x' }] }],
    ['regex inválida', { ...valid, match: { url: '(', matchType: 'regex', methods: [] } }],
    ['sem URL', { ...valid, match: { url: '', matchType: 'contains', methods: [] } }],
    ['tipo de casamento desconhecido', { ...valid, match: { url: '/a', matchType: 'glob', methods: [] } }],
    ['métodos que não são texto', { ...valid, match: { url: '/a', matchType: 'contains', methods: [1] } }],
    ['nada', null],
  ])('recusa: %s', (_label, data) => {
    expect(convertImportedDataToTrafficAssertion(data)).toBeUndefined();
  });

  it('check incompleto é marcado no editor', () => {
    expect(isAssertionCheckValid({ type: 'header', name: ' ', value: '' })).toBe(false);
    expect(isAssertionCheckValid({ type: 'jsonField', path: '', condition: 'exists' })).toBe(false);
    expect(isAssertionCheckValid({ type: 'status', statuses: '' })).toBe(false);
  });
});

describe('escuta de WebSocket/SSE', () => {
  const listenCdp: ListenState = { active: true, engine: 'cdp', scope: { type: 'tab', tabId: 3 } };

  it('grava conexões com a escuta em qualquer motor, só na aba escolhida', () => {
    expect(isListeningOnTabInAnyEngine(listenCdp, 3)).toBe(true);
    expect(isListeningOnTabInAnyEngine(listenCdp, 4)).toBe(false);
    expect(isListeningOnTabInAnyEngine({ ...listenCdp, active: false }, 3)).toBe(false);
    const payload = buildPageRulesPayload(3, [], DEFAULT_SETTINGS, listenCdp);
    expect(payload.capture).toBe(false);
    expect(payload.captureStreams).toBe(true);
  });

  it('valida o retrato vindo da página', () => {
    const exchange = { ...makeExchange(), stream: { protocol: 'sse', messageCount: 1, isOpen: true, isTruncated: false } };
    const message: CapturedStreamMessage = { at: 1, direction: 'in', data: 'x', event: 'preco' };
    expect(isPageStreamCapturePayloadValid({ connectionKey: 'abc-1', exchange, messages: [message] })).toBe(true);
    expect(isPageStreamCapturePayloadValid({ connectionKey: '../x', exchange, messages: [] })).toBe(false);
    expect(isPageStreamCapturePayloadValid({ connectionKey: 'a', exchange: makeExchange(), messages: [] })).toBe(false);
    expect(isPageStreamCapturePayloadValid({ connectionKey: 'a', exchange, messages: [{ ...message, direction: 'up' }] })).toBe(false);
    expect(isPageStreamCapturePayloadValid({
      connectionKey: 'a', exchange, messages: Array.from({ length: STREAM_CAPTURE_MESSAGES_MAX + 1 }, () => message),
    })).toBe(false);
    expect(getStreamExchangeId(3, 'abc')).toBe('stream:3:abc');
  });

  it('descreve mensagens de texto (cortando no limite) e binárias', () => {
    expect(describeStreamMessageData('oi')).toEqual({ data: 'oi' });
    const long = describeStreamMessageData('x'.repeat(STREAM_CAPTURE_MESSAGE_LIMIT + 5));
    expect(long.data).toHaveLength(STREAM_CAPTURE_MESSAGE_LIMIT);
    expect(long.isTruncated).toBe(true);
    expect(describeStreamMessageData(new ArrayBuffer(12))).toEqual({ data: '[12 B]', isBinary: true });
    expect(describeStreamMessageData(new Uint8Array(3))).toEqual({ data: '[3 B]', isBinary: true });
  });

  it('"Criar mock desta conexão" repete as recebidas com os atrasos reais', () => {
    const exchange = makeExchange({
      request: { url: 'ws://127.0.0.1:9/ws-real?token=1', method: 'GET', headers: [], hasBody: false },
      startedAt: 1000,
      stream: { protocol: 'sse', messageCount: 4, isOpen: false, openedAt: 1100, isTruncated: false },
    });
    const messages: CapturedStreamMessage[] = [
      { at: 1150, direction: 'in', data: 'a' },
      { at: 1160, direction: 'out', data: 'enviada' },
      { at: 1400, direction: 'in', data: '{"p":1}', event: 'preco' },
      { at: 1500, direction: 'in', data: '[4 B]', isBinary: true },
      { at: 1000 + STREAM_MOCK_DELAY_MAX_MS * 3, direction: 'in', data: 'tarde' },
    ];
    const partial = buildStreamMockRulePartial(exchange, messages, { type: 'global' })!;
    expect(partial.mode).toBe('stream');
    expect(partial.engine).toBe('page');
    expect(partial.match).toEqual({ url: 'ws://127.0.0.1:9/ws-real', matchType: 'contains', methods: [] });
    expect(partial.stream).toEqual({
      protocol: 'sse', behavior: 'mock', loop: false, closeAfter: true,
      messages: [
        { delayMs: 50, data: 'a' },
        { delayMs: 250, data: '{"p":1}', event: 'preco' },
        { delayMs: STREAM_MOCK_DELAY_MAX_MS, data: 'tarde' },
      ],
    });
    expect(buildStreamMockRulePartial(makeExchange(), [], { type: 'global' })).toBeUndefined();
  });
});
