/**
 * Sincronização sem servidor (pasta do projeto `.webhutt/` e `chrome.storage.sync`): o modelo comum.
 *
 * O estado sincronizado é dividido em ENTIDADES, cada uma com uma chave estável:
 * - `group:<id>`: um grupo e as regras dele (na ordem da lista);
 * - `ungrouped`: as regras sem grupo;
 * - `environments`: os ambientes;
 * - `settings`: configurações leves (paleta e máscara LGPD; só no sync do navegador).
 *
 * Fica de fora tudo que é segredo ou só vale neste navegador: o cURL guardado na regra (pode ter
 * Cookie/Authorization de outro site), as regras de aba (o id da aba não vale em outro lugar),
 * o "recolhido" do grupo e as variáveis com cara de credencial (nome como `token`/`senha` ou
 * valor como Bearer/JWT). Dentro das regras, headers (ida e volta) e cookies da ida com segredo
 * saem com SYNC_SECRET_PLACEHOLDER no lugar do valor. Ao aplicar o que veio de fora, esses dados
 * locais são mantidos.
 *
 * Cada entidade tem um hash do seu conteúdo NORMALIZADO (validado campo a campo, como na
 * importação, e com as chaves em ordem): o mesmo conteúdo dá o mesmo hash nos dois lados.
 * Funções puras (testadas em tests/sync-entities.test.ts).
 */
import { PALETTE_OPTIONS } from './appearance';
import { isEnvironmentVariableNameValid } from './environments';
import { convertImportedDataToRule } from './rule-validation';
import { isSensitiveHeaderName, maskSensitiveText } from './sensitive-data';
import { stringifyWithSortedKeys } from './stable-json';
import type { Appearance, Environment, HeaderEntry, PrivacySettings, Rule, RuleGroup } from './types';

export const UNGROUPED_ENTITY_KEY = 'ungrouped';
export const ENVIRONMENTS_ENTITY_KEY = 'environments';
export const SETTINGS_ENTITY_KEY = 'settings';
const GROUP_ENTITY_PREFIX = 'group:';

/** Grupo como sai para fora: sem o "recolhido" (só visual) e sem variáveis secretas. */
export interface SyncedGroup {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: number;
  variables?: HeaderEntry[];
}

export interface SyncGroupEntity { kind: 'group'; group: SyncedGroup; rules: Rule[] }
export interface SyncUngroupedEntity { kind: 'ungrouped'; rules: Rule[] }
export interface SyncEnvironmentsEntity { kind: 'environments'; environments: Environment[] }
export interface SyncSettingsEntity { kind: 'settings'; appearance: Appearance; privacy: PrivacySettings }
export type SyncEntity = SyncGroupEntity | SyncUngroupedEntity | SyncEnvironmentsEntity | SyncSettingsEntity;

/** O que a sincronização lê e grava. `appearance`/`privacy` só no sync do navegador. */
export interface SyncLocalState {
  rules: Rule[];
  groups: RuleGroup[];
  environments: Environment[];
  appearance?: Appearance;
  privacy?: PrivacySettings;
}

export function getGroupEntityKey(groupId: string): string {
  return `${GROUP_ENTITY_PREFIX}${groupId}`;
}

export function getGroupIdFromEntityKey(key: string): string | undefined {
  return key.startsWith(GROUP_ENTITY_PREFIX) ? key.slice(GROUP_ENTITY_PREFIX.length) : undefined;
}

// ───────────── segredos ─────────────

const SECRET_VARIABLE_NAME_PATTERN = /token|secret|senha|password|passwd|pwd|api[-_]?key|apikey|credential|private[-_]?key|cookie|session|bearer|authorization/i;

/** Variável que não sai do navegador: nome de credencial ou valor com cara de token/JWT. */
export function isSecretVariable(variable: HeaderEntry): boolean {
  return SECRET_VARIABLE_NAME_PATTERN.test(variable.name) || isSensitiveHeaderName(variable.name)
    || maskSensitiveText(variable.value) !== variable.value;
}

