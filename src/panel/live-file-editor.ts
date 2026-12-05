/**
 * "Arquivo sempre atualizado" no body Arquivo: escolhe o arquivo com showOpenFilePicker (File System
 * Access), guarda o handle no IndexedDB e liga a regra a ele (`liveFileId`). O service worker relê o
 * arquivo a cada requisição (background/live-files.ts); aqui aparecem o arquivo, a última leitura e
 * os erros, com "Reautorizar" quando o navegador pede a permissão de novo.
 */
import { encodeBytesToBase64 } from '../shared/base64';
import { createElement } from '../shared/dom';
import { FILE_BODY_MAX_BYTES, type FileBodyAction, formatByteSize } from '../shared/file-body';
import { getCurrentLanguage, t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { createLiveFileId } from '../shared/live-file';
import { getLiveFilePermission, getLiveFileHandle, removeLiveFileHandle, requestLiveFilePermission, saveLiveFileHandle } from '../shared/live-file-handles';
import { getLiveFileStatuses } from '../shared/live-file-status';
import { STORAGE_KEYS } from '../shared/storage';
import type { LiveFileErrorKind, LiveFileStatus, RuntimeMessage } from '../shared/types';

type OpenFilePicker = (options?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>;

const ERROR_KEYS: Record<LiveFileErrorKind, TranslationKey> = {
  permission: 'liveFile.errorPermission',
  notFound: 'liveFile.errorNotFound',
  tooLarge: 'liveFile.errorTooLarge',
  read: 'liveFile.errorRead',
};

/** O navegador oferece o seletor de arquivos com handle? (o Brave desliga por padrão). */
export function isLiveFilePickerAvailable(): boolean {
  return typeof (window as unknown as { showOpenFilePicker?: OpenFilePicker }).showOpenFilePicker === 'function';
}

/** Pede ao service worker para reler o arquivo agora; devolve a situação. */
async function refreshLiveFileInWorker(fileId: string): Promise<LiveFileStatus | null> {
  const message: RuntimeMessage = { type: 'refreshLiveFile', fileId };
  try {
    return (await chrome.runtime.sendMessage(message)) as LiveFileStatus | null;
  } catch {
    return null;
  }
}

/** Lê o arquivo agora no painel (a cópia que fica na regra) e liga a ação ao handle. */
async function linkActionToHandle(action: FileBodyAction, handle: FileSystemFileHandle): Promise<string | undefined> {
  const file = await handle.getFile();
  if (file.size > FILE_BODY_MAX_BYTES) {
    return t('editor.fileTooLarge', {
      size: formatByteSize(file.size, getCurrentLanguage()),
      max: formatByteSize(FILE_BODY_MAX_BYTES, getCurrentLanguage()),
    });
  }
  const fileId = createLiveFileId();
  await saveLiveFileHandle(fileId, handle);
  const previousId = action.liveFileId;
  action.name = file.name;
  action.mimeType = file.type;
  action.dataBase64 = encodeBytesToBase64(new Uint8Array(await file.arrayBuffer()));
  action.liveFileId = fileId;
  if (previousId) void removeLiveFileHandle(previousId).catch(() => undefined);
  await refreshLiveFileInWorker(fileId);
  return undefined;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(getCurrentLanguage(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Linha da situação: arquivo, última leitura e o erro (com "Reautorizar" quando é permissão). */
function renderLiveFileStatus(
  action: FileBodyAction, status: LiveFileStatus | undefined, isPermissionPending: boolean, onReauthorize: () => void,
): HTMLElement {
  const error = status?.error ?? (isPermissionPending ? 'permission' : undefined);
  return createElement('div', { class: 'stack live-file-status', 'data-live-file-error': error ?? '' },
    createElement('div', { class: 'small' },
      createElement('span', { class: 'mono live-file-name' }, status?.name || action.name || t('editor.fileUnnamed')),
      status?.readAt
        ? createElement('span', { class: 'muted live-file-read-at' },
            ` · ${t('liveFile.readAt', { time: formatTime(status.readAt), size: formatByteSize(status.size, getCurrentLanguage()) })}`)
        : createElement('span', { class: 'muted' }, ` · ${t('liveFile.notReadYet')}`),
    ),
    error
      ? createElement('div', { class: 'small status-error live-file-error', role: 'alert' },
          createIcon('warning', { size: 14 }),
          ` ${t(ERROR_KEYS[error])}${status?.errorAt ? ` (${formatTime(status.errorAt)})` : ''}`,
          error === 'permission'
            ? createElement('button', { type: 'button', class: 'btn btn-primary live-file-reauthorize', onclick: onReauthorize },
                createIcon('key-round', { size: 14 }), ` ${t('liveFile.reauthorize')}`)
            : null)
      : null,
  );
}

export interface LiveFileSectionOptions {
  action: FileBodyAction;
  onStructureChanged: () => void;
  showError: (message: string) => void;
}

/** Seção "Arquivo sempre atualizado" do editor do body Arquivo. */
export function renderLiveFileSection(options: LiveFileSectionOptions): HTMLElement {
  const { action } = options;
  const section = createElement('div', { class: 'stack live-file-section', 'data-live-file': action.liveFileId ?? '' });
  if (!isLiveFilePickerAvailable()) {
    section.append(createElement('div', { class: 'help live-file-unavailable' }, t('liveFile.unavailable')));
    return section;
  }
  const pick = async () => {
    try {
      const picker = (window as unknown as { showOpenFilePicker: OpenFilePicker }).showOpenFilePicker;
      const [handle] = await picker({ multiple: false });
      if (!handle) return;
      const problem = await linkActionToHandle(action, handle);
      if (problem) options.showError(problem);
      else options.onStructureChanged();
    } catch (error) {
      // Cancelar o seletor não é erro.
      if ((error as Error).name === 'AbortError') return;
      options.showError(t('editor.fileReadError', { error: (error as Error).message }));
    }
  };
  const pickButton = createElement('button', {
    type: 'button', class: `btn ${action.liveFileId ? '' : 'btn-primary'} live-file-pick`, onclick: () => void pick(),
  }, createIcon('file-symlink', { size: 14 }), ` ${action.liveFileId ? t('liveFile.change') : t('liveFile.pick')}`);

  if (!action.liveFileId) {
    section.append(
      createElement('div', { class: 'row wrap' }, pickButton),
      createElement('div', { class: 'help' }, t('liveFile.help')),
    );
    return section;
  }

  const fileId = action.liveFileId;
  const statusBox = createElement('div', { class: 'live-file-status-box', 'aria-live': 'polite' });
  let isPermissionPending = false;
  const drawStatus = async () => {
    const statuses = await getLiveFileStatuses().catch((): Record<string, LiveFileStatus> => ({}));
    const handle = await getLiveFileHandle(fileId).catch(() => undefined);
    isPermissionPending = handle ? (await getLiveFilePermission(handle).catch(() => 'granted' as PermissionState)) !== 'granted' : false;
    statusBox.replaceChildren(renderLiveFileStatus(action, statuses[fileId], isPermissionPending, () => void reauthorize()));
  };
  const reauthorize = async () => {
    const handle = await getLiveFileHandle(fileId).catch(() => undefined);
    if (!handle) {
      options.showError(t('liveFile.errorNotFound'));
      return;
    }
    try {
      if (await requestLiveFilePermission(handle) !== 'granted') return;
    } catch (error) {
      options.showError(t('editor.fileReadError', { error: (error as Error).message }));
      return;
    }
    await refreshLiveFileInWorker(fileId);
    await drawStatus();
  };
  const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (!section.isConnected) {
      chrome.storage.onChanged.removeListener(onStorageChanged);
      return;
    }
    if (area === 'local' && STORAGE_KEYS.liveFiles in changes) void drawStatus();
  };
  chrome.storage.onChanged.addListener(onStorageChanged);
  void drawStatus();

  section.append(
    createElement('div', { class: 'row wrap live-file-head' },
      createElement('span', { class: 'badge live-file-badge' }, createIcon('refresh-cw', { size: 12 }), ` ${t('liveFile.badge')}`),
      statusBox,
    ),
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn live-file-refresh', title: t('liveFile.refreshTitle'),
        onclick: async () => { await refreshLiveFileInWorker(fileId); await drawStatus(); },
      }, createIcon('refresh-cw', { size: 14 }), ` ${t('liveFile.refresh')}`),
      pickButton,
      createElement('button', {
        type: 'button', class: 'btn live-file-unlink', title: t('liveFile.unlinkTitle'),
        onclick: () => {
          // Fica a cópia lida por último; a regra para de seguir o arquivo.
          delete action.liveFileId;
          void removeLiveFileHandle(fileId).catch(() => undefined);
          options.onStructureChanged();
        },
      }, createIcon('unlink', { size: 14 }), ` ${t('liveFile.unlink')}`),
    ),
    createElement('div', { class: 'help' }, t('liveFile.linkedHelp')),
  );
  return section;
}
