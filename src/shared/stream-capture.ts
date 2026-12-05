/**
 * Gravação de WebSocket/SSE pela escuta: limites, validação do que vem da página e o
 * "Criar mock desta conexão" (regra `stream` com as mensagens recebidas e os atrasos reais).
 */
import { getUrlWithoutQuery } from './capture-to-rule';
import { STREAM_MESSAGES_MAX } from './stream-mock';
import type { CapturedExchange, CapturedStreamMessage, PageStreamCapturePayload, Rule, RuleScope, StreamMessage } from './types';

/** Mensagens guardadas por conexão (as seguintes só entram na contagem). */
export const STREAM_CAPTURE_MESSAGES_MAX = 500;
/** Texto guardado por mensagem (caracteres); o resto é cortado. */
export const STREAM_CAPTURE_MESSAGE_LIMIT = 16 * 1024;
/** Total de texto guardado por conexão (caracteres). */
export const STREAM_CAPTURE_TOTAL_LIMIT = 1024 * 1024;
/** Atraso máximo entre mensagens no mock criado (o editor aceita até 120 s). */
export const STREAM_MOCK_DELAY_MAX_MS = 120_000;

/** resourceType das conexões gravadas (filtro "WebSocket / SSE" da escuta). */
export const STREAM_RESOURCE_TYPES: Record<'websocket' | 'sse', string> = { websocket: 'websocket', sse: 'eventsource' };

/** Id da gravação: a mesma conexão (aba + chave) sempre cai no mesmo registro. */
export function getStreamExchangeId(tabId: number, connectionKey: string): string {
  return `stream:${tabId}:${connectionKey}`;
}

function isMessageValid(message: unknown): message is CapturedStreamMessage {
  if (typeof message !== 'object' || message === null) return false;
  const { at, direction, data, event } = message as Record<string, unknown>;
  return typeof at === 'number' && (direction === 'in' || direction === 'out') && typeof data === 'string'
    && (event === undefined || typeof event === 'string');
}

/**
 * Confere o que veio do mundo da página (o JS do site consegue disparar o evento da ponte):
 * formato, chave curta, só conexões de stream e mensagens dentro dos limites.
 */
export function isPageStreamCapturePayloadValid(payload: unknown): payload is PageStreamCapturePayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const { connectionKey, exchange, messages } = payload as Record<string, unknown>;
  if (typeof connectionKey !== 'string' || !/^[\w-]{1,64}$/.test(connectionKey)) return false;
  if (typeof exchange !== 'object' || exchange === null) return false;
  const { stream, request } = exchange as Partial<CapturedExchange>;
  if (!stream || (stream.protocol !== 'websocket' && stream.protocol !== 'sse')) return false;
  if (typeof request?.url !== 'string') return false;
  return Array.isArray(messages) && messages.length <= STREAM_CAPTURE_MESSAGES_MAX && messages.every(isMessageValid);
}

/** Texto da mensagem para gravar: binário vira `[N B]`; texto longo é cortado. */
export function describeStreamMessageData(data: unknown): Pick<CapturedStreamMessage, 'data' | 'isBinary' | 'isTruncated'> {
  if (typeof data === 'string') {
    return data.length > STREAM_CAPTURE_MESSAGE_LIMIT
      ? { data: data.slice(0, STREAM_CAPTURE_MESSAGE_LIMIT), isTruncated: true }
      : { data };
  }
  let size = 0;
  if (data instanceof Blob) size = data.size;
  else if (data instanceof ArrayBuffer) size = data.byteLength;
  else if (ArrayBuffer.isView(data)) size = data.byteLength;
  return { data: `[${size} B]`, isBinary: true };
}

/**
 * Regra `stream` (mock) com as mensagens que a página RECEBEU, na ordem e com os atrasos reais
 * entre elas (a 1ª conta a partir da abertura da conexão). Binárias ficam de fora (o mock só
 * emite texto). Fecha no fim se a conexão gravada já tinha fechado.
 */
export function buildStreamMockRulePartial(
  exchange: CapturedExchange,
  messages: CapturedStreamMessage[],
  scope: RuleScope,
): Partial<Rule> | undefined {
  const stream = exchange.stream;
  if (!stream) return undefined;
  const incoming = messages.filter((message) => message.direction === 'in' && !message.isBinary).slice(0, STREAM_MESSAGES_MAX);
  let previousAt = stream.openedAt ?? exchange.startedAt;
  const mockMessages: StreamMessage[] = incoming.map((message) => {
    const delayMs = Math.min(STREAM_MOCK_DELAY_MAX_MS, Math.max(0, Math.round(message.at - previousAt)));
    previousAt = message.at;
    const event = message.event?.trim();
    return { delayMs, data: message.data, ...(stream.protocol === 'sse' && event && event !== 'message' ? { event } : {}) };
  });
  let path = exchange.request.url;
  try {
    path = new URL(exchange.request.url).pathname;
  } catch {
    // URL inválida: usa como veio.
  }
  return {
    name: `${stream.protocol === 'websocket' ? 'WS' : 'SSE'} ${path}`,
    scope,
    engine: 'page',
    match: { url: getUrlWithoutQuery(exchange.request.url), matchType: 'contains', methods: [] },
    mode: 'stream',
    stream: {
      protocol: stream.protocol,
      behavior: 'mock',
      messages: mockMessages,
      loop: false,
      ...(stream.isOpen ? {} : { closeAfter: true }),
    },
  };
}