/**
 * Vai no lugar do valor de header/cookie secreto de uma regra. Ao aplicar o que veio de fora, volta o
 * valor local da mesma regra; num computador sem ele, a pessoa vê o marcador e preenche.
 */
export const SYNC_SECRET_PLACEHOLDER = '[secret not synced]';

function getPublicVariables(variables: HeaderEntry[] | undefined): HeaderEntry[] {
  return (variables ?? []).filter((v) => !isSecretVariable(v));
}

// ───────────── hash ─────────────

/** cyrb53: hash de 53 bits, rápido e estável (não é criptográfico; só detecta mudança). */
export function hashSyncText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

export function getSyncEntityHash(entity: SyncEntity): string {
  return hashSyncText(stringifyWithSortedKeys(entity));
}

// ───────────── normalização (validação campo a campo) ─────────────

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Regra lida de fora (arquivo ou sync), validada como na importação, mas mantendo id e datas
 * (a importação comum cria ids novos). Sem id = um id estável derivado de `fallbackId`. Devolve
 * undefined para regra inválida ou de aba.
 */
export function convertDataToSyncedRule(data: unknown, fallbackId: string): Rule | undefined {
  if (!isRecord(data)) return undefined;
  if (isRecord(data.scope) && data.scope.type === 'tab') return undefined;
  const rule = convertImportedDataToRule(data);
  if (!rule) return undefined;
  const { groupId: _groupId, curl: _curl, ...rest } = rule;
  return {
    ...rest,
    id: typeof data.id === 'string' && data.id.trim() ? data.id.trim() : fallbackId,
    enabled: data.enabled !== false,
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
  };
}

/** Regra local como sai para fora. Regra local que não passa na validação sai como está (menos o local). */
function convertLocalRuleToSyncedRule(rule: Rule): Rule {
  const normalized = convertDataToSyncedRule(rule, rule.id);
  if (normalized) return replaceRuleSecretsWithPlaceholder(normalized);
  const {
    groupId: _groupId, curl: _curl, groupVariables: _groupVariables, environmentVariables: _environmentVariables,
    graphqlSchemas: _graphqlSchemas, ...rest
  } = rule;
  return replaceRuleSecretsWithPlaceholder(rest);
}

/** Headers da ida/volta e cookies da ida com segredo saem com o marcador no lugar do valor. */
function replaceRuleSecretsWithPlaceholder(rule: Rule): Rule {
  const hide = <T extends HeaderEntry>(entry: T): T => (isSecretVariable(entry) ? { ...entry, value: SYNC_SECRET_PLACEHOLDER } : entry);
  return {
    ...rule,
    ...(rule.request ? {
      request: {
        ...rule.request,
        headers: rule.request.headers.map(hide),
        ...(rule.request.cookies ? { cookies: rule.request.cookies.map(hide) } : {}),
      },
    } : {}),
    response: { ...rule.response, headers: rule.response.headers.map(hide) },
  };
}

/** Na regra que chegou, troca o marcador pelo valor local da mesma regra (mesmo nome de header/cookie). */
function restoreRuleSecretsFromLocal(incoming: Rule, local: Rule | undefined): Rule {
  if (!local) return incoming;
  const restore = <T extends HeaderEntry>(entries: T[], localEntries: HeaderEntry[] | undefined): T[] => entries.map((entry) => {
    if (entry.value !== SYNC_SECRET_PLACEHOLDER) return entry;
    const name = entry.name.toLowerCase();
    const localEntry = localEntries?.find((item) => item.name.toLowerCase() === name && item.value !== SYNC_SECRET_PLACEHOLDER);
    return localEntry ? { ...entry, value: localEntry.value } : entry;
  });
  return {
    ...incoming,
    ...(incoming.request ? {
      request: {
        ...incoming.request,
        headers: restore(incoming.request.headers, local.request?.headers),
        ...(incoming.request.cookies ? { cookies: restore(incoming.request.cookies, local.request?.cookies) } : {}),
      },
    } : {}),
    response: { ...incoming.response, headers: restore(incoming.response.headers, local.response.headers) },
  };
}

