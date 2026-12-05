import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { getRuleHeadlineBadge } from '../src/shared/popup-model';
import { isRuleMatchingListFilter, isRuleMatchingSearch } from '../src/shared/panel-lists';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import {
  applyIncomingStreamAction, getStreamMessageDelayMs, getStreamMessageTimeline, isStreamRuleForProtocol, resolveWebSocketUrl,
  startStreamMessagePlayback, STREAM_LOOP_CYCLE_MIN_MS, STREAM_MESSAGES_MAX,
} from '../src/shared/stream-mock';
import type { StreamMessage, StreamMock } from '../src/shared/types';

const messages: StreamMessage[] = [
  { delayMs: 100, data: 'a' },
  { delayMs: 0, data: 'b' },
  { delayMs: 250, data: 'c' },
];

function makeStreamRule(stream: StreamMock) {
  return createEmptyRule({ name: 'ws', mode: 'stream', stream, match: { url: '/ws', matchType: 'contains', methods: [] } });
}

describe('agendamento das mensagens do mock', () => {
  it('o atraso conta a partir da mensagem anterior', () => {
    expect(getStreamMessageTimeline({ messages, loop: false }, 10)).toEqual([
      { atMs: 100, index: 0 },
      { atMs: 100, index: 1 },
      { atMs: 350, index: 2 },
    ]);
  });

  it('sem loop, para na última; sem mensagens, nada', () => {
    expect(getStreamMessageDelayMs({ messages, loop: false }, 3)).toBeUndefined();
    expect(getStreamMessageDelayMs({ messages: [], loop: true }, 0)).toBeUndefined();
  });

  it('em loop, recomeça da 1ª depois da última', () => {
    const timeline = getStreamMessageTimeline({ messages, loop: true }, 5);
    expect(timeline.map((entry) => entry.index)).toEqual([0, 1, 2, 0, 1]);
    expect(timeline[3].atMs).toBe(450);
  });

  it('em loop com atrasos zerados, cada ciclo dura pelo menos o mínimo (não trava a página)', () => {
    const zero = { messages: [{ delayMs: 0, data: 'x' }, { delayMs: 0, data: 'y' }], loop: true };
    const timeline = getStreamMessageTimeline(zero, 6);
    expect(timeline.map((entry) => entry.atMs)).toEqual([0, 0, STREAM_LOOP_CYCLE_MIN_MS, STREAM_LOOP_CYCLE_MIN_MS, 2 * STREAM_LOOP_CYCLE_MIN_MS, 2 * STREAM_LOOP_CYCLE_MIN_MS]);
  });

  it('atraso negativo conta como 0', () => {
    expect(getStreamMessageDelayMs({ messages: [{ delayMs: -50, data: 'x' }], loop: false }, 0)).toBe(0);
  });
});

