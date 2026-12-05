/**
 * Regras como código: o formato dos arquivos da pasta `.webhutt/` do repositório do projeto.
 *
 * - `grupo-<slug>.json`: um grupo e as regras dele;
 * - `regras-sem-grupo.json`: as regras sem grupo;
 * - `ambientes.json`: os ambientes (sem variáveis secretas);
 * - `README.md`: explica o formato para quem abre a pasta no repositório.
 *
 * JSON com 2 espaços, chaves em ordem alfabética e quebra de linha no fim: o mesmo estado gera
 * sempre o mesmo texto, então o diff do git mostra só o que mudou. Funções puras (testadas em
 * tests/project-folder-files.test.ts); o acesso à pasta fica em panel/project-folder-access.ts.
 */
import { stringifyWithSortedKeys } from './stable-json';
import {
  ENVIRONMENTS_ENTITY_KEY, UNGROUPED_ENTITY_KEY, convertDataToSyncEntity, getGroupEntityKey, hashSyncText, type SyncEntity,
} from './sync-entities';

export const PROJECT_FOLDER_NAME = '.webhutt';
export const PROJECT_FOLDER_FORMAT = 'webhuttbr-folder';
export const PROJECT_FOLDER_VERSION = 1;
export const UNGROUPED_FILE_NAME = 'regras-sem-grupo.json';
export const ENVIRONMENTS_FILE_NAME = 'ambientes.json';
export const README_FILE_NAME = 'README.md';
const GROUP_FILE_PATTERN = /^grupo-[a-z0-9-]+\.json$/;

/** JSON estável e legível: chaves em ordem, 2 espaços e quebra de linha no fim. */
export function formatStableJson(value: unknown): string {
  return `${JSON.stringify(JSON.parse(stringifyWithSortedKeys(value)), null, 2)}\n`;
}

/** Nome de arquivo a partir do nome do grupo: sem acento, minúsculas e hífens ("Pagamentos PIX" → "pagamentos-pix"). */
export function getGroupFileSlug(name: string): string {
  const slug = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug || 'grupo';
}

/**
 * Nome do arquivo de cada entidade. Grupos com o mesmo nome: o mais antigo fica com o nome
 * limpo e os outros ganham o começo do id (`grupo-pix-1a2b3c.json`).
 */
export function getProjectFolderFileNames(entities: Map<string, SyncEntity>): Map<string, string> {
  const names = new Map<string, string>();
  const groups = [...entities].flatMap(([key, entity]) => (entity.kind === 'group' ? [{ key, group: entity.group }] : []))
    .sort((a, b) => a.group.createdAt - b.group.createdAt || a.group.id.localeCompare(b.group.id));
  const usedSlugs = new Set<string>();
  for (const { key, group } of groups) {
    const slug = getGroupFileSlug(group.name);
    const unique = usedSlugs.has(slug) ? `${slug}-${getGroupFileSlug(group.id).replace(/-/g, '').slice(0, 6) || hashSyncText(group.id).slice(0, 6)}` : slug;
    usedSlugs.add(slug);
    usedSlugs.add(unique);
    names.set(key, `grupo-${unique}.json`);
  }
  if (entities.has(UNGROUPED_ENTITY_KEY)) names.set(UNGROUPED_ENTITY_KEY, UNGROUPED_FILE_NAME);
  if (entities.has(ENVIRONMENTS_ENTITY_KEY)) names.set(ENVIRONMENTS_ENTITY_KEY, ENVIRONMENTS_FILE_NAME);
  return names;
}

/** Texto do arquivo de uma entidade (o grupo vai sem o id repetido nas regras). */
export function formatProjectFolderFile(entity: SyncEntity): string {
  const header = { format: PROJECT_FOLDER_FORMAT, version: PROJECT_FOLDER_VERSION };
  if (entity.kind === 'group') return formatStableJson({ ...header, group: entity.group, rules: entity.rules });
  if (entity.kind === 'ungrouped') return formatStableJson({ ...header, rules: entity.rules });
  if (entity.kind === 'environments') return formatStableJson({ ...header, environments: entity.environments });
  return formatStableJson({ ...header, ...entity });
}

/** Arquivo que a extensão lê: `grupo-*.json`, `regras-sem-grupo.json` e `ambientes.json`. */
export function isProjectFolderDataFile(fileName: string): boolean {
  return GROUP_FILE_PATTERN.test(fileName) || fileName === UNGROUPED_FILE_NAME || fileName === ENVIRONMENTS_FILE_NAME;
}

export type ProjectFolderFileErrorCode = 'invalidJson' | 'wrongFormat' | 'missingGroup' | 'duplicateGroup';

export interface ProjectFolderFileError {
  fileName: string;
  code: ProjectFolderFileErrorCode;
  detail?: string;
}

export interface ProjectFolderReadResult {
  /** Entidades lidas, por chave. */
  entities: Map<string, SyncEntity>;
  /** Arquivo de onde veio cada entidade (para renomear/apagar ao enviar). */
  fileNames: Map<string, string>;
  /** Arquivos que não deu para ler: com erro, nada é puxado nem enviado (não apaga dado por engano). */
  errors: ProjectFolderFileError[];
  /** Regras descartadas na validação, por arquivo. */
  skippedRules: Map<string, number>;
}

/** Id estável de um grupo escrito à mão sem `id`: derivado do nome do arquivo. */
function getFallbackGroupId(fileName: string): string {
  return `folder-${hashSyncText(fileName)}`;
}

