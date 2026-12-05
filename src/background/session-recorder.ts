/**
 * Gravação de sessão no service worker: começa e para a gravação, recebe os lotes do content
 * script (DOM, rede e console), aplica os limites de duração e tamanho e grava no IndexedDB.
 * As requisições do motor CDP (Escuta completa na aba) entram direto daqui.
 */
import { isListeningOnTab } from '../shared/page-rules';
import { SESSION_CHANNEL_NAME, getSessionMeta, saveSessionChunk, saveSessionMeta, type SessionChannelMessage } from '../shared/session-db';
import {
  SESSION_MAX_BYTES, SESSION_MAX_DURATION_MS, addSessionBatchToMeta, convertExchangeToSessionEntry, createEmptySessionBatch,
  finishSessionMeta, getExceededSessionLimit, getSessionBatchSize, isSessionBatchEmpty, removeSessionEventsAfter,
  type SessionBatch, type SessionMeta, type SessionRecordingState, type SessionRecordingTarget, type SessionStopReason,
} from '../shared/session-recording';
import { getPrivacySettings, getSessionRecordingState, removeSessionRecordingState, saveSessionRecordingState } from '../shared/storage';
import type { CapturedExchange, CapturedExchangeBodies, RuntimeMessage } from '../shared/types';
import { getCachedListenState } from './capture-recorder';

const sessionChannel = new BroadcastChannel(SESSION_CHANNEL_NAME);
/** Quanto o service worker espera o content script devolver o último lote ao parar. */
const FINAL_BATCH_TIMEOUT_MS = 2000;
/** Lotes que chegam logo depois da parada (já estavam a caminho) ainda entram na sessão. */
const LATE_BATCH_GRACE_MS = 5000;

/** Sessões paradas há pouco: id → aba e hora da parada. */
const recentlyStoppedSessions = new Map<string, { tabId: number; stoppedAt: number }>();

/**
 * Fila única: começar, parar e gravar lotes nunca se cruzam (dois lotes ao mesmo tempo somariam
 * o tamanho a partir do mesmo valor; parar no meio de uma gravação perderia o lote).
 */
let sessionQueue: Promise<unknown> = Promise.resolve();

function runInSessionQueue<T>(task: () => Promise<T>): Promise<T> {
  const result = sessionQueue.then(task);
  sessionQueue = result.catch(() => undefined);
  return result;
}

function broadcastSessionMeta(meta: SessionMeta): void {
  const message: SessionChannelMessage = { type: 'sessionUpdated', meta };
  sessionChannel.postMessage(message);
}

function convertStateToTarget(state: SessionRecordingState): SessionRecordingTarget {
  return { sessionId: state.sessionId, startedAt: state.startedAt, isMasked: state.isMasked };
}

/** Avisa o frame principal da aba que a gravação começou ou parou. */
async function sendSessionTargetToTab(tabId: number, target: SessionRecordingTarget | null): Promise<void> {
  const message: RuntimeMessage = { type: 'sessionRecordingChanged', target };
  await chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined);
}

/** Pede o último lote ao content script (que para de gravar); sem resposta a tempo, segue sem ele. */
async function getFinalBatchFromTab(tabId: number): Promise<SessionBatch | undefined> {
  const message: RuntimeMessage = { type: 'stopSessionRecordingInTab' };
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), FINAL_BATCH_TIMEOUT_MS));
  const reply = chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined) as Promise<SessionBatch | undefined>;
  const batch = await Promise.race([reply, timeout]);
  return batch && Array.isArray(batch.dom) ? batch : undefined;
}

/** Grava o lote (cortado no fim permitido) e devolve o limite estourado, se houver. */
async function appendBatchToSession(
  state: SessionRecordingState | undefined,
  meta: SessionMeta,
  batch: SessionBatch,
): Promise<Extract<SessionStopReason, 'duration' | 'size'> | undefined> {
  const endAt = meta.startedAt + SESSION_MAX_DURATION_MS;
  const trimmed = removeSessionEventsAfter(batch, endAt);
  const countEvents = (b: SessionBatch) => b.dom.length + b.network.length + b.console.length;
  const wasTrimmed = countEvents(trimmed) !== countEvents(batch);
  if (isSessionBatchEmpty(trimmed)) return wasTrimmed && state ? 'duration' : undefined;
  const size = getSessionBatchSize(trimmed);
  // Passaria do tamanho máximo: o lote fica de fora e a gravação para.
  if (state && meta.sizeBytes + size > SESSION_MAX_BYTES) return 'size';
  const updated = addSessionBatchToMeta(meta, trimmed, size);
  await saveSessionChunk(updated, trimmed);
  broadcastSessionMeta(updated);
  if (!state) return undefined;
  if (wasTrimmed) return 'duration';
  return getExceededSessionLimit(state.startedAt, Date.now(), updated.sizeBytes);
}