function convertDataToVariables(value: unknown): HeaderEntry[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[])
    .filter((v): v is HeaderEntry => isRecord(v) && typeof v.name === 'string' && typeof v.value === 'string')
    .map((v) => ({ name: v.name.trim(), value: v.value }))
    .filter((v) => v.name && !isSecretVariable(v));
}

/** Grupo lido de fora, conferido campo a campo. Sem id = `fallbackId`. */
export function convertDataToSyncedGroup(data: unknown, fallbackId: string): SyncedGroup | undefined {
  if (!isRecord(data) || typeof data.name !== 'string' || !data.name.trim()) return undefined;
  const variables = convertDataToVariables(data.variables);
  return {
    id: typeof data.id === 'string' && data.id.trim() ? data.id.trim() : fallbackId,
    name: data.name.trim(),
    enabled: data.enabled !== false,
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
    ...(variables.length ? { variables } : {}),
  };
}

/** Ambientes lidos de fora, conferidos campo a campo (mantém o id; sem id = derivado do nome). */
export function convertDataToSyncedEnvironments(value: unknown): Environment[] {
  if (!Array.isArray(value)) return [];
  const environments: Environment[] = [];
  const usedIds = new Set<string>();
  for (const item of value as unknown[]) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `env-${hashSyncText(item.name.trim())}`;
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    environments.push({
      id, name: item.name.trim(),
      variables: convertDataToVariables(item.variables).filter((v) => isEnvironmentVariableNameValid(v.name)),
    });
  }
  return environments;
}

function convertDataToSyncedSettings(data: UnknownRecord): SyncSettingsEntity | undefined {
  const appearance = isRecord(data.appearance) ? data.appearance : undefined;
  const privacy = isRecord(data.privacy) ? data.privacy : undefined;
  if (!appearance || !privacy || !PALETTE_OPTIONS.some((option) => option.id === appearance.palette)) return undefined;
  if (typeof privacy.maskSensitiveData !== 'boolean') return undefined;
  return { kind: 'settings', appearance: { palette: appearance.palette as Appearance['palette'] }, privacy: { maskSensitiveData: privacy.maskSensitiveData } };
}

export interface SyncEntityConversion {
  entity?: SyncEntity;
  /** Regras descartadas na validação (inválidas ou de aba). */
  skippedRules: number;
}

/**
 * Converte o JSON de uma entidade (vindo do disco ou do sync) para o formato normalizado.
 * `key` diz o tipo; no grupo, o id do grupo da chave vale sobre o do conteúdo.
 */
