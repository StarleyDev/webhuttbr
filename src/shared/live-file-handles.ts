/**
 * Handles dos arquivos locais sempre atualizados (FileSystemFileHandle) no IndexedDB da extensão.
 * O handle não cabe no chrome.storage (não é JSON), mas é serializável no IndexedDB, que painel e
 * service worker compartilham (mesma origem chrome-extension://).
 */
const DATABASE_NAME = 'webhutt-live-files';
const STORE_NAME = 'handles';

function openHandleDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function runHandleRequest<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const database = await openHandleDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const request = run(transaction.objectStore(STORE_NAME));
      transaction.oncomplete = () => resolve(request.result as T);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export function saveLiveFileHandle(fileId: string, handle: FileSystemFileHandle): Promise<void> {
  return runHandleRequest<void>('readwrite', (store) => store.put(handle, fileId));
}

export function getLiveFileHandle(fileId: string): Promise<FileSystemFileHandle | undefined> {
  return runHandleRequest<FileSystemFileHandle | undefined>('readonly', (store) => store.get(fileId));
}

export function removeLiveFileHandle(fileId: string): Promise<void> {
  return runHandleRequest<void>('readwrite', (store) => store.delete(fileId));
}

/** Ids de todos os handles guardados (para limpar os que nenhuma regra usa mais). */
export function getLiveFileHandleIds(): Promise<string[]> {
  return runHandleRequest<IDBValidKey[]>('readonly', (store) => store.getAllKeys()).then((keys) => keys.map(String));
}

/** Estado da permissão de leitura ('granted', 'prompt', 'denied'); sem a API = 'granted' (OPFS). */
export async function getLiveFilePermission(handle: FileSystemFileHandle): Promise<PermissionState> {
  const query = (handle as FileSystemFileHandle & { queryPermission?: (options: { mode: 'read' }) => Promise<PermissionState> }).queryPermission;
  if (!query) return 'granted';
  return query.call(handle, { mode: 'read' });
}

/** Pede a permissão de novo (precisa de um gesto do usuário: o clique em "Reautorizar"). */
export async function requestLiveFilePermission(handle: FileSystemFileHandle): Promise<PermissionState> {
  const request = (handle as FileSystemFileHandle & { requestPermission?: (options: { mode: 'read' }) => Promise<PermissionState> }).requestPermission;
  if (!request) return 'granted';
  return request.call(handle, { mode: 'read' });
}
