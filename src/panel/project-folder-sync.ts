/**
 * Regras como código: ler os dois lados (este navegador e a pasta `.webhutt/`), comparar com a
 * última sincronização e puxar/enviar. A tela fica em project-folder-section.ts.
 */
import {
  README_FILE_NAME, buildProjectFolderReadme, parseProjectFolderFiles, planProjectFolderWrite, type ProjectFolderReadResult,
} from '../shared/project-folder-files';
import {
  STORAGE_KEYS, getEnvironments, getGroups, getRules, replaceRulesAndGroups, updateEnvironments,
} from '../shared/storage';
import {
  ENVIRONMENTS_ENTITY_KEY, applySyncEntitiesToState, getLocalSyncEntities, getSyncEntityChanges, getSyncEntityHashes,
  getUpdatedSyncBase, type SyncEntity, type SyncEntityChange,
} from '../shared/sync-entities';
import {
  getProjectFolderPermission, getSavedProjectFolderHandle, getWebhuttDirectory, readProjectFolderFiles, removeProjectFolderFile,
  writeProjectFolderFile,
} from './project-folder-access';

/** Opções da pasta do projeto (`webhutt.projectFolderSettings`). */
export interface ProjectFolderSettings {
  /** Enviar para o disco sozinho quando as regras mudam aqui (com espera). */
  isAutoWriteEnabled: boolean;
  /** Reler a pasta de tempos em tempos enquanto o painel está aberto. */
  isAutoRereadEnabled: boolean;
}

export const DEFAULT_PROJECT_FOLDER_SETTINGS: ProjectFolderSettings = { isAutoWriteEnabled: false, isAutoRereadEnabled: true };

export async function getProjectFolderSettings(): Promise<ProjectFolderSettings> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.projectFolderSettings);
  const stored = data[STORAGE_KEYS.projectFolderSettings] as Partial<ProjectFolderSettings> | undefined;
  return {
    isAutoWriteEnabled: stored?.isAutoWriteEnabled === true,
    isAutoRereadEnabled: stored?.isAutoRereadEnabled !== false,
  };
}

export async function saveProjectFolderSettings(settings: ProjectFolderSettings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.projectFolderSettings]: settings });
}

async function getProjectFolderBase(): Promise<Record<string, string>> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.projectFolderBase);
  const stored = data[STORAGE_KEYS.projectFolderBase];
  if (typeof stored !== 'object' || stored === null) return {};
  return Object.fromEntries(Object.entries(stored as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

async function saveProjectFolderBase(base: Record<string, string>): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.projectFolderBase]: base });
}

/** Pasta trocada ou desconectada: a base antiga não vale para a nova. */
export async function removeProjectFolderBase(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.projectFolderBase);
}

/** Os dois lados lidos agora, comparados com a última sincronização. */
export interface ProjectFolderSnapshot {
  folderName: string;
  localEntities: Map<string, SyncEntity>;
  localHashes: Map<string, string>;
  disk: ProjectFolderReadResult;
  diskFiles: Map<string, string>;
  diskHashes: Map<string, string>;
  base: Record<string, string>;
  changes: SyncEntityChange[];
}

export type ProjectFolderAccessState = 'disconnected' | 'needsPermission' | 'ready';

/** Pasta conectada e autorizada? (só consulta, sem perguntar) */
export async function getProjectFolderAccessState(): Promise<{ state: ProjectFolderAccessState; folderName?: string }> {
  const handle = await getSavedProjectFolderHandle();
  if (!handle) return { state: 'disconnected' };
  const permission = await getProjectFolderPermission(handle);
  return { state: permission === 'granted' ? 'ready' : 'needsPermission', folderName: handle.name };
}

async function getProjectDirectory(isCreated: boolean): Promise<{ root: FileSystemDirectoryHandle; directory?: FileSystemDirectoryHandle }> {
  const root = await getSavedProjectFolderHandle();
  if (!root) throw new Error('disconnected');
  return { root, directory: await getWebhuttDirectory(root, isCreated) };
}

