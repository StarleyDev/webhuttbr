/**
 * Gravações do modo escuta em IndexedDB (origem da extensão: o service worker grava e
 * o painel lê o mesmo banco). Metadados e bodies ficam em stores separadas para a
 * lista carregar rápido mesmo com respostas grandes.
 */
import type { CapturedExchange, CapturedExchangeBodies } from './types';

const DB_NAME = 'webhutt-capture';
const DB_VERSION = 1;
const EXCHANGES_STORE = 'exchanges';
const BODIES_STORE = 'bodies';
export const CAPTURE_LIMIT = 2000;

/** Canal para avisar o painel em tempo real (funciona entre service worker e páginas da extensão). */
export const CAPTURE_CHANNEL_NAME = 'webhutt-capture';
export type CaptureChannelMessage =
  | { type: 'exchangeAdded'; exchange: CapturedExchange }
  /** Gravação que pode já existir (conexão WebSocket/SSE atualizada): substitui pelo id ou acrescenta. */
  | { type: 'exchangeUpdated'; exchange: CapturedExchange }
  | { type: 'exchangesCleared' };

let dbPromise: Promise<IDBDatabase> | undefined;

function openCaptureDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(EXCHANGES_STORE, { keyPath: 'id' }).createIndex('startedAt', 'startedAt');
      db.createObjectStore(BODIES_STORE, { keyPath: 'id' });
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

/** Apaga as gravações mais antigas além do limite. */
async function removeOldestExchanges(db: IDBDatabase): Promise<void> {
  const transaction = db.transaction([EXCHANGES_STORE, BODIES_STORE], 'readwrite');
  const exchanges = transaction.objectStore(EXCHANGES_STORE);
  const count = await getRequestResult(exchanges.count());
  let toRemove = count - CAPTURE_LIMIT;
  if (toRemove > 0) {
    const cursorRequest = exchanges.index('startedAt').openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor || toRemove <= 0) return;
      transaction.objectStore(BODIES_STORE).delete(cursor.primaryKey);
      cursor.delete();
      toRemove--;
      cursor.continue();
    };
  }
  await waitForTransaction(transaction);
}

let savesSinceTrim = 0;

export async function saveCapturedExchange(exchange: CapturedExchange, bodies: CapturedExchangeBodies): Promise<void> {
  const db = await openCaptureDb();
  const transaction = db.transaction([EXCHANGES_STORE, BODIES_STORE], 'readwrite');
  transaction.objectStore(EXCHANGES_STORE).put(exchange);
  if (bodies.requestBody !== undefined || bodies.responseBody !== undefined || bodies.streamMessages !== undefined) {
    transaction.objectStore(BODIES_STORE).put(bodies);
  }
  await waitForTransaction(transaction);
  if (++savesSinceTrim >= 50) {
    savesSinceTrim = 0;
    await removeOldestExchanges(db);
  }
}

/** Todas as gravações, da mais antiga para a mais nova (sem os bodies). */
export async function getCapturedExchanges(): Promise<CapturedExchange[]> {
  const db = await openCaptureDb();
  const store = db.transaction(EXCHANGES_STORE).objectStore(EXCHANGES_STORE);
  return getRequestResult(store.index('startedAt').getAll() as IDBRequest<CapturedExchange[]>);
}

export async function getCapturedExchangeBodies(id: string): Promise<CapturedExchangeBodies | undefined> {
  const db = await openCaptureDb();
  const store = db.transaction(BODIES_STORE).objectStore(BODIES_STORE);
  return getRequestResult(store.get(id) as IDBRequest<CapturedExchangeBodies | undefined>);
}

/** Bodies de várias gravações numa transação só (a busca no conteúdo lê em lotes). */
export async function getCapturedExchangeBodiesByIds(ids: string[]): Promise<Map<string, CapturedExchangeBodies>> {
  const db = await openCaptureDb();
  const store = db.transaction(BODIES_STORE).objectStore(BODIES_STORE);
  const found = await Promise.all(ids.map((id) => getRequestResult(store.get(id) as IDBRequest<CapturedExchangeBodies | undefined>)));
  const bodiesById = new Map<string, CapturedExchangeBodies>();
  found.forEach((bodies) => { if (bodies) bodiesById.set(bodies.id, bodies); });
  return bodiesById;
}

export async function clearCapturedExchanges(): Promise<void> {
  const db = await openCaptureDb();
  const transaction = db.transaction([EXCHANGES_STORE, BODIES_STORE], 'readwrite');
  transaction.objectStore(EXCHANGES_STORE).clear();
  transaction.objectStore(BODIES_STORE).clear();
  await waitForTransaction(transaction);
}