/**
 * Lê os arquivos da pasta (nome → texto). Cada regra é validada campo a campo, como na
 * importação; regra inválida é descartada e contada. JSON quebrado (ex.: conflito do git não
 * resolvido), formato desconhecido ou grupo repetido viram erro do arquivo.
 */
export function parseProjectFolderFiles(files: Map<string, string>): ProjectFolderReadResult {
  const result: ProjectFolderReadResult = { entities: new Map(), fileNames: new Map(), errors: [], skippedRules: new Map() };
  for (const fileName of [...files.keys()].sort()) {
    if (!isProjectFolderDataFile(fileName)) continue;
    let data: unknown;
    try {
      data = JSON.parse(files.get(fileName) ?? '');
    } catch (error) {
      result.errors.push({ fileName, code: 'invalidJson', detail: (error as Error).message });
      continue;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)
      || (data as { format?: unknown }).format !== PROJECT_FOLDER_FORMAT) {
      result.errors.push({ fileName, code: 'wrongFormat' });
      continue;
    }
    const record = data as Record<string, unknown>;
    let key: string;
    if (fileName === UNGROUPED_FILE_NAME) key = UNGROUPED_ENTITY_KEY;
    else if (fileName === ENVIRONMENTS_FILE_NAME) key = ENVIRONMENTS_ENTITY_KEY;
    else {
      const group = record.group as { id?: unknown } | undefined;
      const groupId = typeof group?.id === 'string' && group.id.trim() ? group.id.trim() : getFallbackGroupId(fileName);
      key = getGroupEntityKey(groupId);
    }
    if (result.entities.has(key)) {
      result.errors.push({ fileName, code: 'duplicateGroup', detail: result.fileNames.get(key) });
      continue;
    }
    const { entity, skippedRules } = convertDataToSyncEntity(key, record);
    if (!entity) {
      result.errors.push({ fileName, code: 'missingGroup' });
      continue;
    }
    // "Sem grupo" e ambientes vazios contam como ausentes (como no estado local).
    const isEmpty = (entity.kind === 'ungrouped' && entity.rules.length === 0)
      || (entity.kind === 'environments' && entity.environments.length === 0);
    if (skippedRules) result.skippedRules.set(fileName, skippedRules);
    if (isEmpty) continue;
    result.entities.set(key, entity);
    result.fileNames.set(key, fileName);
  }
  return result;
}

export interface ProjectFolderWritePlan {
  /** Arquivos a gravar (nome → texto), só os que mudaram. */
  write: Map<string, string>;
  /** Arquivos a apagar (entidade removida ou renomeada). */
  remove: string[];
}

/**
 * O que gravar e apagar no disco para que as entidades `keys` fiquem iguais às locais.
 * `diskFiles`: texto atual de cada arquivo (só grava o que mudou); `diskFileNames`: onde cada
 * entidade está hoje (grupo renomeado = arquivo novo + apagar o antigo).
 */
export function planProjectFolderWrite(
  keys: string[], localEntities: Map<string, SyncEntity>, diskFileNames: Map<string, string>, diskFiles: Map<string, string>,
): ProjectFolderWritePlan {
  const fileNames = getProjectFolderFileNames(localEntities);
  const write = new Map<string, string>();
  const remove = new Set<string>();
  for (const key of keys) {
    const entity = localEntities.get(key);
    const currentFile = diskFileNames.get(key);
    if (!entity) {
      if (currentFile) remove.add(currentFile);
      continue;
    }
    const fileName = fileNames.get(key);
    if (!fileName) continue;
    const text = formatProjectFolderFile(entity);
    if (diskFiles.get(fileName) !== text) write.set(fileName, text);
    if (currentFile && currentFile !== fileName) remove.add(currentFile);
  }
  for (const fileName of write.keys()) remove.delete(fileName);
  return { write, remove: [...remove].sort() };
}

/** README da pasta: o formato em poucas linhas (em português e inglês, para o time todo). */
export function buildProjectFolderReadme(): string {
  return [
    '# .webhutt — regras do WebHuttBr / WebHuttBr rules',
    '',
    'Arquivos gerados pela extensão WebHuttBr (Configurações → Pasta do projeto). Versione esta pasta no git:',
    'quem tem a extensão usa "Puxar do disco" depois de um `git pull` para receber as regras do time.',
    '',
    '- `grupo-<nome>.json`: um grupo (`group`) e as regras dele (`rules`, na ordem: a primeira que casar vale);',
    '- `regras-sem-grupo.json`: as regras sem grupo;',
    '- `ambientes.json`: os ambientes (`{{env.nome}}`).',
    '',
    'JSON com chaves em ordem alfabética e 2 espaços: o diff mostra só o que mudou. Pode editar à mão;',
    'na leitura cada regra é validada e a inválida é ignorada. Segredos NUNCA entram aqui: variáveis',
    'com nome de credencial (token, senha, api_key…) ou valor de token/JWT, cURL guardado e regras de aba',
    'ficam só no navegador de cada pessoa. Headers e cookies das regras com segredo (Authorization, Cookie…)',
    'aparecem como `[secret not synced]`: cada pessoa preenche o seu na extensão.',
    '',
    'Files written by the WebHuttBr extension (Settings → Project folder). Commit this folder; after a',
    '`git pull`, use "Pull from disk" in the extension. Keys are sorted, so diffs stay small. Secrets',
    '(credential-like variables, stored cURL, tab rules) are never written here; secret rule headers and',
    'cookies show as `[secret not synced]` and each person fills in their own.',
    '',
  ].join('\n');
}
