/**
 * Sincronizar entre os computadores do usuário pelo `chrome.storage.sync` (a conta do navegador;
 * nenhum servidor nosso): o formato dos itens e as contas de cota. Funções puras (testadas em
 * tests/browser-sync.test.ts); quem lê e grava é shared/browser-sync-engine.ts.
 *
 * Cada entidade (ver sync-entities.ts) vira:
 * - `webhutt.sync.meta.<chave>`: { hash, updatedAt, chunks, encoding } — ou { deleted: true, updatedAt } (lápide);
 * - `webhutt.sync.data.<chave>.<n>`: o JSON da entidade em base64 (gzip quando fica menor), em
 *   pedaços que cabem no limite de 8 KB por item.
 *
 * Não há "manifesto" central: ele passaria de 8 KB com muitos grupos. Lápide é o único jeito de
 * apagar do outro lado; item ausente, vazio ou corrompido nunca apaga dado local.
 */
import { decodeBase64ToBytes, encodeBytesToBase64 } from './base64';

export const SYNC_META_PREFIX = 'webhutt.sync.meta.';
export const SYNC_DATA_PREFIX = 'webhutt.sync.data.';

/** Cotas do chrome.storage.sync (as mesmas de chrome.storage.sync.QUOTA_BYTES etc.). */
export const BROWSER_SYNC_QUOTA = {
  totalBytes: 102_400,
  itemBytes: 8_192,
  maxItems: 512,
  writesPerMinute: 120,
  writesPerHour: 1_800,
} as const;

/** Folga abaixo das cotas: o navegador conta alguns bytes a mais do que a conta daqui. */
const QUOTA_SAFETY_RATIO = 0.97;
/** Escritas que esta extensão se permite (bem abaixo do limite: outras abas/SW também gravam). */
const WRITES_PER_MINUTE_LIMIT = 60;
const WRITES_PER_HOUR_LIMIT = 900;
/** Lápides mais velhas que isso saem do sync (os outros computadores já tiveram tempo de ver). */
export const SYNC_TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type BrowserSyncEncoding = 'gzip' | 'plain';

export interface BrowserSyncMeta {
  hash: string;
  updatedAt: number;
  chunks: number;
  encoding: BrowserSyncEncoding;
}

export interface BrowserSyncTombstone {
  deleted: true;
  updatedAt: number;
}

export type BrowserSyncMetaItem = BrowserSyncMeta | BrowserSyncTombstone;

export function getSyncMetaKey(entityKey: string): string {
  return `${SYNC_META_PREFIX}${entityKey}`;
}

export function getSyncDataKey(entityKey: string, index: number): string {
  return `${SYNC_DATA_PREFIX}${entityKey}.${index}`;
}

/** Bytes de um item do jeito que o Chrome conta: tamanho da chave + JSON do valor. */
export function getSyncItemBytes(key: string, value: unknown): number {
  return new TextEncoder().encode(key).length + new TextEncoder().encode(JSON.stringify(value)).length;
}

export function getSyncItemsBytes(items: Record<string, unknown>): number {
  return Object.entries(items).reduce((total, [key, value]) => total + getSyncItemBytes(key, value), 0);
}

/** Meta lida do sync, conferida campo a campo (corrompida = undefined, ignorada). */
export function convertDataToSyncMeta(value: unknown): BrowserSyncMetaItem | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const meta = value as Record<string, unknown>;
  if (typeof meta.updatedAt !== 'number' || !Number.isFinite(meta.updatedAt)) return undefined;
  if (meta.deleted === true) return { deleted: true, updatedAt: meta.updatedAt };
  if (typeof meta.hash !== 'string' || !meta.hash) return undefined;
  if (typeof meta.chunks !== 'number' || !Number.isInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > BROWSER_SYNC_QUOTA.maxItems) return undefined;
  if (meta.encoding !== 'gzip' && meta.encoding !== 'plain') return undefined;
  return { hash: meta.hash, updatedAt: meta.updatedAt, chunks: meta.chunks, encoding: meta.encoding };
}

export function isSyncTombstone(meta: BrowserSyncMetaItem | undefined): meta is BrowserSyncTombstone {
  return !!meta && 'deleted' in meta;
}

/** Metas de todos os itens do sync, por chave de entidade. */
export function getSyncMetas(items: Record<string, unknown>): Map<string, BrowserSyncMetaItem> {
  const metas = new Map<string, BrowserSyncMetaItem>();
  for (const [key, value] of Object.entries(items)) {
    if (!key.startsWith(SYNC_META_PREFIX)) continue;
    const meta = convertDataToSyncMeta(value);
    if (meta) metas.set(key.slice(SYNC_META_PREFIX.length), meta);
  }
  return metas;
}

