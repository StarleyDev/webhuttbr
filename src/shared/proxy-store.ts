/**
 * Leitura e gravação do proxy e do Map Remote no storage (chaves próprias em STORAGE_KEYS).
 * Quem aplica no navegador é o service worker (background/proxy-manager.ts), que observa as chaves.
 */
import { type MapRemote, convertToMapRemotes } from './map-remote';
import {
  type ProxyConfig, type ProxyCredentials, type ProxyCredentialsByProfile, convertToProxyCredentials, sanitizeStoredProxyConfig,
} from './proxy-config';
import { STORAGE_KEYS } from './storage';

/** Último erro do proxy avisado pelo navegador (chrome.proxy.onProxyError). */
export interface ProxyLastError {
  at: number;
  error: string;
  details?: string;
}

export async function getProxyConfig(): Promise<ProxyConfig> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.proxyConfig);
  return sanitizeStoredProxyConfig(data[STORAGE_KEYS.proxyConfig]);
}

export async function saveProxyConfig(config: ProxyConfig): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.proxyConfig]: config });
}

export async function getProxyCredentials(): Promise<ProxyCredentialsByProfile> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.proxyCredentials);
  const stored = data[STORAGE_KEYS.proxyCredentials];
  const result: ProxyCredentialsByProfile = {};
  if (typeof stored !== 'object' || stored === null) return result;
  for (const [profileId, value] of Object.entries(stored as Record<string, unknown>)) {
    const credentials: ProxyCredentials | undefined = convertToProxyCredentials(value);
    if (credentials) result[profileId] = credentials;
  }
  return result;
}

export async function saveProxyCredentials(credentials: ProxyCredentialsByProfile): Promise<void> {
  if (Object.keys(credentials).length === 0) await chrome.storage.local.remove(STORAGE_KEYS.proxyCredentials);
  else await chrome.storage.local.set({ [STORAGE_KEYS.proxyCredentials]: credentials });
}

export async function getMapRemotes(): Promise<MapRemote[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.mapRemotes);
  return convertToMapRemotes(data[STORAGE_KEYS.mapRemotes]).mappings;
}

export async function saveMapRemotes(mappings: MapRemote[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.mapRemotes]: mappings });
}

export async function getProxyLastError(): Promise<ProxyLastError | undefined> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.proxyLastError);
  return data[STORAGE_KEYS.proxyLastError] as ProxyLastError | undefined;
}

export async function saveProxyLastError(error: ProxyLastError | undefined): Promise<void> {
  if (error) await chrome.storage.session.set({ [STORAGE_KEYS.proxyLastError]: error });
  else await chrome.storage.session.remove(STORAGE_KEYS.proxyLastError);
}

/**
 * Quem controla o proxy do navegador (`levelOfControl` do chrome.proxy.settings):
 * `controlled_by_this_extension`, `controllable_by_this_extension`,
 * `controlled_by_other_extensions` (outra extensão manda) ou `not_controllable` (política).
 */
export type ProxyControlLevel =
  | 'controlled_by_this_extension' | 'controllable_by_this_extension' | 'controlled_by_other_extensions' | 'not_controllable';

export function getProxyControlLevel(): Promise<ProxyControlLevel | undefined> {
  if (typeof chrome === 'undefined' || !chrome.proxy?.settings) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      chrome.proxy.settings.get({}, (details) => resolve(details?.levelOfControl as ProxyControlLevel | undefined));
    } catch {
      resolve(undefined);
    }
  });
}
