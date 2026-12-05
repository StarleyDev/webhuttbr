/**
 * URL da página de topo de cada aba, em memória, para o escopo por domínio no motor CDP (que precisa
 * dela a cada requisição pausada e não pode esperar um chrome.tabs.get toda vez).
 * Usa a URL pendente durante uma navegação (`pendingUrl`): o documento novo já casa com o host para
 * onde a aba está indo. O service worker pode ser encerrado; a carga é preguiçosa por aba.
 */
const pageUrlByTabId = new Map<number, string>();

/** URL que vale para o escopo: a pendente (navegando) ou a atual. */
export function getScopePageUrlOfTab(tab: chrome.tabs.Tab): string | undefined {
  return tab.pendingUrl || tab.url || undefined;
}

/** Guarda a URL da aba (chamado por quem já consultou as abas, como a reconciliação do CDP). */
export function setCachedTabPageUrl(tabId: number, url: string | undefined): void {
  if (url) pageUrlByTabId.set(tabId, url);
  else pageUrlByTabId.delete(tabId);
}

export async function getCachedTabPageUrl(tabId: number): Promise<string | undefined> {
  if (!pageUrlByTabId.has(tabId)) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab) setCachedTabPageUrl(tabId, getScopePageUrlOfTab(tab));
  }
  return pageUrlByTabId.get(tabId);
}

// Listeners no topo do módulo: acordam o service worker quando chega um evento.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status) setCachedTabPageUrl(tabId, getScopePageUrlOfTab(tab));
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  pageUrlByTabId.delete(removedTabId);
  pageUrlByTabId.delete(addedTabId);
});
chrome.tabs.onRemoved.addListener((tabId) => pageUrlByTabId.delete(tabId));
