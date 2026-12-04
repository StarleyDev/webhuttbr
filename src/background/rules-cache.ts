import { applyGroupStateToRules } from '../shared/page-rules';
import { STORAGE_KEYS, getActiveEnvironment, getGroups, getRules, getSettings } from '../shared/storage';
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
    const [rules, groups, activeEnvironment] = await Promise.all([getRules(), getGroups(), getActiveEnvironment()]);
    cachedRules = applyGroupStateToRules(rules, groups, activeEnvironment);
  }
  return cachedRules;
}

export async function getCachedSettings(): Promise<Settings> {
  cachedSettings ??= await getSettings();
  return cachedSettings;
}

export function addRulesChangeListener(listener: () => void): void {
  changeListeners.push(listener);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let changed = false;
  const isRulesInputChanged = STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes
    || STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes;
  if (isRulesInputChanged) {
    cachedRules = undefined;
    changed = true;
  }
  if (STORAGE_KEYS.settings in changes) {
    cachedSettings = undefined;
    changed = true;
  }
  if (changed) changeListeners.forEach((listener) => listener());
});
