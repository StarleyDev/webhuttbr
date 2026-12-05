/**
 * Acesso à pasta do projeto pelo File System Access (`showDirectoryPicker`). O handle da pasta
 * fica no IndexedDB (o chrome.storage não guarda handles) e o navegador pode pedir de novo a
 * autorização (ex.: depois de reiniciar): `getProjectFolderPermission` só consulta, sem perguntar;
 * `requestProjectFolderPermission` pergunta e precisa do clique do usuário.
 *
 * A extensão lê e grava só dentro de `.webhutt/` (criada se faltar). Se o usuário escolher a
 * própria `.webhutt`, usa ela.
 */
import { PROJECT_FOLDER_NAME, README_FILE_NAME, isProjectFolderDataFile } from '../shared/project-folder-files';

const DATABASE_NAME = 'webhutt-project-folder';
const STORE_NAME = 'handles';
const HANDLE_KEY = 'project';

/** Partes do File System Access que o lib.dom do TypeScript ainda não tem. */
interface PermissionAwareHandle {
  queryPermission?: (descriptor: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'readwrite' }) => Promise<PermissionState>;
}

type DirectoryPicker = (options?: { mode?: 'readwrite'; id?: string }) => Promise<FileSystemDirectoryHandle>;

type IterableDirectoryHandle = FileSystemDirectoryHandle & { values: () => AsyncIterable<FileSystemHandle> };

function openHandleDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function runHandleTransaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await openHandleDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(database.transaction(STORE_NAME, mode).objectStore(STORE_NAME));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

export async function getSavedProjectFolderHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    const handle = await runHandleTransaction('readonly', (store) => store.get(HANDLE_KEY) as IDBRequest<FileSystemDirectoryHandle | undefined>);
    return handle && handle.kind === 'directory' ? handle : undefined;
  } catch {
    return undefined;
  }
}

export async function saveProjectFolderHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  await runHandleTransaction('readwrite', (store) => store.put(handle, HANDLE_KEY));
}

export async function removeProjectFolderHandle(): Promise<void> {
  await runHandleTransaction('readwrite', (store) => store.delete(HANDLE_KEY));
}

export function isProjectFolderPickerAvailable(): boolean {
  return typeof (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker === 'function';
}

/** Abre o seletor de pasta do sistema. Cancelado = undefined. */
export async function pickProjectFolder(): Promise<FileSystemDirectoryHandle | undefined> {
  const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  if (!picker) return undefined;
  try {
    return await picker({ mode: 'readwrite', id: 'webhutt-project' });
  } catch (error) {
    if ((error as DOMException)?.name === 'AbortError') return undefined;
    throw error;
  }
}

/** Situação da autorização, sem perguntar ao usuário. Handle sem a API (OPFS) = concedida. */
export async function getProjectFolderPermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  const query = (handle as unknown as PermissionAwareHandle).queryPermission;
  if (!query) return 'granted';
  try {
    return await query.call(handle, { mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

/** Pede a autorização (precisa do clique do usuário). */
export async function requestProjectFolderPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const request = (handle as unknown as PermissionAwareHandle).requestPermission;
  if (!request) return true;
  return (await request.call(handle, { mode: 'readwrite' })) === 'granted';
}

/** A pasta `.webhutt` dentro da escolhida (ou a própria, se o usuário escolheu ela). */
export async function getWebhuttDirectory(root: FileSystemDirectoryHandle, isCreated: boolean): Promise<FileSystemDirectoryHandle | undefined> {
  if (root.name === PROJECT_FOLDER_NAME) return root;
  try {
    return await root.getDirectoryHandle(PROJECT_FOLDER_NAME, { create: isCreated });
  } catch (error) {
    if ((error as DOMException)?.name === 'NotFoundError') return undefined;
    throw error;
  }
}

/** Texto dos arquivos que a extensão usa (dados + README). */
export async function readProjectFolderFiles(directory: FileSystemDirectoryHandle): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of (directory as IterableDirectoryHandle).values()) {
    if (entry.kind !== 'file' || !(isProjectFolderDataFile(entry.name) || entry.name === README_FILE_NAME)) continue;
    const file = await (entry as FileSystemFileHandle).getFile();
    files.set(entry.name, await file.text());
  }
  return files;
}

export async function writeProjectFolderFile(directory: FileSystemDirectoryHandle, fileName: string, text: string): Promise<void> {
  const handle = await directory.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  await writable.write(text);
  await writable.close();
}

export async function removeProjectFolderFile(directory: FileSystemDirectoryHandle, fileName: string): Promise<void> {
  try {
    await directory.removeEntry(fileName);
  } catch (error) {
    if ((error as DOMException)?.name !== 'NotFoundError') throw error;
  }
}
