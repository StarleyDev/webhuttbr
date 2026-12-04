import { applyGroupStateToRules } from '../shared/page-rules';
import { STORAGE_KEYS, getGroups, getRules, getSettings } from '../shared/storage';
import type { Rule, Settings } from '../shared/types';

/**
 * Cópia em memória das regras e configurações: o motor CDP consulta a cada requisição
 * pausada e não pode esperar uma leitura do storage toda vez.
 * As regras já vêm com o estado dos grupos aplicado (grupo desligado desliga as regras).
 * O service worker pode ser encerrado a qualquer momento, então a carga é preguiçosa.
 */
let cachedRules: Rule[] | undefined;
let cachedSettings: Settings | undefined;
const changeListeners: Array<() => void> = [];

export async function getCachedRules(): Promise<Rule[]> {
  if (!cachedRules) {
    const [rules, groups] = await Promise.all([getRules(), getGroups()]);
    cachedRules = applyGroupStateToRules(rules, groups);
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
  if (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes) {
    cachedRules = undefined;
    changed = true;
  }
  if (STORAGE_KEYS.settings in changes) {
    cachedSettings = undefined;
    changed = true;
  }
  if (changed) changeListeners.forEach((listener) => listener());
});
