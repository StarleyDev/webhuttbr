/**
 * Sincronizar entre os computadores do usuário pelo `chrome.storage.sync`: a rodada de
 * sincronização (ler os dois lados, decidir, aplicar aqui e publicar lá). Roda no service worker
 * (a cada mudança, com espera) e no painel ("Sincronizar agora"), uma rodada por vez (trava).
 *
 * Regras de segurança:
 * - item remoto ausente, incompleto ou corrompido NUNCA apaga dado local (fica pendente);
 * - só uma lápide explícita apaga do outro lado, e só se aqui não mudou desde a última sincronização;
 * - conflito (os dois lados mudaram): vence a alteração mais recente, por entidade (grupo);
 *   na primeira vez (sem base) "sem grupo", ambientes e grupos com o mesmo id são JUNTADOS;
 * - não cabe na cota: nada é gravado e o estado vira `quota`, com o uso.
 */
import {
  BROWSER_SYNC_QUOTA, canWriteBrowserSync, convertDataToBrowserSyncBase, decodeSyncText, encodeSyncText, getBrowserSyncConflictWinner,
  getSyncItemsBytes, getSyncMetas, isSyncTombstone, planBrowserSyncWrite, type BrowserSyncBase, type BrowserSyncEntityWrite,
  type BrowserSyncStatus,
} from './browser-sync';
import { stringifyWithSortedKeys } from './stable-json';
import {
  STORAGE_KEYS, getAppearance, getEnvironments, getGroups, getPrivacySettings, getRules, replaceRulesAndGroups, saveAppearance,
  savePrivacySettings, updateEnvironments,
} from './storage';
import {
  ENVIRONMENTS_ENTITY_KEY, SETTINGS_ENTITY_KEY, applySyncEntitiesToState, convertDataToSyncEntity, getLocalSyncEntities,
  getSyncEntityHash, mergeSyncEntitiesWithoutBase, type SyncEntity,
} from './sync-entities';

export interface BrowserSyncSettings {
  enabled: boolean;
}

const BROWSER_SYNC_LOCK = 'webhutt.browser-sync';
const SYNC_KEY_PREFIX = 'webhutt.sync.';

export async function getBrowserSyncSettings(): Promise<BrowserSyncSettings> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.browserSyncSettings);
  const stored = data[STORAGE_KEYS.browserSyncSettings] as Partial<BrowserSyncSettings> | undefined;
  return { enabled: stored?.enabled === true };
}

export async function saveBrowserSyncSettings(settings: BrowserSyncSettings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.browserSyncSettings]: settings });
}

export async function getBrowserSyncStatus(): Promise<BrowserSyncStatus | undefined> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.browserSyncStatus);
  return data[STORAGE_KEYS.browserSyncStatus] as BrowserSyncStatus | undefined;
}

async function saveBrowserSyncStatus(status: BrowserSyncStatus): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.browserSyncStatus]: status });
}

async function getBrowserSyncBase(): Promise<BrowserSyncBase> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.browserSyncBase);
  return convertDataToBrowserSyncBase(data[STORAGE_KEYS.browserSyncBase]);
}

async function saveBrowserSyncBase(base: BrowserSyncBase): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.browserSyncBase]: base });
}

/** Apaga a base ao desligar: ao religar, a primeira rodada junta os dois lados de novo. */
export async function removeBrowserSyncBase(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.browserSyncBase);
}

/** Escritas recentes no sync (limite por minuto/hora), neste contexto. */
const writeTimestamps: number[] = [];

/** Data do conteúdo: a regra alterada mais recente (usada só na primeira sincronização). */
function getEntityContentTime(entity: SyncEntity | undefined): number {
  if (!entity || (entity.kind !== 'group' && entity.kind !== 'ungrouped')) return 0;
  return entity.rules.reduce((latest, rule) => Math.max(latest, rule.updatedAt), 0);
}

async function getSyncBytesInUse(fallbackItems: Record<string, unknown>): Promise<number> {
  try {
    return await chrome.storage.sync.getBytesInUse(null);
  } catch {
    return getSyncItemsBytes(fallbackItems);
  }
}

/** Uma rodada de sincronização. Devolve o estado gravado no indicador. */
export async function runBrowserSync(): Promise<BrowserSyncStatus> {
  let status: BrowserSyncStatus | undefined;
  await navigator.locks.request(BROWSER_SYNC_LOCK, async () => {
    status = await runBrowserSyncRound();
  });
  return status as BrowserSyncStatus;
}

