/**
 * Modo caos: configuração salva, onde vale (uma aba ou domínios), contador do que ele fez e as
 * frases do painel/popup. O sorteio e a regra temporária ficam em chaos-roll.ts (vai para a página).
 */
import { type ChaosOutcomeKind, type ChaosSettings, CHAOS_OUTCOME_KINDS } from './chaos-roll';
import { isDomainPatternValid, isPageUrlInDomainScope, normalizeDomainPattern } from './domain-scope';
import { STORAGE_KEYS } from './storage';
import type { RuleEngine } from './types';

/** Onde o caos vale. Padrão: só uma aba (para não quebrar o navegador inteiro). */
export type ChaosTarget =
  | { type: 'tab'; tabId: number; tabTitle?: string }
  | { type: 'domains'; patterns: string[] };

export interface ChaosConfig extends ChaosSettings {
  enabled: boolean;
  target: ChaosTarget;
  engine: RuleEngine;
}

/** Quantas chamadas o caos alterou desde que foi ligado, por tipo (`STORAGE_KEYS.chaosStats`). */
export interface ChaosStats {
  since: number;
  total: number;
  byKind: Record<ChaosOutcomeKind, number>;
}

export const DEFAULT_CHAOS_EXCEPTIONS = ['/auth', '/login', '/oauth', '/token'];

export function createDefaultChaosConfig(): ChaosConfig {
  return {
    enabled: false,
    target: { type: 'tab', tabId: -1 },
    engine: 'page',
    failurePercent: 10,
    serverErrorPercent: 10,
    tooManyRequestsPercent: 5,
    truncatePercent: 0,
    delayPercent: 20,
    delayMinMs: 300,
    delayMaxMs: 2000,
    seed: '',
    exceptions: [...DEFAULT_CHAOS_EXCEPTIONS],
  };
}

export function createEmptyChaosStats(since: number): ChaosStats {
  return { since, total: 0, byKind: Object.fromEntries(CHAOS_OUTCOME_KINDS.map((kind) => [kind, 0])) as Record<ChaosOutcomeKind, number> };
}

/** Só os campos do sorteio (o que vai para o motor página). */
export function getChaosSettings(config: ChaosConfig): ChaosSettings {
  const {
    failurePercent, serverErrorPercent, tooManyRequestsPercent, truncatePercent, delayPercent, delayMinMs, delayMaxMs, seed, exceptions,
  } = config;
  return { failurePercent, serverErrorPercent, tooManyRequestsPercent, truncatePercent, delayPercent, delayMinMs, delayMaxMs, seed, exceptions };
}

/** O caos vale nesta aba? (`pageUrl`: página de topo, para os domínios) */
export function isChaosTargetingTab(config: ChaosConfig, tabId: number, pageUrl: string | undefined): boolean {
  if (!config.enabled) return false;
  if (config.target.type === 'tab') return config.target.tabId === tabId;
  return config.target.patterns.some((pattern) => isPageUrlInDomainScope(pageUrl, pattern));
}

/** Configuração ligada para este motor nesta aba (undefined = nada a fazer). */
export function getChaosForEngineOnTab(config: ChaosConfig | undefined, engine: RuleEngine, tabId: number, pageUrl: string | undefined): ChaosConfig | undefined {
  return config && config.engine === engine && isChaosTargetingTab(config, tabId, pageUrl) ? config : undefined;
}

export type ChaosConfigError = 'percentSum' | 'percentRange' | 'delayRange' | 'noDomains' | 'invalidDomain' | 'noTab';

/** Confere a configuração antes de ligar. undefined = ok. */
export function getChaosConfigError(config: ChaosConfig): ChaosConfigError | undefined {
  const percents = [config.failurePercent, config.serverErrorPercent, config.tooManyRequestsPercent, config.truncatePercent, config.delayPercent];
  if (percents.some((value) => !Number.isFinite(value) || value < 0 || value > 100)) return 'percentRange';
  const exclusive = config.failurePercent + config.serverErrorPercent + config.tooManyRequestsPercent + config.truncatePercent;
  if (exclusive > 100) return 'percentSum';
  if (!Number.isFinite(config.delayMinMs) || !Number.isFinite(config.delayMaxMs) || config.delayMinMs < 0 || config.delayMaxMs < config.delayMinMs) {
    return 'delayRange';
  }
  if (config.target.type === 'tab' && config.target.tabId < 0) return 'noTab';
  if (config.target.type === 'domains') {
    if (config.target.patterns.length === 0) return 'noDomains';
    if (config.target.patterns.some((pattern) => !isDomainPatternValid(pattern))) return 'invalidDomain';
  }
  return undefined;
}