export function convertDataToSyncEntity(key: string, data: unknown): SyncEntityConversion {
  if (!isRecord(data)) return { skippedRules: 0 };
  const rawRules: unknown[] = Array.isArray(data.rules) ? data.rules : [];
  const convertRules = (): Rule[] => {
    const usedIds = new Set<string>();
    return rawRules.flatMap((item, index) => {
      const rule = convertDataToSyncedRule(item, `${key}-${hashSyncText(`${key}#${index}`)}`);
      if (!rule || usedIds.has(rule.id)) return [];
      usedIds.add(rule.id);
      return [rule];
    });
  };
  const groupId = getGroupIdFromEntityKey(key);
  if (groupId) {
    const group = convertDataToSyncedGroup(data.group, groupId);
    if (!group) return { skippedRules: rawRules.length };
    const rules = convertRules();
    return { entity: { kind: 'group', group: { ...group, id: groupId }, rules }, skippedRules: rawRules.length - rules.length };
  }
  if (key === UNGROUPED_ENTITY_KEY) {
    const rules = convertRules();
    return { entity: { kind: 'ungrouped', rules }, skippedRules: rawRules.length - rules.length };
  }
  if (key === ENVIRONMENTS_ENTITY_KEY) {
    return { entity: { kind: 'environments', environments: convertDataToSyncedEnvironments(data.environments) }, skippedRules: 0 };
  }
  if (key === SETTINGS_ENTITY_KEY) return { entity: convertDataToSyncedSettings(data), skippedRules: 0 };
  return { skippedRules: 0 };
}

// ───────────── estado local → entidades ─────────────

/**
 * Entidades do estado local, já normalizadas e sem o que é local/segredo. Grupo vazio também é
 * entidade (o grupo existe); "sem grupo" e ambientes só existem quando têm algo.
 */
export function getLocalSyncEntities(state: SyncLocalState): Map<string, SyncEntity> {
  const entities = new Map<string, SyncEntity>();
  const groupIds = new Set(state.groups.map((group) => group.id));
  const syncedRules = state.rules.filter((rule) => rule.scope.type !== 'tab');
  for (const group of state.groups) {
    const variables = getPublicVariables(group.variables);
    entities.set(getGroupEntityKey(group.id), {
      kind: 'group',
      group: { id: group.id, name: group.name, enabled: group.enabled, createdAt: group.createdAt, ...(variables.length ? { variables } : {}) },
      rules: syncedRules.filter((rule) => rule.groupId === group.id).map(convertLocalRuleToSyncedRule),
    });
  }
  const ungrouped = syncedRules.filter((rule) => !rule.groupId || !groupIds.has(rule.groupId));
  if (ungrouped.length) entities.set(UNGROUPED_ENTITY_KEY, { kind: 'ungrouped', rules: ungrouped.map(convertLocalRuleToSyncedRule) });
  if (state.environments.length) {
    entities.set(ENVIRONMENTS_ENTITY_KEY, {
      kind: 'environments',
      environments: state.environments.map((environment) => ({
        id: environment.id, name: environment.name, variables: getPublicVariables(environment.variables),
      })),
    });
  }
  if (state.appearance && state.privacy) {
    entities.set(SETTINGS_ENTITY_KEY, {
      kind: 'settings', appearance: { palette: state.appearance.palette }, privacy: { maskSensitiveData: state.privacy.maskSensitiveData },
    });
  }
  return entities;
}

export function getSyncEntityHashes(entities: Map<string, SyncEntity>): Map<string, string> {
  return new Map([...entities].map(([key, entity]) => [key, getSyncEntityHash(entity)]));
}

/** Nome para mostrar na prévia/estado: o do grupo, ou o tipo da entidade. */
export function getSyncEntityName(entity: SyncEntity | undefined): string | undefined {
  return entity?.kind === 'group' ? entity.group.name : undefined;
}

// ───────────── diferença em três vias ─────────────

export type SyncSideChange = 'none' | 'added' | 'changed' | 'removed';

export interface SyncEntityChange {
  key: string;
  /** O que mudou neste navegador desde a última sincronização. */
  local: SyncSideChange;
  /** O que mudou do outro lado (disco ou sync) desde a última sincronização. */
  remote: SyncSideChange;
  /** Os dois lados mudaram (e ficaram diferentes): o usuário escolhe. */
  isConflict: boolean;
}

function getSideChange(base: string | undefined, current: string | undefined): SyncSideChange {
  if (base === current) return 'none';
  if (base === undefined) return 'added';
  if (current === undefined) return 'removed';
  return 'changed';
}

/**
 * Compara base (hash da última sincronização), local e remoto. Só lista o que está diferente
 * entre local e remoto. Sem base (primeira vez), o que existe nos dois lados com conteúdo
 * diferente é conflito.
 */
export function getSyncEntityChanges(
  base: Record<string, string>, local: Map<string, string>, remote: Map<string, string>,
): SyncEntityChange[] {
  const keys = [...new Set([...local.keys(), ...remote.keys()])].sort();
  return keys.flatMap((key) => {
    const localHash = local.get(key);
    const remoteHash = remote.get(key);
    if (localHash === remoteHash) return [];
    const localChange = getSideChange(base[key], localHash);
    const remoteChange = getSideChange(base[key], remoteHash);
    return [{ key, local: localChange, remote: remoteChange, isConflict: localChange !== 'none' && remoteChange !== 'none' }];
  });
}

/**
 * Base nova depois de uma operação: o que ficou igual nos dois lados vira a base; o que não existe
 * em nenhum dos lados sai; o resto mantém a base anterior (segue pendente ou em conflito).
 */
export function getUpdatedSyncBase(
  base: Record<string, string>, local: Map<string, string>, remote: Map<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {};
  const keys = new Set([...Object.keys(base), ...local.keys(), ...remote.keys()]);
  for (const key of keys) {
    const localHash = local.get(key);
    const remoteHash = remote.get(key);
    if (localHash !== undefined && localHash === remoteHash) next[key] = localHash;
    else if (localHash === undefined && remoteHash === undefined) continue;
    else if (base[key] !== undefined) next[key] = base[key];
  }
  return next;
}

// ───────────── diferença por regra (prévia) ─────────────

export interface SyncRuleDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

function getEntityRules(entity: SyncEntity | undefined): Rule[] {
  return entity && (entity.kind === 'group' || entity.kind === 'ungrouped') ? entity.rules : [];
}

/** Nomes das regras adicionadas, alteradas e removidas indo de `from` para `to`. */
export function getSyncRuleDiff(from: SyncEntity | undefined, to: SyncEntity | undefined): SyncRuleDiff {
  const fromRules = new Map(getEntityRules(from).map((rule) => [rule.id, rule]));
  const toRules = getEntityRules(to);
  const toIds = new Set(toRules.map((rule) => rule.id));
  return {
    added: toRules.filter((rule) => !fromRules.has(rule.id)).map((rule) => rule.name),
    changed: toRules.filter((rule) => {
      const previous = fromRules.get(rule.id);
      return previous && stringifyWithSortedKeys(previous) !== stringifyWithSortedKeys(rule);
    }).map((rule) => rule.name),
    removed: [...fromRules.values()].filter((rule) => !toIds.has(rule.id)).map((rule) => rule.name),
  };
}

// ───────────── aplicar o que veio de fora ─────────────

/** Variáveis de fora + as secretas locais que não vieram (segredo nunca sai, então nunca vem). */
function mergeSecretVariables(incoming: HeaderEntry[] | undefined, local: HeaderEntry[] | undefined): HeaderEntry[] {
  const result = [...(incoming ?? [])];
  const names = new Set(result.map((v) => v.name));
  for (const variable of local ?? []) {
    if (isSecretVariable(variable) && !names.has(variable.name)) result.push(variable);
  }
  return result;
}

/**
 * Troca as regras de um "dono" (grupo ou sem grupo) pelas de fora, no lugar onde as antigas
 * estavam (a ordem da lista é a prioridade). Regras de aba ficam; o cURL local da regra fica.
 */
function replaceOwnedRules(rules: Rule[], isOwned: (rule: Rule) => boolean, incoming: Rule[], groupId: string | undefined): Rule[] {
  const incomingIds = new Set(incoming.map((rule) => rule.id));
  const localById = new Map(rules.map((rule) => [rule.id, rule]));
  const isReplaced = (rule: Rule) => rule.scope.type !== 'tab' && (isOwned(rule) || incomingIds.has(rule.id));
  const placed = incoming.map((rule) => {
    const local = localById.get(rule.id);
    const curl = local?.curl;
    return { ...restoreRuleSecretsFromLocal(rule, local), ...(groupId ? { groupId } : {}), ...(curl ? { curl } : {}) } as Rule;
  });
  const result: Rule[] = [];
  let isInserted = false;
  for (const rule of rules) {
    if (!isReplaced(rule)) {
      result.push(rule);
      continue;
    }
    if (!isInserted) {
      result.push(...placed);
      isInserted = true;
    }
  }
  if (!isInserted) result.push(...placed);
  return result;
}

/**
 * Aplica entidades de fora ao estado local. `updates`: chave → entidade nova, ou null para apagar.
 * Remoções primeiro, depois as trocas (uma regra que mudou de grupo sai de um e entra no outro).
 * Mantém o que é só local: regras de aba, cURL, "recolhido" e variáveis secretas.
 */
export function applySyncEntitiesToState(state: SyncLocalState, updates: Map<string, SyncEntity | null>): SyncLocalState {
  let { rules, groups, environments } = state;
  let { appearance, privacy } = state;
  const ordered = [...updates].sort(([, a], [, b]) => Number(a !== null) - Number(b !== null));
  for (const [key, entity] of ordered) {
    const groupId = getGroupIdFromEntityKey(key);
    if (entity === null) {
      if (groupId) {
        groups = groups.filter((group) => group.id !== groupId);
        rules = rules.flatMap((rule) => {
          if (rule.groupId !== groupId) return [rule];
          return rule.scope.type === 'tab' ? [{ ...rule, groupId: undefined }] : [];
        });
      } else if (key === UNGROUPED_ENTITY_KEY) {
        const groupIds = new Set(groups.map((group) => group.id));
        rules = rules.filter((rule) => rule.scope.type === 'tab' || (!!rule.groupId && groupIds.has(rule.groupId)));
      } else if (key === ENVIRONMENTS_ENTITY_KEY) {
        environments = [];
      }
      continue;
    }
    if (entity.kind === 'group') {
      const id = entity.group.id;
      const previous = groups.find((group) => group.id === id);
      const variables = mergeSecretVariables(entity.group.variables, previous?.variables);
      const next: RuleGroup = {
        id, name: entity.group.name, enabled: entity.group.enabled, collapsed: previous?.collapsed ?? false,
        createdAt: entity.group.createdAt, ...(variables.length ? { variables } : {}),
      };
      groups = previous ? groups.map((group) => (group.id === id ? next : group)) : [...groups, next];
      rules = replaceOwnedRules(rules, (rule) => rule.groupId === id, entity.rules, id);
    } else if (entity.kind === 'ungrouped') {
      const groupIds = new Set(groups.map((group) => group.id));
      rules = replaceOwnedRules(rules, (rule) => !rule.groupId || !groupIds.has(rule.groupId), entity.rules, undefined);
    } else if (entity.kind === 'environments') {
      const localById = new Map(environments.map((environment) => [environment.id, environment]));
      environments = entity.environments.map((environment) => ({
        ...environment, variables: mergeSecretVariables(environment.variables, localById.get(environment.id)?.variables),
      }));
    } else {
      appearance = { ...(appearance ?? entity.appearance), palette: entity.appearance.palette };
      privacy = { ...(privacy ?? entity.privacy), maskSensitiveData: entity.privacy.maskSensitiveData };
    }
  }
  return { rules, groups, environments, ...(appearance ? { appearance } : {}), ...(privacy ? { privacy } : {}) };
}

/**
 * Primeira sincronização (sem base) com os dois lados diferentes em "sem grupo" ou nos ambientes:
 * junta os dois (o que só existe de um lado entra), para nenhum computador apagar o do outro.
 * Nos itens com o mesmo id, vale o de `preferred`.
 */
export function mergeSyncEntitiesWithoutBase(preferred: SyncEntity, other: SyncEntity): SyncEntity {
  if (preferred.kind === 'ungrouped' && other.kind === 'ungrouped') {
    const ids = new Set(preferred.rules.map((rule) => rule.id));
    return { kind: 'ungrouped', rules: [...preferred.rules, ...other.rules.filter((rule) => !ids.has(rule.id))] };
  }
  if (preferred.kind === 'environments' && other.kind === 'environments') {
    const ids = new Set(preferred.environments.map((environment) => environment.id));
    return { kind: 'environments', environments: [...preferred.environments, ...other.environments.filter((e) => !ids.has(e.id))] };
  }
  if (preferred.kind === 'group' && other.kind === 'group') {
    const ids = new Set(preferred.rules.map((rule) => rule.id));
    return { ...preferred, rules: [...preferred.rules, ...other.rules.filter((rule) => !ids.has(rule.id))] };
  }
  return preferred;
}
