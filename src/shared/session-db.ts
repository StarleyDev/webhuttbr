/**
 * Sessões gravadas em IndexedDB (banco próprio, separado das gravações da Escuta). Os metadados
 * ficam numa store e os lotes de eventos em outra: a lista carrega rápido mesmo com sessões grandes.
 * O service worker grava; o painel e o popup leem o mesmo banco (mesma origem da extensão).
 */
import { mergeSessionBatches, type SessionBatch, type SessionData, type SessionMeta } from './session-recording';

const DB_NAME = 'webhutt-sessions';
const DB_VERSION = 1;
const SESSIONS_STORE = 'sessions';
const CHUNKS_STORE = 'chunks';

/** Canal para o painel e o popup acompanharem a gravação ao vivo. */
export const SESSION_CHANNEL_NAME = 'webhutt-sessions';
export type SessionChannelMessage =
  | { type: 'sessionUpdated'; meta: SessionMeta }
  | { type: 'sessionsRemoved' };

interface SessionChunk extends SessionBatch {
  sessionId: string;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openSessionDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(SESSIONS_STORE, { keyPath: 'id' }).createIndex('startedAt', 'startedAt');
      db.createObjectStore(CHUNKS_STORE, { autoIncrement: true }).createIndex('sessionId', 'sessionId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = undefined;
      reject(request.error);
    };
  });
  return dbPromise;
}

function waitForTransaction(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function getRequestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveSessionMeta(meta: SessionMeta): Promise<void> {
  const db = await openSessionDb();
  const transaction = db.transaction(SESSIONS_STORE, 'readwrite');
  transaction.objectStore(SESSIONS_STORE).put(meta);
  await waitForTransaction(transaction);
}

/** Grava um lote e os metadados atualizados juntos (ou nenhum dos dois). */
export async function saveSessionChunk(meta: SessionMeta, batch: SessionBatch): Promise<void> {
  const db = await openSessionDb();
  const transaction = db.transaction([SESSIONS_STORE, CHUNKS_STORE], 'readwrite');
  const chunk: SessionChunk = { sessionId: meta.id, ...batch };
  transaction.objectStore(CHUNKS_STORE).add(chunk);
  transaction.objectStore(SESSIONS_STORE).put(meta);
  await waitForTransaction(transaction);
}

export async function getSessionMeta(sessionId: string): Promise<SessionMeta | undefined> {
  const db = await openSessionDb();
  const store = db.transaction(SESSIONS_STORE).objectStore(SESSIONS_STORE);
  return getRequestResult(store.get(sessionId) as IDBRequest<SessionMeta | undefined>);
}

/** Todas as sessões, da mais nova para a mais antiga (sem os eventos). */
export async function getSessionMetas(): Promise<SessionMeta[]> {
  const db = await openSessionDb();
  const store = db.transaction(SESSIONS_STORE).objectStore(SESSIONS_STORE);
  const metas = await getRequestResult(store.index('startedAt').getAll() as IDBRequest<SessionMeta[]>);
  return metas.reverse();
}

/** Sessão completa (metadados e eventos), ou undefined se não existir mais. */
export async function getSessionData(sessionId: string): Promise<SessionData | undefined> {
  const db = await openSessionDb();
  const transaction = db.transaction([SESSIONS_STORE, CHUNKS_STORE]);
  const metaRequest = transaction.objectStore(SESSIONS_STORE).get(sessionId) as IDBRequest<SessionMeta | undefined>;
  const chunksRequest = transaction.objectStore(CHUNKS_STORE).index('sessionId').getAll(sessionId) as IDBRequest<SessionChunk[]>;
  await waitForTransaction(transaction);
  const meta = metaRequest.result;
  if (!meta) return undefined;
  return { meta, ...mergeSessionBatches(chunksRequest.result) };
}

export async function removeSession(sessionId: string): Promise<void> {
  const db = await openSessionDb();
  const transaction = db.transaction([SESSIONS_STORE, CHUNKS_STORE], 'readwrite');
  transaction.objectStore(SESSIONS_STORE).delete(sessionId);
  const cursorRequest = transaction.objectStore(CHUNKS_STORE).index('sessionId').openKeyCursor(IDBKeyRange.only(sessionId));
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    transaction.objectStore(CHUNKS_STORE).delete(cursor.primaryKey);
    cursor.continue();
  };
  await waitForTransaction(transaction);
}

/** Apaga todas as sessões, menos a que está gravando (se houver). */
export async function clearSessions(keepSessionId?: string): Promise<void> {
  const metas = await getSessionMetas();
  for (const meta of metas) {
    if (meta.id !== keepSessionId) await removeSession(meta.id);
  }
}
