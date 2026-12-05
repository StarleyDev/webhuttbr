/** Situação dos arquivos locais sempre atualizados (`STORAGE_KEYS.liveFiles`): só o service worker grava. */
import { STORAGE_KEYS } from './storage';
import type { LiveFileStatus } from './types';

export async function getLiveFileStatuses(): Promise<Record<string, LiveFileStatus>> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.liveFiles);
  return (data[STORAGE_KEYS.liveFiles] as Record<string, LiveFileStatus> | undefined) ?? {};
}

/** Grava (ou remove, com undefined) a situação de um arquivo, sob trava. */
export async function saveLiveFileStatus(fileId: string, status: LiveFileStatus | undefined): Promise<void> {
  await navigator.locks.request(STORAGE_KEYS.liveFiles, async () => {
    const statuses = { ...(await getLiveFileStatuses()) };
    if (status) statuses[fileId] = status;
    else delete statuses[fileId];
    await chrome.storage.local.set({ [STORAGE_KEYS.liveFiles]: statuses });
  });
}
