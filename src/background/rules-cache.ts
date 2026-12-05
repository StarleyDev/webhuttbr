import { type ChaosConfig, getChaosConfig } from '../shared/chaos';
import { attachGraphqlSchemasToRules } from '../shared/graphql-schema-rules';
import { applyGroupStateToRules } from '../shared/page-rules';
import { STORAGE_KEYS, getActiveEnvironment, getGraphqlSchemas, getGroups, getRules, getSettings } from '../shared/storage';
import type { Rule, Settings } from '../shared/types';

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
    const [rules, groups, activeEnvironment, graphqlSchemas] = await Promise.all([
      getRules(), getGroups(), getActiveEnvironment(), getGraphqlSchemas(),
    ]);
    // Os schemas do mock de GraphQL vão junto das regras que os usam.
    cachedRules = attachGraphqlSchemasToRules(applyGroupStateToRules(rules, groups, activeEnvironment), graphqlSchemas);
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
    || STORAGE_KEYS.graphqlSchemas in changes;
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
