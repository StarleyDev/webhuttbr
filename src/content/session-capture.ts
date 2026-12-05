/**
 * Gravação de sessão no content script ISOLATED (só no frame principal): junta os eventos do DOM
 * (gravador injetado sob demanda), as requisições e o console que o MAIN manda pela ponte, e entrega
 * ao service worker a cada segundo. Fora da gravação, não faz nada além de ouvir as mensagens.
 */
import {
  SESSION_FLUSH_INTERVAL_MS, SESSION_MAX_DURATION_MS, convertConsoleMessageToSessionEntry, convertExchangeToSessionEntry,
  createEmptySessionBatch, isSessionBatchEmpty,
  type SessionBatch, type SessionConsoleEntry, type SessionRecordingTarget,
} from '../shared/session-recording';
import type { PageCapturePayload, RuntimeMessage } from '../shared/types';
import { BRIDGE_EVENTS, parseBridgeEventDetail } from './bridge-events';
import { getInjectedSessionDomRecorder } from './session-recorder-api';

export interface SessionCaptureOptions {
  /** A gravação começou ou parou nesta aba: o MAIN precisa saber (rede e console). */
  onRecordingChanged: (isRecording: boolean) => void;
}

function isConsoleEntry(value: unknown): value is SessionConsoleEntry {
  const entry = value as Partial<SessionConsoleEntry> | undefined;
  return typeof entry?.at === 'number' && typeof entry.text === 'string'
    && (entry.level === 'log' || entry.level === 'info' || entry.level === 'warn' || entry.level === 'error')
    && (entry.source === 'console' || entry.source === 'error' || entry.source === 'rejection');
}

export function installSessionCapture(options: SessionCaptureOptions): void {
  // Só o frame principal: o rrweb já grava o conteúdo de iframes da mesma origem a partir dele.
  if (window !== window.top) return;

  let target: SessionRecordingTarget | undefined;
  let buffer: SessionBatch = createEmptySessionBatch();
  let stopDomRecording: (() => void) | undefined;
  let flushTimer: number | undefined;
  let durationLimitTimer: number | undefined;

  function sendMessageToExtension(message: RuntimeMessage): void {
    // Extensão recarregada: este content script ficou órfão e o envio falha. Ignora.
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  function takeBuffer(): SessionBatch {
    const batch = buffer;
    buffer = createEmptySessionBatch();
    return batch;
  }

  function sendBufferToExtension(): void {
    if (!target || isSessionBatchEmpty(buffer)) return;
    sendMessageToExtension({ type: 'saveSessionBatch', sessionId: target.sessionId, batch: takeBuffer() });
  }

  async function startDomRecordingForTarget(next: SessionRecordingTarget): Promise<void> {
    try {
      if (!getInjectedSessionDomRecorder()) {
        const message: RuntimeMessage = { type: 'injectSessionRecorder' };
        await chrome.runtime.sendMessage(message);
      }
      const recorder = getInjectedSessionDomRecorder();
      // A gravação pode ter parado enquanto o gravador era injetado.
      if (!recorder || target?.sessionId !== next.sessionId) return;
      stopDomRecording = recorder.startDomRecording({ isMasked: next.isMasked, onEvent: (event) => buffer.dom.push(event) });
    } catch {
      // Sem vídeo (página sem acesso, gravador falhou): rede e console continuam.
    }
  }

  function startSessionRecording(next: SessionRecordingTarget): void {
    if (target?.sessionId === next.sessionId) return;
    stopSessionRecording();
    target = next;
    options.onRecordingChanged(true);
    flushTimer = window.setInterval(sendBufferToExtension, SESSION_FLUSH_INTERVAL_MS);
    // Limite de duração: para sozinha mesmo se a página ficar parada (sem lotes chegando ao service worker).
    durationLimitTimer = window.setTimeout(() => {
      sendBufferToExtension();
      sendMessageToExtension({ type: 'stopSessionRecording', reason: 'duration' });
    }, Math.max(0, next.startedAt + SESSION_MAX_DURATION_MS - Date.now()));
    void startDomRecordingForTarget(next);
  }

  /** Para tudo e devolve o que ainda não tinha sido enviado. */
  function stopSessionRecording(): SessionBatch {
    window.clearInterval(flushTimer);
    window.clearTimeout(durationLimitTimer);
    try {
      stopDomRecording?.();
    } catch {
      // O rrweb já pode ter parado sozinho (página descarregando).
    }
    stopDomRecording = undefined;
    const lastBatch = takeBuffer();
    if (target) {
      target = undefined;
      options.onRecordingChanged(false);
    }
    return lastBatch;
  }

  document.addEventListener(BRIDGE_EVENTS.consoleCaptured, (event) => {
    if (!target) return;
    const entry = parseBridgeEventDetail<unknown>(event);
    if (isConsoleEntry(entry)) buffer.console.push(convertConsoleMessageToSessionEntry(entry, target.isMasked));
  });

  document.addEventListener(BRIDGE_EVENTS.exchangeCaptured, (event) => {
    if (!target) return;
    const capture = parseBridgeEventDetail<PageCapturePayload>(event);
    if (!capture?.exchange?.request) return;
    const exchange = { ...capture.exchange, id: crypto.randomUUID() };
    buffer.network.push(convertExchangeToSessionEntry(exchange, capture.bodies ?? {}, target.isMasked));
  });

  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type === 'sessionRecordingChanged') {
      if (message.target) startSessionRecording(message.target);
      else stopSessionRecording();
    }
    if (message.type === 'stopSessionRecordingInTab') sendResponse(stopSessionRecording());
  });

  // Navegação ou aba fechando: manda o que juntou (melhor-esforço; a página nova continua a sessão).
  window.addEventListener('pagehide', sendBufferToExtension);

  // Página nova numa aba que já estava gravando (navegação, recarga): continua a mesma sessão.
  const request: RuntimeMessage = { type: 'getSessionRecordingForSender' };
  chrome.runtime.sendMessage(request)
    .then((reply: SessionRecordingTarget | null | undefined) => {
      if (reply && typeof reply.sessionId === 'string') startSessionRecording(reply);
    })
    .catch(() => undefined);
}