/** Para a gravação atual (já dentro da fila). */
async function stopActiveSessionRecording(reason: SessionStopReason, onlyTabId?: number): Promise<SessionMeta | undefined> {
  const state = await getSessionRecordingState();
  if (!state || (onlyTabId !== undefined && state.tabId !== onlyTabId)) return undefined;
  const finalBatch = reason === 'tabClosed' ? undefined : await getFinalBatchFromTab(state.tabId);
  await removeSessionRecordingState();
  recentlyStoppedSessions.set(state.sessionId, { tabId: state.tabId, stoppedAt: Date.now() });
  let meta = await getSessionMeta(state.sessionId);
  if (!meta) return undefined;
  if (finalBatch) {
    // O limite já está sendo aplicado: só corta o que passou do fim.
    await appendBatchToSession(undefined, meta, finalBatch);
    meta = (await getSessionMeta(state.sessionId)) ?? meta;
  }
  const finished = finishSessionMeta(meta, Date.now(), reason);
  await saveSessionMeta(finished);
  broadcastSessionMeta(finished);
  if (reason !== 'tabClosed') await sendSessionTargetToTab(state.tabId, null);
  return finished;
}

/** Começa a gravar a aba (parando a gravação que houver em outra aba). */
export function startSessionRecording(tabId: number): Promise<SessionMeta> {
  return runInSessionQueue(async () => {
    await stopActiveSessionRecording('user');
    const [tab, privacy] = await Promise.all([chrome.tabs.get(tabId), getPrivacySettings()]);
    const startedAt = Date.now();
    const state: SessionRecordingState = { sessionId: crypto.randomUUID(), tabId, startedAt, isMasked: privacy.maskSensitiveData };
    const meta: SessionMeta = {
      id: state.sessionId, tabId, title: tab.title ?? '', url: tab.url ?? '', startedAt, durationMs: 0, sizeBytes: 0,
      domEventCount: 0, networkCount: 0, consoleCount: 0, isMasked: state.isMasked,
    };
    await saveSessionMeta(meta);
    await saveSessionRecordingState(state);
    broadcastSessionMeta(meta);
    await sendSessionTargetToTab(tabId, convertStateToTarget(state));
    return meta;
  });
}

/** Para a gravação; com `onlyTabId`, só se for a gravação dessa aba. */
export function stopSessionRecording(reason: SessionStopReason, onlyTabId?: number): Promise<SessionMeta | undefined> {
  return runInSessionQueue(() => stopActiveSessionRecording(reason, onlyTabId));
}

/** Gravação desta aba que o content script deve seguir (só o frame principal); null = nenhuma. */
export async function getSessionRecordingTargetForFrame(tabId: number, frameId: number | undefined): Promise<SessionRecordingTarget | null> {
  if (frameId !== 0) return null;
  const state = await getSessionRecordingState();
  if (!state || state.tabId !== tabId) return null;
  // Aba que ficou parada (sem lotes) depois do limite: fecha a sessão agora.
  if (Date.now() - state.startedAt >= SESSION_MAX_DURATION_MS) {
    void stopSessionRecording('duration');
    return null;
  }
  return convertStateToTarget(state);
}

/** Injeta o gravador do DOM (rrweb) no frame principal: ele só existe na aba enquanto grava. */
export async function injectSessionRecorderIntoFrame(tabId: number, frameId: number | undefined): Promise<boolean> {
  const state = await getSessionRecordingState();
  if (!state || state.tabId !== tabId || frameId !== 0) return false;
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['session-recorder.js'], world: 'ISOLATED' });
  return true;
}

/** Lote vindo do content script da aba. */
export function saveSessionBatchFromTab(tabId: number, sessionId: string, batch: SessionBatch): Promise<void> {
  return runInSessionQueue(async () => {
    const state = await getSessionRecordingState();
    const isActive = state?.sessionId === sessionId && state.tabId === tabId;
    const recent = recentlyStoppedSessions.get(sessionId);
    const isLate = !isActive && recent?.tabId === tabId && Date.now() - recent.stoppedAt < LATE_BATCH_GRACE_MS;
    if (!isActive && !isLate) return;
    const meta = await getSessionMeta(sessionId);
    if (!meta) return;
    // Com a Escuta completa (CDP) na aba, a rede vem do CDP: as do motor página seriam repetidas.
    const isCdpListening = isListeningOnTab(await getCachedListenState(), tabId, 'cdp');
    const network = isCdpListening ? batch.network.filter((entry) => entry.source !== 'page') : batch.network;
    const exceeded = await appendBatchToSession(isActive ? state : undefined, meta, { ...batch, network });
    if (isActive && exceeded) await stopActiveSessionRecording(exceeded);
  });
}

/** Requisição gravada pelo CDP: entra na sessão se for da aba que está gravando. */
export function saveCdpExchangeToSession(exchange: CapturedExchange, bodies: CapturedExchangeBodies): Promise<void> {
  if (exchange.source !== 'cdp') return Promise.resolve();
  return runInSessionQueue(async () => {
    const state = await getSessionRecordingState();
    if (!state || state.tabId !== exchange.tabId) return;
    const meta = await getSessionMeta(state.sessionId);
    if (!meta) return;
    const batch = { ...createEmptySessionBatch(), network: [convertExchangeToSessionEntry(exchange, bodies, state.isMasked)] };
    const exceeded = await appendBatchToSession(state, meta, batch);
    if (exceeded) await stopActiveSessionRecording(exceeded);
  });
}

/** Aba que estava gravando fechou: a sessão termina com o que já chegou. */
export async function stopSessionRecordingOnClosedTab(tabId: number): Promise<void> {
  const state = await getSessionRecordingState();
  if (state?.tabId === tabId) await stopSessionRecording('tabClosed');
}