async function runBrowserSyncRound(): Promise<BrowserSyncStatus> {
  const now = Date.now();
  const previousStatus = await getBrowserSyncStatus();
  if (!(await getBrowserSyncSettings()).enabled) {
    const status: BrowserSyncStatus = { state: 'off', at: now, bytesInUse: 0, quotaBytes: BROWSER_SYNC_QUOTA.totalBytes };
    await saveBrowserSyncStatus(status);
    return status;
  }
  let allItems: Record<string, unknown> = {};
  try {
    const [rules, groups, environments, appearance, privacy, base, items] = await Promise.all([
      getRules(), getGroups(), getEnvironments(), getAppearance(), getPrivacySettings(), getBrowserSyncBase(), chrome.storage.sync.get(null),
    ]);
    allItems = items;
    const ownItems = Object.fromEntries(Object.entries(items).filter(([key]) => key.startsWith(SYNC_KEY_PREFIX)));
    const localEntities = getLocalSyncEntities({ rules, groups, environments, appearance, privacy });
    const localHashes = new Map([...localEntities].map(([key, entity]) => [key, getSyncEntityHash(entity)]));
    const metas = getSyncMetas(ownItems);

    // Lê do sync só o que difere daqui (o resto não precisa ser decodificado).
    const remoteEntities = new Map<string, SyncEntity>();
    const unreadableKeys = new Set<string>();
    for (const [key, meta] of metas) {
      if (isSyncTombstone(meta) || meta.hash === localHashes.get(key)) continue;
      const text = await decodeSyncText(meta, key, ownItems);
      let entity: SyncEntity | undefined;
      try {
        entity = text === undefined ? undefined : convertDataToSyncEntity(key, JSON.parse(text)).entity;
      } catch {
        entity = undefined;
      }
      if (entity) remoteEntities.set(key, entity);
      else unreadableKeys.add(key);
    }

    const updates = new Map<string, SyncEntity | null>();
    const writes: Array<{ key: string; entity: SyncEntity | null; updatedAt: number }> = [];
    const appliedBase: BrowserSyncBase = { ...base };
    const pushedBase: BrowserSyncBase = {};
    const pushedRemovals = new Set<string>();
    const keys = new Set([...localHashes.keys(), ...metas.keys(), ...Object.keys(base)]);
    for (const key of keys) {
      if (unreadableKeys.has(key)) continue;
      const baseEntry = base[key];
      const localEntity = localEntities.get(key);
      const localHash = localHashes.get(key);
      const meta = metas.get(key);
      const isTombstone = isSyncTombstone(meta);
      const remoteEntity = remoteEntities.get(key);
      const remoteHash = meta && !isTombstone ? (remoteEntity ? getSyncEntityHash(remoteEntity) : meta.hash) : undefined;
      const isLocalChanged = localHash !== baseEntry?.hash;
      const localUpdatedAt = isLocalChanged ? (baseEntry ? now : getEntityContentTime(localEntity)) : baseEntry?.updatedAt ?? 0;
      const pushLocal = () => {
        writes.push({ key, entity: localEntity ?? null, updatedAt: localUpdatedAt || now });
        if (localHash) pushedBase[key] = { hash: localHash, updatedAt: localUpdatedAt || now };
        else pushedRemovals.add(key);
      };
      const applyRemote = () => {
        if (remoteEntity) {
          updates.set(key, remoteEntity);
          appliedBase[key] = { hash: remoteHash as string, updatedAt: meta?.updatedAt ?? now };
        } else {
          if (localEntity) updates.set(key, null);
          delete appliedBase[key];
        }
      };

      if (localHash !== undefined && localHash === remoteHash) {
        appliedBase[key] = { hash: localHash, updatedAt: Math.max(meta?.updatedAt ?? 0, baseEntry?.updatedAt ?? 0) };
        continue;
      }
      if (localHash === undefined && (isTombstone || !meta)) {
        delete appliedBase[key];
        continue;
      }
      // Sync sem o item (apagado à mão, cota, outro computador ainda não enviou): publica o daqui. Nunca apaga.
      if (!meta) {
        pushLocal();
        continue;
      }
      const isRemoteChanged = isTombstone ? baseEntry !== undefined : remoteHash !== baseEntry?.hash;
      if (!isRemoteChanged) {
        pushLocal();
        continue;
      }
      if (!isLocalChanged) {
        applyRemote();
        continue;
      }
      // Conflito. Primeira vez (sem base) com os dois lados presentes: junta, sem perder nada de nenhum lado.
      if (!baseEntry && localEntity && remoteEntity && key !== SETTINGS_ENTITY_KEY) {
        const isLocalPreferred = getBrowserSyncConflictWinner(
          { hash: localHash ?? '', updatedAt: localUpdatedAt }, { hash: remoteHash ?? '', updatedAt: meta.updatedAt },
        ) === 'local';
        const merged = isLocalPreferred ? mergeSyncEntitiesWithoutBase(localEntity, remoteEntity) : mergeSyncEntitiesWithoutBase(remoteEntity, localEntity);
        const mergedHash = getSyncEntityHash(merged);
        if (mergedHash !== localHash) updates.set(key, merged);
        if (mergedHash !== remoteHash) {
          writes.push({ key, entity: merged, updatedAt: now });
          pushedBase[key] = { hash: mergedHash, updatedAt: now };
        } else {
          appliedBase[key] = { hash: mergedHash, updatedAt: meta.updatedAt };
        }
        continue;
      }
      const winner = getBrowserSyncConflictWinner({ hash: localHash ?? '', updatedAt: localUpdatedAt }, { hash: remoteHash ?? '', updatedAt: meta.updatedAt });
      if (winner === 'local') pushLocal();
      else applyRemote();
    }

    // 1) Aplica aqui o que veio de lá.
    if (updates.size) await applyBrowserSyncUpdates(updates);

    // 2) Publica lá o que mudou aqui (se couber e sem passar do limite de escritas).
    let state: BrowserSyncStatus['state'] = unreadableKeys.size ? 'pending' : 'synced';
    let bytesInUse = await getSyncBytesInUse(items);
    const nextBase: BrowserSyncBase = { ...appliedBase };
    const encodedWrites: BrowserSyncEntityWrite[] = [];
    for (const write of writes) {
      if (!write.entity) {
        encodedWrites.push({ entityKey: write.key, updatedAt: write.updatedAt });
        continue;
      }
      encodedWrites.push({
        entityKey: write.key, updatedAt: write.updatedAt, hash: getSyncEntityHash(write.entity),
        encoded: await encodeSyncText(write.key, stringifyWithSortedKeys(write.entity)),
      });
    }
    const plan = planBrowserSyncWrite(items, encodedWrites, now);
    const hasWork = Object.keys(plan.set).length > 0 || plan.remove.length > 0;
    if (hasWork && plan.isOverQuota) {
      state = 'quota';
      bytesInUse = plan.totalBytes;
    } else if (hasWork && !canWriteBrowserSync(writeTimestamps, now)) {
      state = 'pending';
    } else if (hasWork) {
      if (Object.keys(plan.set).length) {
        await chrome.storage.sync.set(plan.set);
        writeTimestamps.push(now);
      }
      if (plan.remove.length) {
        await chrome.storage.sync.remove(plan.remove);
        writeTimestamps.push(now);
      }
      while (writeTimestamps.length && now - writeTimestamps[0] > 3_600_000) writeTimestamps.shift();
      Object.assign(nextBase, pushedBase);
      for (const key of pushedRemovals) delete nextBase[key];
      bytesInUse = await getSyncBytesInUse({ ...items, ...plan.set });
    }
    // Sem escrita (cota/limite), a base dos itens daqui fica como estava: seguem pendentes.
    if (state === 'quota' || (state === 'pending' && hasWork)) {
      for (const key of [...Object.keys(pushedBase), ...pushedRemovals]) {
        if (base[key]) nextBase[key] = base[key];
        else delete nextBase[key];
      }
    }
    await saveBrowserSyncBase(nextBase);
    const status: BrowserSyncStatus = {
      state, at: now, bytesInUse, quotaBytes: BROWSER_SYNC_QUOTA.totalBytes,
      lastSyncedAt: state === 'synced' ? now : previousStatus?.lastSyncedAt,
      ...(unreadableKeys.size ? { unreadableCount: unreadableKeys.size } : {}),
    };
    await saveBrowserSyncStatus(status);
    return status;
  } catch (caught) {
    const message = (caught as Error)?.message ?? String(caught);
    const isQuota = /quota|MAX_ITEMS|MAX_WRITE/i.test(message);
    const status: BrowserSyncStatus = {
      state: isQuota ? 'quota' : 'error', at: now, bytesInUse: getSyncItemsBytes(allItems), quotaBytes: BROWSER_SYNC_QUOTA.totalBytes,
      lastSyncedAt: previousStatus?.lastSyncedAt, error: message,
    };
    await saveBrowserSyncStatus(status);
    return status;
  }
}

/** Grava aqui as entidades que vieram do sync (regras e grupos juntos, sob a trava das regras). */
async function applyBrowserSyncUpdates(updates: Map<string, SyncEntity | null>): Promise<void> {
  await replaceRulesAndGroups((current) => {
    const next = applySyncEntitiesToState({ ...current, environments: [] }, updates);
    return { rules: next.rules, groups: next.groups };
  });
  if (updates.has(ENVIRONMENTS_ENTITY_KEY)) {
    await updateEnvironments((current) => applySyncEntitiesToState({ rules: [], groups: [], environments: current }, updates).environments);
  }
  const settings = updates.get(SETTINGS_ENTITY_KEY);
  if (settings?.kind === 'settings') {
    const [appearance, privacy] = await Promise.all([getAppearance(), getPrivacySettings()]);
    if (appearance.palette !== settings.appearance.palette) await saveAppearance({ ...appearance, palette: settings.appearance.palette });
    if (privacy.maskSensitiveData !== settings.privacy.maskSensitiveData) {
      await savePrivacySettings({ ...privacy, maskSensitiveData: settings.privacy.maskSensitiveData });
    }
  }
}
