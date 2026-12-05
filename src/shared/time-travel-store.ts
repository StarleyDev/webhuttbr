/**
 * Leitura e gravação da viagem no tempo (por aba, no storage.session) e dos presets (storage.local).
 * Popup e painel gravam aqui; o service worker reage à mudança (storage.onChanged) e aplica.
 */
import { STORAGE_KEYS } from './storage';
import {
  type TabTimeTravel, type TimeTravelByTab, type TimeTravelPreset,
  normalizeTimeTravelPresets, normalizeTimeTravelSettings,
} from './time-travel';

/** Viagem de uma aba lida do storage, conferida campo a campo; undefined se inválida. */
export function normalizeTabTimeTravel(value: unknown): TabTimeTravel | undefined {
  const settings = normalizeTimeTravelSettings(value);
  if (!settings) return undefined;
  const raw = value as Record<string, unknown>;
  const engine = raw.engine === 'cdp' ? 'cdp' : 'page';
  const setAt = typeof raw.setAt === 'number' && Number.isFinite(raw.setAt) ? raw.setAt : Date.now();
  return { ...settings, engine, setAt };
}

export async function getTimeTravelByTab(): Promise<TimeTravelByTab> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.timeTravelByTab);
  const raw = data[STORAGE_KEYS.timeTravelByTab] as Record<string, unknown> | undefined;
  const byTab: TimeTravelByTab = {};
  for (const [tabId, value] of Object.entries(raw ?? {})) {
    const travel = normalizeTabTimeTravel(value);
    if (travel) byTab[tabId] = travel;
  }
  return byTab;
}

export async function getTimeTravelForTab(tabId: number): Promise<TabTimeTravel | undefined> {
  return (await getTimeTravelByTab())[String(tabId)];
}

/** Trava: popup, painel e service worker (aba fechada) podem gravar ao mesmo tempo. */
const TIME_TRAVEL_LOCK = 'webhutt.time-travel';

/** Liga/atualiza (travel) ou desliga (undefined) a viagem no tempo da aba. */
export function saveTimeTravelForTab(tabId: number, travel: TabTimeTravel | undefined): Promise<void> {
  return navigator.locks.request(TIME_TRAVEL_LOCK, async () => {
    const byTab = await getTimeTravelByTab();
    if (travel) byTab[String(tabId)] = travel;
    else if (String(tabId) in byTab) delete byTab[String(tabId)];
    else return;
    await chrome.storage.session.set({ [STORAGE_KEYS.timeTravelByTab]: byTab });
  }) as unknown as Promise<void>;
}

/** Tira as viagens das abas que não existem mais (fechadas com o service worker dormindo). */
export function removeTimeTravelOfClosedTabs(openTabIds: Set<number>): Promise<void> {
  return navigator.locks.request(TIME_TRAVEL_LOCK, async () => {
    const byTab = await getTimeTravelByTab();
    const closed = Object.keys(byTab).filter((tabId) => !openTabIds.has(Number(tabId)));
    if (!closed.length) return;
    for (const tabId of closed) delete byTab[tabId];
    await chrome.storage.session.set({ [STORAGE_KEYS.timeTravelByTab]: byTab });
  }) as unknown as Promise<void>;
}

export async function getTimeTravelPresets(): Promise<TimeTravelPreset[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.timeTravelPresets);
  return normalizeTimeTravelPresets(data[STORAGE_KEYS.timeTravelPresets]);
}

export async function saveTimeTravelPresets(presets: TimeTravelPreset[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.timeTravelPresets]: presets });
}
