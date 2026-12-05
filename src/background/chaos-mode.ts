/**
 * Modo caos no service worker: o sorteio do motor CDP (por aba, zerado a cada navegação) e o
 * desligamento quando a aba alvo fecha ou o navegador reabre (ids de aba recomeçam do zero).
 * O contador do que o caos fez fica em chaos-stats.ts.
 */
import { getChaosConfig, getChaosForEngineOnTab, getChaosSettings, turnOffChaos } from '../shared/chaos';
import type { ChaosConfig } from '../shared/chaos';
import { createChaosPicker } from '../shared/chaos-roll';
import { STORAGE_KEYS } from '../shared/storage';
import type { Rule } from '../shared/types';
import { getCachedChaosConfig } from './rules-cache';

// ───────────────────────────── motor CDP ─────────────────────────────

/** Sorteador de cada aba (guarda as ocorrências de cada URL para a semente reproduzir). */
const pickerByTab = new Map<number, { config: ChaosConfig; pick: (method: string, url: string) => Rule | undefined }>();

/** O caos vale nesta aba pelo CDP? (decide se o debugger conecta e o padrão `*` do Fetch.enable) */
export async function isCdpChaosOnTab(tabId: number, pageUrl: string | undefined): Promise<boolean> {
  return !!getChaosForEngineOnTab(await getCachedChaosConfig(), 'cdp', tabId, pageUrl);
}

/**
 * Regra temporária do caos para uma requisição pausada na ida que nenhuma regra pegou (undefined =
 * segue normal). A navegação da página em si (documento) nunca é derrubada: só os recursos dela.
 */
export async function getCdpChaosRule(tabId: number, pageUrl: string | undefined, request: { method: string; url: string; resourceType?: string }): Promise<Rule | undefined> {
  const config = getChaosForEngineOnTab(await getCachedChaosConfig(), 'cdp', tabId, pageUrl);
  if (!config || request.resourceType === 'Document') return undefined;
  let entry = pickerByTab.get(tabId);
  if (entry?.config !== config) {
    entry = { config, pick: createChaosPicker(getChaosSettings(config), 'cdp') };
    pickerByTab.set(tabId, entry);
  }
  return entry.pick(request.method, request.url);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Página nova: o sorteio com semente recomeça, como no motor página.
  if (changeInfo.status === 'loading') pickerByTab.delete(tabId);
});

// ───────────────────────────── aba fechada / navegador reaberto ─────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  void getChaosConfig().then((config) => {
    if (config.enabled && config.target.type === 'tab' && config.target.tabId === tabId) return turnOffChaos();
    return undefined;
  });
});

/** Na subida do navegador: caos preso a uma aba que não existe mais desliga. */
async function turnOffChaosOnMissingTab(): Promise<void> {
  const config = await getChaosConfig();
  if (!config.enabled || config.target.type !== 'tab') return;
  const tabId = config.target.tabId;
  const isOpen = await chrome.tabs.get(tabId).then(() => true, () => false);
  if (!isOpen) await turnOffChaos();
}

chrome.runtime.onStartup.addListener(() => void turnOffChaosOnMissingTab());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(STORAGE_KEYS.chaosConfig in changes)) return;
  // Configuração nova: os sorteadores das abas recomeçam.
  pickerByTab.clear();
});