async function getLocalEntities(): Promise<Map<string, SyncEntity>> {
  const [rules, groups, environments] = await Promise.all([getRules(), getGroups(), getEnvironments()]);
  return getLocalSyncEntities({ rules, groups, environments });
}

/** Lê os dois lados e compara (a pasta precisa estar autorizada). */
export async function getProjectFolderSnapshot(): Promise<ProjectFolderSnapshot> {
  const { root, directory } = await getProjectDirectory(false);
  const diskFiles = directory ? await readProjectFolderFiles(directory) : new Map<string, string>();
  const disk = parseProjectFolderFiles(diskFiles);
  const [localEntities, base] = await Promise.all([getLocalEntities(), getProjectFolderBase()]);
  const localHashes = getSyncEntityHashes(localEntities);
  const diskHashes = getSyncEntityHashes(disk.entities);
  return {
    folderName: root.name, localEntities, localHashes, disk, diskFiles, diskHashes, base,
    changes: getSyncEntityChanges(base, localHashes, diskHashes),
  };
}

/** Mudanças que um "Puxar" aplica: as do disco, e os conflitos escolhidos. */
export function getProjectFolderPullChanges(snapshot: ProjectFolderSnapshot, chosenConflictKeys: Set<string>): SyncEntityChange[] {
  return snapshot.changes.filter((change) => change.remote !== 'none' && (!change.isConflict || chosenConflictKeys.has(change.key)));
}

/** Mudanças que um "Enviar" grava: as daqui, e os conflitos escolhidos. */
export function getProjectFolderPushChanges(snapshot: ProjectFolderSnapshot, chosenConflictKeys: Set<string>): SyncEntityChange[] {
  return snapshot.changes.filter((change) => change.local !== 'none' && (!change.isConflict || chosenConflictKeys.has(change.key)));
}

/** Aplica neste navegador a versão do disco das entidades `changes`. Devolve quantas mudaram. */
export async function pullFromProjectFolder(snapshot: ProjectFolderSnapshot, changes: SyncEntityChange[]): Promise<number> {
  if (snapshot.disk.errors.length) throw new Error('fileErrors');
  const updates = new Map<string, SyncEntity | null>(changes.map((change) => [change.key, snapshot.disk.entities.get(change.key) ?? null]));
  if (updates.size) {
    await replaceRulesAndGroups((current) => {
      const next = applySyncEntitiesToState({ ...current, environments: [] }, updates);
      return { rules: next.rules, groups: next.groups };
    });
    if (updates.has(ENVIRONMENTS_ENTITY_KEY)) {
      await updateEnvironments((current) => applySyncEntitiesToState({ rules: [], groups: [], environments: current }, updates).environments);
    }
  }
  const localHashes = getSyncEntityHashes(await getLocalEntities());
  await saveProjectFolderBase(getUpdatedSyncBase(snapshot.base, localHashes, snapshot.diskHashes));
  return updates.size;
}

/** Grava no disco a versão deste navegador das entidades `changes` (+ README se faltar). Devolve quantos arquivos mudaram. */
export async function pushToProjectFolder(snapshot: ProjectFolderSnapshot, changes: SyncEntityChange[]): Promise<number> {
  if (snapshot.disk.errors.length) throw new Error('fileErrors');
  const { directory } = await getProjectDirectory(true);
  if (!directory) throw new Error('disconnected');
  const plan = planProjectFolderWrite(changes.map((change) => change.key), snapshot.localEntities, snapshot.disk.fileNames, snapshot.diskFiles);
  const readme = buildProjectFolderReadme();
  if (snapshot.diskFiles.get(README_FILE_NAME) === undefined) plan.write.set(README_FILE_NAME, readme);
  for (const [fileName, text] of plan.write) await writeProjectFolderFile(directory, fileName, text);
  for (const fileName of plan.remove) await removeProjectFolderFile(directory, fileName);
  // Relê o disco: a base nova é o que ficou igual nos dois lados.
  const disk = parseProjectFolderFiles(await readProjectFolderFiles(directory));
  await saveProjectFolderBase(getUpdatedSyncBase(snapshot.base, snapshot.localHashes, getSyncEntityHashes(disk.entities)));
  return plan.write.size + plan.remove.length;
}
