/**
 * Gravações salvas da Escuta (aba Gravações): uma cópia com nome do tráfego que a Escuta mostrava,
 * para criar um replay offline ou comparar duas capturas (ontem × hoje, staging × produção).
 * IndexedDB próprio (`webhutt-recordings`), separado do banco da Escuta: limpar a Escuta não apaga
 * as gravações salvas. Metadados e trocas ficam em stores separadas para a lista abrir rápido.
 */
import type { CapturedExchange, CapturedExchangeBodies } from './types';

const DB_NAME = 'webhutt-recordings';
const DB_VERSION = 1;
const RECORDINGS_STORE = 'recordings';
const ENTRIES_STORE = 'entries';

/** Gravação salva (sem as trocas). */
export interface SavedRecording {
  id: string;
  name: string;
  createdAt: number;
  exchangeCount: number;
  /** Soma dos bodies de resposta em texto/base64 (caracteres), para o aviso de tamanho. */
  totalBodySize: number;
  /** Origens (`https://api.exemplo.com`) das requisições, na ordem em que apareceram. */
  origins: string[];
}

/** Uma troca dentro da gravação: a requisição/resposta da Escuta e os bodies dela. */
export interface RecordingEntry {
  exchange: CapturedExchange;
  bodies?: CapturedExchangeBodies;
}

interface StoredRecordingEntry extends RecordingEntry {
  /** `<id da gravação>:<posição>` (chave da store). */
  key: string;
  recordingId: string;
  order: number;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openRecordingDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore(RECORDINGS_STORE, { keyPath: 'id' });
      db.createObjectStore(ENTRIES_STORE, { keyPath: 'key' }).createIndex('recordingId', 'recordingId');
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

function getOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Metadados de uma gravação nova a partir das trocas (puro: o teste unitário usa). */
export function buildSavedRecording(name: string, entries: RecordingEntry[], now = Date.now()): SavedRecording {
  const origins: string[] = [];
  let totalBodySize = 0;
  for (const { exchange, bodies } of entries) {
    const origin = getOrigin(exchange.request.url);
    if (origin && !origins.includes(origin)) origins.push(origin);
    totalBodySize += (bodies?.responseBody?.length ?? 0) + (bodies?.responseBodyBase64?.length ?? 0);
  }
  return { id: crypto.randomUUID(), name, createdAt: now, exchangeCount: entries.length, totalBodySize, origins };
}

/** Salva as trocas (na ordem dada) como uma gravação nova com nome. */
export async function saveRecording(name: string, entries: RecordingEntry[]): Promise<SavedRecording> {
  const recording = buildSavedRecording(name, entries);
  const db = await openRecordingDb();
  const transaction = db.transaction([RECORDINGS_STORE, ENTRIES_STORE], 'readwrite');
  transaction.objectStore(RECORDINGS_STORE).put(recording);
  const store = transaction.objectStore(ENTRIES_STORE);
  entries.forEach((entry, order) => {
    const stored: StoredRecordingEntry = { key: `${recording.id}:${order}`, recordingId: recording.id, order, ...entry };
    store.put(stored);
  });
  await waitForTransaction(transaction);
  return recording;
}

/** Gravações salvas, a mais nova primeiro. */
export async function getRecordings(): Promise<SavedRecording[]> {
  const db = await openRecordingDb();
  const store = db.transaction(RECORDINGS_STORE).objectStore(RECORDINGS_STORE);
  const recordings = await getRequestResult(store.getAll() as IDBRequest<SavedRecording[]>);
  return recordings.sort((a, b) => b.createdAt - a.createdAt);
}

/** Trocas de uma gravação, na ordem em que foram salvas. */
export async function getRecordingEntries(recordingId: string): Promise<RecordingEntry[]> {
  const db = await openRecordingDb();
  const index = db.transaction(ENTRIES_STORE).objectStore(ENTRIES_STORE).index('recordingId');
  const stored = await getRequestResult(index.getAll(recordingId) as IDBRequest<StoredRecordingEntry[]>);
  return stored.sort((a, b) => a.order - b.order).map(({ exchange, bodies }) => ({ exchange, bodies }));
}

export async function renameRecording(recordingId: string, name: string): Promise<void> {
  const db = await openRecordingDb();
  const transaction = db.transaction(RECORDINGS_STORE, 'readwrite');
  const store = transaction.objectStore(RECORDINGS_STORE);
  const recording = await getRequestResult(store.get(recordingId) as IDBRequest<SavedRecording | undefined>);
  if (recording) store.put({ ...recording, name });
  await waitForTransaction(transaction);
}

export async function removeRecording(recordingId: string): Promise<void> {
  const db = await openRecordingDb();
  const transaction = db.transaction([RECORDINGS_STORE, ENTRIES_STORE], 'readwrite');
  transaction.objectStore(RECORDINGS_STORE).delete(recordingId);
  const index = transaction.objectStore(ENTRIES_STORE).index('recordingId');
  const cursorRequest = index.openKeyCursor(IDBKeyRange.only(recordingId));
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    transaction.objectStore(ENTRIES_STORE).delete(cursor.primaryKey);
    cursor.continue();
  };
  await waitForTransaction(transaction);
}