// ───────────── compressão e pedaços ─────────────

export interface SyncTextCodec {
  compress: (bytes: Uint8Array) => Promise<Uint8Array>;
  decompress: (bytes: Uint8Array) => Promise<Uint8Array>;
}

async function pipeBytes(bytes: Uint8Array, transform: GenericTransformStream): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gzip do navegador (CompressionStream; também existe no service worker e no Node 18+). */
export const GZIP_CODEC: SyncTextCodec = {
  compress: (bytes) => pipeBytes(bytes, new CompressionStream('gzip')),
  decompress: (bytes) => pipeBytes(bytes, new DecompressionStream('gzip')),
};

/** Espaço de cada pedaço: o limite do item menos a chave e as aspas do JSON, com folga. */
export function getSyncChunkLength(dataKey: string): number {
  return BROWSER_SYNC_QUOTA.itemBytes - new TextEncoder().encode(dataKey).length - 2 - 64;
}

export interface EncodedSyncEntity {
  encoding: BrowserSyncEncoding;
  chunks: string[];
}

/** Texto da entidade em base64, com gzip só quando fica menor, dividido em pedaços. */
export async function encodeSyncText(entityKey: string, text: string, codec: SyncTextCodec = GZIP_CODEC): Promise<EncodedSyncEntity> {
  const bytes = new TextEncoder().encode(text);
  const plain = encodeBytesToBase64(bytes);
  let encoding: BrowserSyncEncoding = 'plain';
  let base64 = plain;
  try {
    const compressed = encodeBytesToBase64(await codec.compress(bytes));
    if (compressed.length < plain.length) {
      encoding = 'gzip';
      base64 = compressed;
    }
  } catch {
    // Sem CompressionStream: vai sem compressão.
  }
  // A chave do último pedaço é a mais longa (mais dígitos): usa ela para medir todos.
  const chunkLength = getSyncChunkLength(getSyncDataKey(entityKey, 999));
  const chunks: string[] = [];
  for (let i = 0; i < base64.length; i += chunkLength) chunks.push(base64.slice(i, i + chunkLength));
  return { encoding, chunks: chunks.length ? chunks : [''] };
}

/** Junta os pedaços e devolve o texto; undefined se faltar pedaço ou o conteúdo não decodificar. */
export async function decodeSyncText(
  meta: BrowserSyncMeta, entityKey: string, items: Record<string, unknown>, codec: SyncTextCodec = GZIP_CODEC,
): Promise<string | undefined> {
  const parts: string[] = [];
  for (let i = 0; i < meta.chunks; i++) {
    const part = items[getSyncDataKey(entityKey, i)];
    if (typeof part !== 'string') return undefined;
    parts.push(part);
  }
  try {
    const bytes = decodeBase64ToBytes(parts.join(''));
    const decoded = meta.encoding === 'gzip' ? await codec.decompress(bytes) : bytes;
    return new TextDecoder('utf-8', { fatal: true }).decode(decoded);
  } catch {
    return undefined;
  }
}

// ───────────── plano de escrita e cotas ─────────────

export interface BrowserSyncEntityWrite {
  entityKey: string;
  /** undefined = lápide (a entidade foi apagada aqui). */
  encoded?: EncodedSyncEntity;
  hash?: string;
  updatedAt: number;
}

export interface BrowserSyncWritePlan {
  set: Record<string, unknown>;
  remove: string[];
  /** Bytes que o sync teria depois da escrita. */
  totalBytes: number;
  itemCount: number;
  /** Não cabe: total, quantidade de itens ou um item grande demais. Nada é gravado. */
  isOverQuota: boolean;
}

/**
 * Itens a gravar e a apagar para publicar `writes`, mais a faxina: pedaços sobrando (entidade
 * que encolheu ou virou lápide) e lápides velhas. Confere as cotas no estado final.
 */
