/**
 * Leitura e gravação dos Testes da página por aba (storage.session). O painel grava; o service
 * worker reage à mudança (storage.onChanged) e aplica na aba.
 */
import { type PageTestsByTab, type TabPageTests, hasActivePageTests, normalizePageTestsByTab } from './page-tests';
import { STORAGE_KEYS } from './storage';

export async function getPageTestsByTab(): Promise<PageTestsByTab> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.pageTestsByTab);
  return normalizePageTestsByTab(data[STORAGE_KEYS.pageTestsByTab]);
}

/** Trava: painel e service worker (aba fechada) podem gravar ao mesmo tempo. */
const PAGE_TESTS_LOCK = 'webhutt.page-tests';

/** Liga/atualiza os testes da aba; sem nenhum teste ligado (ou undefined), tira a aba da lista. */
export function savePageTestsForTab(tabId: number, settings: TabPageTests | undefined): Promise<void> {
  return navigator.locks.request(PAGE_TESTS_LOCK, async () => {
    const byTab = await getPageTestsByTab();
    if (settings && hasActivePageTests(settings)) byTab[String(tabId)] = settings;
    else if (String(tabId) in byTab) delete byTab[String(tabId)];
    else return;
    await chrome.storage.session.set({ [STORAGE_KEYS.pageTestsByTab]: byTab });
  }) as unknown as Promise<void>;
}

/** Tira os testes das abas que não existem mais (fechadas com o service worker dormindo). */
export function removePageTestsOfClosedTabs(openTabIds: Set<number>): Promise<void> {
  return navigator.locks.request(PAGE_TESTS_LOCK, async () => {
    const byTab = await getPageTestsByTab();
    const closed = Object.keys(byTab).filter((tabId) => !openTabIds.has(Number(tabId)));
    if (!closed.length) return;
    for (const tabId of closed) delete byTab[tabId];
    await chrome.storage.session.set({ [STORAGE_KEYS.pageTestsByTab]: byTab });
  }) as unknown as Promise<void>;
}