describe('reprodução das mensagens', () => {
  afterEach(() => vi.useRealTimers());

  it('emite na ordem, com os atrasos, e avisa o fim', () => {
    vi.useFakeTimers();
    const received: string[] = [];
    const onFinished = vi.fn();
    startStreamMessagePlayback({ messages, loop: false }, { onMessage: (message) => received.push(message.data), onFinished });
    vi.advanceTimersByTime(99);
    expect(received).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(received).toEqual(['a']);
    // Cada mensagem é uma tarefa à parte, como no WebSocket nativo (atraso 0 = logo em seguida).
    vi.runOnlyPendingTimers();
    expect(received).toEqual(['a', 'b']);
    expect(onFinished).not.toHaveBeenCalled();
    vi.advanceTimersByTime(249);
    expect(received).toEqual(['a', 'b']);
    vi.advanceTimersByTime(1);
    expect(received).toEqual(['a', 'b', 'c']);
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('parar cancela as próximas mensagens (inclusive em loop)', () => {
    vi.useFakeTimers();
    const received: string[] = [];
    const stopPlayback = startStreamMessagePlayback({ messages, loop: true }, { onMessage: (message) => received.push(message.data), onFinished: vi.fn() });
    vi.advanceTimersByTime(1000);
    const countAtStop = received.length;
    expect(countAtStop).toBeGreaterThan(3);
    stopPlayback();
    vi.advanceTimersByTime(5000);
    expect(received.length).toBe(countAtStop);
  });

  it('parar dentro do onMessage não agenda a próxima', () => {
    vi.useFakeTimers();
    const received: string[] = [];
    let stopPlayback = () => {};
    stopPlayback = startStreamMessagePlayback({ messages, loop: true }, {
      onMessage: (message) => { received.push(message.data); stopPlayback(); },
      onFinished: vi.fn(),
    });
    vi.advanceTimersByTime(5000);
    expect(received).toEqual(['a']);
  });

  it('sem mensagens, termina na hora', () => {
    const onFinished = vi.fn();
    startStreamMessagePlayback({ messages: [], loop: false }, { onMessage: vi.fn(), onFinished });
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
});

describe('modify: ação sobre as mensagens recebidas', () => {
  it('jsonPatch, regex e replace; sem ação devolve o mesmo texto', () => {
    expect(applyIncomingStreamAction('{"price":1}', { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '9' }] })).toBe('{"price":9}');
    expect(applyIncomingStreamAction('tick 1', { type: 'regex', pattern: 'tick', flags: 'g', replacement: 'tock' })).toBe('tock 1');
    expect(applyIncomingStreamAction('x', { type: 'replace', content: 'y' })).toBe('y');
    expect(applyIncomingStreamAction('x', undefined)).toBe('x');
    expect(applyIncomingStreamAction('x', { type: 'none' })).toBe('x');
  });
});

describe('URL e protocolo', () => {
  it('relativa resolve pela página e http(s) vira ws(s)', () => {
    expect(resolveWebSocketUrl('/ws', 'http://127.0.0.1:8080/page')).toBe('ws://127.0.0.1:8080/ws');
    expect(resolveWebSocketUrl('https://a.com/s', 'http://x/')).toBe('wss://a.com/s');
    expect(resolveWebSocketUrl('wss://a.com/s?x=1', 'http://x/')).toBe('wss://a.com/s?x=1');
    expect(resolveWebSocketUrl('ftp://a.com', 'http://x/')).toBeUndefined();
  });

  it('regra stream só vale para o protocolo dela', () => {
    const rule = makeStreamRule({ protocol: 'sse', behavior: 'mock', messages: [], loop: false });
    expect(isStreamRuleForProtocol(rule, 'sse')).toBe(true);
    expect(isStreamRuleForProtocol(rule, 'websocket')).toBe(false);
    expect(isStreamRuleForProtocol({ mode: 'mock' }, 'sse')).toBe(false);
  });
});

describe('regra stream: validação, importação e payload', () => {
  it('regra válida; sem stream, atraso fora do limite ou evento com quebra de linha não salvam', () => {
    expect(getRuleValidationErrors(makeStreamRule({ protocol: 'websocket', behavior: 'mock', messages, loop: false }))).toEqual([]);
    expect(getRuleValidationErrors(createEmptyRule({ name: 'x', mode: 'stream', match: { url: '/ws', matchType: 'contains', methods: [] } }))).toHaveLength(1);
    expect(getRuleValidationErrors(makeStreamRule({ protocol: 'websocket', behavior: 'mock', messages: [{ delayMs: 999_999, data: '' }], loop: false }))).toHaveLength(1);
    expect(getRuleValidationErrors(makeStreamRule({ protocol: 'sse', behavior: 'mock', messages: [{ delayMs: 0, data: '', event: 'a\nb' }], loop: false }))).toHaveLength(1);
    const tooMany = Array.from({ length: STREAM_MESSAGES_MAX + 1 }, () => ({ delayMs: 0, data: 'x' }));
    expect(getRuleValidationErrors(makeStreamRule({ protocol: 'websocket', behavior: 'mock', messages: tooMany, loop: false }))).toHaveLength(1);
  });

  it('importa a regra stream campo a campo (evento só no SSE) e recusa malformada', () => {
    const base = { name: 'sse', mode: 'stream', match: { url: '/events' }, response: { headers: [], body: { type: 'none' } } };
    const imported = convertImportedDataToRule({
      ...base,
      stream: { protocol: 'sse', behavior: 'mock', loop: false, closeAfter: true, messages: [{ delayMs: 10, data: 'oi', event: ' preco ' }], extra: 1 },
    });
    expect(imported?.stream).toEqual({ protocol: 'sse', behavior: 'mock', loop: false, closeAfter: true, messages: [{ delayMs: 10, data: 'oi', event: 'preco' }] });
    const ws = convertImportedDataToRule({ ...base, stream: { protocol: 'websocket', messages: [{ data: 'x', event: 'ignorado' }] } });
    expect(ws?.stream?.messages).toEqual([{ delayMs: 0, data: 'x' }]);
    expect(convertImportedDataToRule({ ...base, stream: { protocol: 'tcp', messages: [] } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, stream: { protocol: 'sse', messages: [{ data: 1 }] } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, stream: { protocol: 'sse', behavior: 'modify', messages: [], incoming: { type: 'nope' } } })).toBeUndefined();
    expect(convertImportedDataToRule(base)).toBeUndefined();
    // Passo de sequência em modo stream não existe.
    expect(convertImportedDataToRule({ ...base, mode: 'mock', sequence: { steps: [{ mode: 'stream' }] } })).toBeUndefined();
  });

  it('o payload do motor página leva só o que o comportamento usa', () => {
    const incoming = { type: 'regex' as const, pattern: 'a', flags: 'g', replacement: 'b' };
    const mock = convertRuleToPageEngineRule(makeStreamRule({ protocol: 'websocket', behavior: 'mock', messages: [{ delayMs: 0, data: 'x', event: 'e' }], loop: true, incoming }));
    expect(mock.stream).toEqual({ protocol: 'websocket', behavior: 'mock', loop: true, messages: [{ delayMs: 0, data: 'x' }] });
    const modify = convertRuleToPageEngineRule(makeStreamRule({ protocol: 'sse', behavior: 'modify', messages, loop: true, incoming }));
    expect(modify.stream).toEqual({ protocol: 'sse', behavior: 'modify', messages: [], loop: false, incoming });
    expect(convertRuleToPageEngineRule(createEmptyRule({ mode: 'mock', stream: makeStreamRule({ protocol: 'sse', behavior: 'mock', messages, loop: false }).stream })).stream).toBeUndefined();
  });

  it('selo do popup, filtro "mock ou falha" e busca nas mensagens', () => {
    const mockRule = makeStreamRule({ protocol: 'sse', behavior: 'mock', messages: [{ delayMs: 0, data: 'abacaxi' }], loop: false });
    const modifyRule = makeStreamRule({ protocol: 'websocket', behavior: 'modify', messages: [], loop: false });
    expect(getRuleHeadlineBadge(mockRule)).toEqual({ kind: 'stream', protocol: 'sse' });
    expect(isRuleMatchingListFilter(mockRule, 'mockOrFail')).toBe(true);
    expect(isRuleMatchingListFilter(modifyRule, 'mockOrFail')).toBe(false);
    expect(isRuleMatchingSearch(mockRule, 'abacaxi')).toBe(true);
  });
});
