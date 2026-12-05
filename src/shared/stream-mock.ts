/**
 * Regras de WebSocket/SSE (modo `stream`): agendamento das mensagens do mock, ação sobre as
 * mensagens recebidas no modify e utilitários de URL. Sem DOM: usado pelo motor página, pela
 * validação e pelos testes.
 */
import { applyBodyAction } from './body-transform';
import type { BodyAction, Rule, StreamMessage, StreamMock } from './types';

/** Máximo de mensagens num mock. */
export const STREAM_MESSAGES_MAX = 200;

/**
 * Num mock em loop, um ciclo inteiro dura pelo menos isto: mensagens todas com atraso 0 em loop
 * travariam a página num laço sem fim.
 */
export const STREAM_LOOP_CYCLE_MIN_MS = 100;

/** Nome de evento SSE: sem quebra de linha (no protocolo, a linha `event:` termina nela). */
export function isStreamEventNameValid(name: string): boolean {
  return !/[\r\n]/.test(name);
}

export function createEmptyStreamMock(protocol: StreamMock['protocol'] = 'websocket'): StreamMock {
  return { protocol, behavior: 'mock', messages: [{ delayMs: 0, data: '{"ok":true}' }], loop: false };
}

type ScheduledStream = Pick<StreamMock, 'messages' | 'loop'>;

/** Soma dos atrasos de um ciclo (negativos contam como 0). */
function getCycleDurationMs(stream: ScheduledStream): number {
  return stream.messages.reduce((total, message) => total + Math.max(0, message.delayMs), 0);
}

/**
 * Espera antes da mensagem de número `position` (0 = a primeira emitida; em loop, as posições
 * seguem contando: com 3 mensagens, a posição 3 é de novo a 1ª). undefined = não há mais mensagens.
 */
export function getStreamMessageDelayMs(stream: ScheduledStream, position: number): number | undefined {
  const count = stream.messages.length;
  if (count === 0 || (!stream.loop && position >= count)) return undefined;
  const index = position % count;
  const delayMs = Math.max(0, stream.messages[index].delayMs);
  // Início de um novo ciclo: completa o mínimo do ciclo anterior.
  if (stream.loop && index === 0 && position > 0) {
    return delayMs + Math.max(0, STREAM_LOOP_CYCLE_MIN_MS - getCycleDurationMs(stream));
  }
  return delayMs;
}

/**
 * Linha do tempo das primeiras `limit` mensagens: quando (ms desde a conexão) e qual mensagem.
 * Sem loop, para na última.
 */
export function getStreamMessageTimeline(stream: ScheduledStream, limit: number): Array<{ atMs: number; index: number }> {
  const timeline: Array<{ atMs: number; index: number }> = [];
  let atMs = 0;
  for (let position = 0; position < limit; position++) {
    const delayMs = getStreamMessageDelayMs(stream, position);
    if (delayMs === undefined) break;
    atMs += delayMs;
    timeline.push({ atMs, index: position % stream.messages.length });
  }
  return timeline;
}

export interface StreamTimers {
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (id: unknown) => void;
}

export interface StreamPlaybackCallbacks {
  onMessage: (message: StreamMessage, index: number) => void;
  /** Sem loop, depois da última mensagem (logo de cara, se não há mensagens). */
  onFinished: () => void;
}

/**
 * Emite as mensagens do mock na ordem, com os atrasos (um timer por vez). Devolve a função que
 * para a reprodução (conexão fechada pela página).
 */
export function startStreamMessagePlayback(
  stream: ScheduledStream,
  callbacks: StreamPlaybackCallbacks,
  timers: StreamTimers = { setTimer: (callback, ms) => setTimeout(callback, ms), clearTimer: (id) => clearTimeout(id as number) },
): () => void {
  let isStopped = false;
  let timerId: unknown;
  const scheduleMessage = (position: number) => {
    const delayMs = getStreamMessageDelayMs(stream, position);
    if (delayMs === undefined) {
      callbacks.onFinished();
      return;
    }
    timerId = timers.setTimer(() => {
      if (isStopped) return;
      const index = position % stream.messages.length;
      callbacks.onMessage(stream.messages[index], index);
      if (!isStopped) scheduleMessage(position + 1);
    }, delayMs);
  };
  scheduleMessage(0);
  return () => {
    isStopped = true;
    if (timerId !== undefined) timers.clearTimer(timerId);
  };
}

/** Modify: texto da mensagem recebida depois da ação (sem ação = o mesmo texto). Lança se a ação falhar. */
export function applyIncomingStreamAction(data: string, action: BodyAction | undefined): string {
  if (!action || action.type === 'none') return data;
  return applyBodyAction(data, action);
}

/** A regra é de stream deste protocolo? (fetch/XHR ignoram regras `stream`). */
export function isStreamRuleForProtocol(rule: Pick<Rule, 'mode' | 'stream'>, protocol: StreamMock['protocol']): boolean {
  return rule.mode === 'stream' && rule.stream?.protocol === protocol;
}

/**
 * URL do WebSocket como o navegador entende: relativa resolve pela página e http(s) vira ws(s).
 * undefined = inválida (o construtor original é quem lança o erro certo).
 */
export function resolveWebSocketUrl(url: string, baseUrl: string): string | undefined {
  try {
    const parsed = new URL(url, baseUrl);
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/**
 * O que o motor página recebe do stream (vai para o mundo da página): no mock, só as mensagens;
 * no modify, só a ação sobre as recebidas.
 */
export function getStreamMockForPageEngine(stream: StreamMock): StreamMock {
  if (stream.behavior === 'modify') {
    return { protocol: stream.protocol, behavior: 'modify', messages: [], loop: false, ...(stream.incoming ? { incoming: stream.incoming } : {}) };
  }
  return {
    protocol: stream.protocol, behavior: 'mock', loop: stream.loop,
    messages: stream.messages.map((message) => ({
      delayMs: message.delayMs, data: message.data,
      ...(stream.protocol === 'sse' && message.event ? { event: message.event } : {}),
    })),
    ...(stream.closeAfter ? { closeAfter: true } : {}),
  };
}