export function planBrowserSyncWrite(
  currentItems: Record<string, unknown>, writes: BrowserSyncEntityWrite[], now: number,
): BrowserSyncWritePlan {
  const set: Record<string, unknown> = {};
  for (const write of writes) {
    if (!write.encoded || !write.hash) {
      set[getSyncMetaKey(write.entityKey)] = { deleted: true, updatedAt: write.updatedAt } satisfies BrowserSyncTombstone;
      continue;
    }
    set[getSyncMetaKey(write.entityKey)] = {
      hash: write.hash, updatedAt: write.updatedAt, chunks: write.encoded.chunks.length, encoding: write.encoded.encoding,
    } satisfies BrowserSyncMeta;
    write.encoded.chunks.forEach((chunk, index) => {
      set[getSyncDataKey(write.entityKey, index)] = chunk;
    });
  }
  const next: Record<string, unknown> = { ...currentItems, ...set };
  const metas = getSyncMetas(next);
  const remove = new Set<string>();
  for (const [entityKey, meta] of metas) {
    if (isSyncTombstone(meta) && now - meta.updatedAt > SYNC_TOMBSTONE_MAX_AGE_MS) remove.add(getSyncMetaKey(entityKey));
  }
  for (const key of Object.keys(next)) {
    if (!key.startsWith(SYNC_DATA_PREFIX)) continue;
    const rest = key.slice(SYNC_DATA_PREFIX.length);
    const dot = rest.lastIndexOf('.');
    const entityKey = rest.slice(0, dot);
    const index = Number(rest.slice(dot + 1));
    const meta = metas.get(entityKey);
    if (!meta || isSyncTombstone(meta) || !Number.isInteger(index) || index >= meta.chunks) remove.add(key);
  }
  // Não apaga o que está sendo gravado agora.
  for (const key of Object.keys(set)) remove.delete(key);
  for (const key of remove) delete next[key];
  const ownKeys = Object.keys(next);
  const totalBytes = getSyncItemsBytes(next);
  const isItemTooLarge = Object.entries(set).some(([key, value]) => getSyncItemBytes(key, value) > BROWSER_SYNC_QUOTA.itemBytes);
  const isOverQuota = isItemTooLarge || totalBytes > BROWSER_SYNC_QUOTA.totalBytes * QUOTA_SAFETY_RATIO
    || ownKeys.length > BROWSER_SYNC_QUOTA.maxItems;
  return { set, remove: [...remove].filter((key) => key in currentItems).sort(), totalBytes, itemCount: ownKeys.length, isOverQuota };
}

/** Pode gravar agora sem passar do limite de escritas por minuto e por hora? */
export function canWriteBrowserSync(writeTimestamps: number[], now: number): boolean {
  const lastMinute = writeTimestamps.filter((at) => now - at < 60_000).length;
  const lastHour = writeTimestamps.filter((at) => now - at < 3_600_000).length;
  return lastMinute < WRITES_PER_MINUTE_LIMIT && lastHour < WRITES_PER_HOUR_LIMIT;
}

/**
 * Conflito (os dois lados mudaram desde a última sincronização): vence a alteração mais recente.
 * Empate: o maior hash, para os dois computadores escolherem o mesmo lado.
 */
export function getBrowserSyncConflictWinner(
  local: { hash: string; updatedAt: number }, remote: { hash: string; updatedAt: number },
): 'local' | 'remote' {
  if (local.updatedAt !== remote.updatedAt) return local.updatedAt > remote.updatedAt ? 'local' : 'remote';
  return local.hash > remote.hash ? 'local' : 'remote';
}

// ───────────── estado (indicador) ─────────────

export type BrowserSyncState = 'off' | 'synced' | 'pending' | 'error' | 'quota';

/** Estado mostrado nas Configurações (`webhutt.browserSyncStatus`). */
export interface BrowserSyncStatus {
  state: BrowserSyncState;
  /** Quando o estado foi gravado. */
  at: number;
  /** Última sincronização completa. */
  lastSyncedAt?: number;
  /** Bytes que a extensão usa no sync (ou usaria, no estado `quota`). */
  bytesInUse: number;
  quotaBytes: number;
  /** Itens remotos que não deu para ler (incompletos ou corrompidos): ficam para a próxima. */
  unreadableCount?: number;
  /** Mensagem técnica do erro (em inglês, do navegador). */
  error?: string;
}

/** Base da última sincronização por entidade: o hash e a data da alteração que foi sincronizada. */
export type BrowserSyncBase = Record<string, { hash: string; updatedAt: number }>;

export function convertDataToBrowserSyncBase(value: unknown): BrowserSyncBase {
  if (typeof value !== 'object' || value === null) return {};
  const base: BrowserSyncBase = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const entry = item as { hash?: unknown; updatedAt?: unknown } | null;
    if (entry && typeof entry.hash === 'string' && typeof entry.updatedAt === 'number') base[key] = { hash: entry.hash, updatedAt: entry.updatedAt };
  }
  return base;
}