/** Texto de uma lista (um por linha ou separados por vírgula) → padrões limpos. */
export function parseChaosList(text: string): string[] {
  return text.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
}

export function parseChaosDomains(text: string): string[] {
  return parseChaosList(text).map(normalizeDomainPattern).filter(Boolean);
}

/** Configuração lida do storage, com os campos que faltarem no padrão (versões antigas, edição à mão). */
export function sanitizeChaosConfig(value: unknown): ChaosConfig {
  const defaults = createDefaultChaosConfig();
  if (!value || typeof value !== 'object') return defaults;
  const data = value as Partial<ChaosConfig>;
  const number = (input: unknown, fallback: number) => (typeof input === 'number' && Number.isFinite(input) ? input : fallback);
  const target: ChaosTarget = data.target?.type === 'domains' && Array.isArray(data.target.patterns)
    ? { type: 'domains', patterns: data.target.patterns.filter((p): p is string => typeof p === 'string') }
    : data.target?.type === 'tab' && typeof data.target.tabId === 'number'
      ? { type: 'tab', tabId: data.target.tabId, ...(typeof data.target.tabTitle === 'string' ? { tabTitle: data.target.tabTitle } : {}) }
      : defaults.target;
  return {
    enabled: data.enabled === true,
    target,
    engine: data.engine === 'cdp' ? 'cdp' : 'page',
    failurePercent: number(data.failurePercent, defaults.failurePercent),
    serverErrorPercent: number(data.serverErrorPercent, defaults.serverErrorPercent),
    tooManyRequestsPercent: number(data.tooManyRequestsPercent, defaults.tooManyRequestsPercent),
    truncatePercent: number(data.truncatePercent, defaults.truncatePercent),
    delayPercent: number(data.delayPercent, defaults.delayPercent),
    delayMinMs: number(data.delayMinMs, defaults.delayMinMs),
    delayMaxMs: number(data.delayMaxMs, defaults.delayMaxMs),
    seed: typeof data.seed === 'string' ? data.seed : '',
    exceptions: Array.isArray(data.exceptions) ? data.exceptions.filter((p): p is string => typeof p === 'string') : defaults.exceptions,
  };
}

/** Soma um acerto do caos no contador. */
export function addHitToChaosStats(stats: ChaosStats, kind: ChaosOutcomeKind, count = 1): ChaosStats {
  return { ...stats, total: stats.total + count, byKind: { ...stats.byKind, [kind]: (stats.byKind[kind] ?? 0) + count } };
}

// ───────────────────────────── storage ─────────────────────────────

export async function getChaosConfig(): Promise<ChaosConfig> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.chaosConfig);
  return sanitizeChaosConfig(data[STORAGE_KEYS.chaosConfig]);
}

/** Trava da configuração: painel, popup ("Desligar") e o service worker (tempo esgotado) gravam. */
const CHAOS_CONFIG_LOCK = 'webhutt.chaosConfig';

export async function updateChaosConfig(change: (config: ChaosConfig) => ChaosConfig): Promise<ChaosConfig> {
  let next = createDefaultChaosConfig();
  await navigator.locks.request(CHAOS_CONFIG_LOCK, async () => {
    next = change(await getChaosConfig());
    await chrome.storage.local.set({ [STORAGE_KEYS.chaosConfig]: next });
  });
  return next;
}

/** Desliga o caos (popup, painel, aba fechada, tempo esgotado). Já desligado: não grava. */
export async function turnOffChaos(): Promise<void> {
  const current = await getChaosConfig();
  if (!current.enabled) return;
  await updateChaosConfig((config) => ({ ...config, enabled: false }));
}

export async function getChaosStats(): Promise<ChaosStats | undefined> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.chaosStats);
  return data[STORAGE_KEYS.chaosStats] as ChaosStats | undefined;
}

export async function saveChaosStats(stats: ChaosStats): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.chaosStats]: stats });
}
