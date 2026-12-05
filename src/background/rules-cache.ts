import { type ChaosConfig, getChaosConfig } from '../shared/chaos';
import { attachGraphqlSchemasToRules } from '../shared/graphql-schema-rules';
import { applyGroupStateToRules } from '../shared/page-rules';
import { attachLibraryResponsesToRules, getResponseLibrary } from '../shared/response-library';
import { STORAGE_KEYS, getActiveEnvironment, getGraphqlSchemas, getGroups, getRules, getSettings } from '../shared/storage';
import type { Rule, Settings } from '../shared/types';
import { buildMapRemoteRules, convertToMapRemotes } from '../shared/map-remote';

/**
 * Cópia em memória das regras e configurações: o motor CDP consulta a cada requisição
 * pausada e não pode esperar uma leitura do storage toda vez.
 * As regras já vêm com o estado dos grupos aplicado (grupo desligado desliga as regras) e com as
 * variáveis do ambiente ativo; trocar o ambiente invalida o cache.
 * O service worker pode ser encerrado a qualquer momento, então a carga é preguiçosa.
 */
let cachedRules: Rule[] | undefined;
let cachedSettings: Settings | undefined;
const changeListeners: Array<() => void> = [];

export async function getCachedRules(): Promise<Rule[]> {
  if (!cachedRules) {
    const [rules, groups, activeEnvironment, graphqlSchemas, mapRemoteData, responseLibrary] = await Promise.all([
      getRules(), getGroups(), getActiveEnvironment(), getGraphqlSchemas(), chrome.storage.local.get(STORAGE_KEYS.mapRemotes), getResponseLibrary(),
    ]);
    // Map Remote nos motores CDP e página: regras sintéticas no fim (as do usuário valem antes).
    const mapRemoteRules = buildMapRemoteRules(convertToMapRemotes(mapRemoteData[STORAGE_KEYS.mapRemotes]).mappings);
    // Os schemas do mock de GraphQL vão junto das regras que os usam; as respostas da biblioteca
    // usadas por referência entram com o conteúdo atual.
    cachedRules = [...attachLibraryResponsesToRules(
      attachGraphqlSchemasToRules(applyGroupStateToRules(rules, groups, activeEnvironment), graphqlSchemas), responseLibrary), ...mapRemoteRules];
  }
  return cachedRules;
}

export async function getCachedSettings(): Promise<Settings> {
  cachedSettings ??= await getSettings();
  return cachedSettings;
}

/** Modo caos (o motor CDP consulta a cada requisição pausada; o storage muda pouco). */
let cachedChaosConfig: ChaosConfig | undefined;

export async function getCachedChaosConfig(): Promise<ChaosConfig> {
  cachedChaosConfig ??= await getChaosConfig();
  return cachedChaosConfig;
}

export function addRulesChangeListener(listener: () => void): void {
  changeListeners.push(listener);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let changed = false;
  const isRulesInputChanged = STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes
    || STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes
    || STORAGE_KEYS.graphqlSchemas in changes || STORAGE_KEYS.mapRemotes in changes
    || STORAGE_KEYS.responseLibrary in changes;
  if (isRulesInputChanged) {
    cachedRules = undefined;
    changed = true;
  }
  if (STORAGE_KEYS.chaosConfig in changes) {
    cachedChaosConfig = undefined;
    changed = true;
  }
  if (STORAGE_KEYS.settings in changes) {
    cachedSettings = undefined;
    changed = true;
  }
  if (changed) changeListeners.forEach((listener) => listener());
});
