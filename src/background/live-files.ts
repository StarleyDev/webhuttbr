/**
 * Leitura dos arquivos locais sempre atualizados no service worker (o FileSystemFileHandle guardado
 * no IndexedDB funciona em workers). A cada requisição que usa a regra, confere o arquivo; só lê os
 * bytes de novo quando `lastModified` ou o tamanho mudaram. A situação (última leitura, erro) vai para
 * `STORAGE_KEYS.liveFiles` só quando muda, para o painel mostrar sem gravar no storage a cada requisição.
 *
 * Falhou (permissão, arquivo sumiu): devolve o último conteúdo lido nesta vida do worker; sem ele,
 * null, e o motor serve a cópia guardada na regra.
 */
import { encodeBytesToBase64 } from '../shared/base64';
import { FILE_BODY_MAX_BYTES } from '../shared/file-body';
import { getLiveFileErrorKind, getLiveFileIdOfResponse } from '../shared/live-file';
import { getLiveFileStatuses, saveLiveFileStatus } from '../shared/live-file-status';
import { getLiveFileHandle, getLiveFilePermission } from '../shared/live-file-handles';
import { buildPageRulesPayload } from '../shared/page-rules';
import { resolveRuleForHit } from '../shared/response-sequence';
import type { LiveFileContent, LiveFileErrorKind, LiveFileStatus } from '../shared/types';
import { getCachedListenState } from './capture-recorder';
import { getCachedRules, getCachedSettings } from './rules-cache';

interface CachedLiveFile {
  size: number;
  lastModified: number;
  content: LiveFileContent;
}

const contentByFileId = new Map<string, CachedLiveFile>();
/** Última situação gravada no storage, para só gravar quando mudar. */
const statusByFileId = new Map<string, LiveFileStatus>();
/** Leitura em andamento por arquivo: requisições simultâneas esperam a mesma. */
const readingByFileId = new Map<string, Promise<LiveFileContent | null>>();

function isSameStatus(a: LiveFileStatus | undefined, b: LiveFileStatus): boolean {
  return !!a && a.name === b.name && a.size === b.size && a.lastModified === b.lastModified && a.readAt === b.readAt
    && a.error === b.error && a.errorMessage === b.errorMessage;
}

async function recordLiveFileStatus(fileId: string, status: LiveFileStatus): Promise<void> {
  if (!statusByFileId.has(fileId)) {
    const saved = (await getLiveFileStatuses())[fileId];
    if (saved) statusByFileId.set(fileId, saved);
  }
  if (isSameStatus(statusByFileId.get(fileId), status)) return;
  statusByFileId.set(fileId, status);
  await saveLiveFileStatus(fileId, status);
}

async function recordLiveFileError(fileId: string, kind: LiveFileErrorKind, message: string): Promise<void> {
  const previous = statusByFileId.get(fileId) ?? (await getLiveFileStatuses())[fileId];
  // Mesmo erro de antes: mantém o horário (não grava de novo a cada requisição).
  if (previous?.error === kind && previous.errorMessage === message) return;
  await recordLiveFileStatus(fileId, {
    name: previous?.name ?? '', size: previous?.size ?? 0, lastModified: previous?.lastModified ?? 0, readAt: previous?.readAt ?? 0,
    error: kind, errorMessage: message, errorAt: Date.now(),
  });
}

async function readLiveFileFromDisk(fileId: string): Promise<LiveFileContent | null> {
  const cached = contentByFileId.get(fileId);
  try {
    const handle = await getLiveFileHandle(fileId);
    if (!handle) {
      await recordLiveFileError(fileId, 'notFound', 'handle');
      return cached?.content ?? null;
    }
    if (await getLiveFilePermission(handle) !== 'granted') {
      await recordLiveFileError(fileId, 'permission', 'prompt');
      return cached?.content ?? null;
    }
    const file = await handle.getFile();
    if (cached && cached.lastModified === file.lastModified && cached.size === file.size) {
      const status = statusByFileId.get(fileId);
      if (status?.error) await recordLiveFileStatus(fileId, { name: file.name, size: file.size, lastModified: file.lastModified, readAt: status.readAt });
      return cached.content;
    }
    if (file.size > FILE_BODY_MAX_BYTES) {
      await recordLiveFileError(fileId, 'tooLarge', String(file.size));
      return cached?.content ?? null;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const content: LiveFileContent = { name: file.name, mimeType: file.type, dataBase64: encodeBytesToBase64(bytes), lastModified: file.lastModified };
    contentByFileId.set(fileId, { size: file.size, lastModified: file.lastModified, content });
    await recordLiveFileStatus(fileId, { name: file.name, size: file.size, lastModified: file.lastModified, readAt: Date.now() });
    return content;
  } catch (error) {
    await recordLiveFileError(fileId, getLiveFileErrorKind(error), error instanceof Error ? error.message : String(error)).catch(() => undefined);
    return cached?.content ?? null;
  }
}

/** Conteúdo atual do arquivo (relido do disco se mudou). Nunca lança. */
export function getLiveFileContent(fileId: string): Promise<LiveFileContent | null> {
  const running = readingByFileId.get(fileId);
  if (running) return running;
  const reading = readLiveFileFromDisk(fileId).finally(() => readingByFileId.delete(fileId));
  readingByFileId.set(fileId, reading);
  return reading;
}

/** Painel: relê agora (depois de reautorizar ou escolher o arquivo) e devolve a situação. */
export async function refreshLiveFileNow(fileId: string): Promise<LiveFileStatus | null> {
  contentByFileId.delete(fileId);
  await getLiveFileContent(fileId);
  return statusByFileId.get(fileId) ?? (await getLiveFileStatuses())[fileId] ?? null;
}

/**
 * Pedido do motor página: só para regra que vale na aba que pediu, no passo da sequência da
 * chamada; o handle e o id do arquivo nunca saem do service worker.
 */
export async function getLiveFileContentForTab(tabId: number, ruleId: string, hitCount: number): Promise<LiveFileContent | null> {
  const [rules, settings, listenState] = await Promise.all([getCachedRules(), getCachedSettings(), getCachedListenState()]);
  const isRuleForTab = buildPageRulesPayload(tabId, rules, settings, listenState).rules.some((rule) => rule.id === ruleId);
  const rule = isRuleForTab ? rules.find((r) => r.id === ruleId) : undefined;
  if (!rule) return null;
  const fileId = getLiveFileIdOfResponse(resolveRuleForHit(rule, Math.max(1, Math.floor(hitCount))));
  return fileId ? getLiveFileContent(fileId) : null;
}
