/**
 * Gravação de WebSocket/SSE pela escuta (mundo MAIN): cada conexão guarda as mensagens recebidas
 * e enviadas e manda o retrato inteiro ao content script ISOLATED a cada mudança (agrupado em
 * PUBLISH_DELAY_MS), sempre com a mesma chave: o service worker atualiza o mesmo registro.
 */
import {
  STREAM_CAPTURE_MESSAGES_MAX,
  STREAM_CAPTURE_TOTAL_LIMIT,
  STREAM_RESOURCE_TYPES,
  describeStreamMessageData,
} from '../shared/stream-capture';
import { NETWORK_FAILURE_ERROR } from '../shared/types';
import type { CapturedStreamMessage, PageEngineRule, PageStreamCapturePayload, StreamMock } from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent } from './bridge-events';

/** Mensagens que chegam em rajada viram um envio só. */
const PUBLISH_DELAY_MS = 300;

export interface StreamConnectionRecorder {
  recordOpen(): void;
  recordMessage(direction: CapturedStreamMessage['direction'], data: unknown, event?: string): void;
  /** Conexão encerrada (pela página, pelo servidor ou por falha antes de abrir). */
  recordClose(code?: number): void;
}

let connectionCounter = 0;

/** Chave da conexão: única no frame (sem crypto.randomUUID, que não existe em página http). */
function createConnectionKey(): string {
  connectionCounter += 1;
  return `${Date.now().toString(36)}-${connectionCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createStreamConnectionRecorder(
  url: string,
  protocol: StreamMock['protocol'],
  rule: Pick<PageEngineRule, 'id' | 'name'> | undefined,
): StreamConnectionRecorder {
  const connectionKey = createConnectionKey();
  const startedAt = Date.now();
  const messages: CapturedStreamMessage[] = [];
  let messageCount = 0;
  let totalLength = 0;
  let isTruncated = false;
  let openedAt: number | undefined;
  let closedAt: number | undefined;
  let closeCode: number | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;

  function publishSnapshot(): void {
    if (publishTimer !== undefined) clearTimeout(publishTimer);
    publishTimer = undefined;
    try {
      const isOpen = openedAt !== undefined && closedAt === undefined;
      const payload: PageStreamCapturePayload = {
        connectionKey,
        exchange: {
          source: 'page',
          resourceType: STREAM_RESOURCE_TYPES[protocol],
          startedAt,
          durationMs: closedAt === undefined ? undefined : closedAt - startedAt,
          request: { url, method: 'GET', headers: [], hasBody: false },
          ...(openedAt === undefined
            ? closedAt === undefined ? {} : { error: NETWORK_FAILURE_ERROR }
            : {
                response: {
                  status: protocol === 'websocket' ? 101 : 200,
                  statusText: '',
                  headers: [],
                  mimeType: protocol === 'sse' ? 'text/event-stream' : '',
                  hasBody: false,
                  isBinary: false,
                  bodyTruncated: false,
                },
              }),
          ...(rule ? { appliedRuleId: rule.id, appliedRuleName: rule.name } : {}),
          stream: {
            protocol, messageCount, isOpen, isTruncated,
            ...(openedAt === undefined ? {} : { openedAt }),
            ...(closeCode === undefined ? {} : { closeCode }),
          },
        },
        messages,
      };
      dispatchBridgeEvent(BRIDGE_EVENTS.streamCaptured, payload);
    } catch {
      // Gravação é melhor-esforço: nunca pode quebrar a página.
    }
  }

  function schedulePublish(): void {
    publishTimer ??= setTimeout(publishSnapshot, PUBLISH_DELAY_MS);
  }

  publishSnapshot();

  return {
    recordOpen() {
      if (openedAt !== undefined || closedAt !== undefined) return;
      openedAt = Date.now();
      publishSnapshot();
    },
    recordMessage(direction, data, event) {
      if (closedAt !== undefined) return;
      try {
        messageCount += 1;
        if (isTruncated) {
          schedulePublish();
          return;
        }
        const described = describeStreamMessageData(data);
        if (messages.length >= STREAM_CAPTURE_MESSAGES_MAX || totalLength + described.data.length > STREAM_CAPTURE_TOTAL_LIMIT) {
          isTruncated = true;
        } else {
          totalLength += described.data.length;
          messages.push({ at: Date.now(), direction, ...described, ...(event && event !== 'message' ? { event } : {}) });
        }
        schedulePublish();
      } catch {
        // Melhor-esforço.
      }
    },
    recordClose(code) {
      if (closedAt !== undefined) return;
      closedAt = Date.now();
      closeCode = code;
      publishSnapshot();
    },
  };
}
