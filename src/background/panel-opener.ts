/**
 * Abre o painel a pedido do popup. Fica no service worker porque o popup fecha assim que
 * perde o foco: se ele mesmo focasse a aba do painel, morreria antes de mandar o destino.
 */
import type { RuntimeMessage } from '../shared/types';

/** Aba do painel já aberta (a mais recente, se houver mais de uma). */
async function findOpenPanelTab(): Promise<{ tabId: number; windowId: number } | undefined> {
  const panelUrl = chrome.runtime.getURL('panel.html');
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
  const panel = contexts.reverse().find((c) => c.documentUrl?.startsWith(panelUrl) && c.tabId >= 0);
  return panel ? { tabId: panel.tabId, windowId: panel.windowId } : undefined;
}

/**
 * Se já houver um painel aberto, manda o destino (regra, nova regra, aba Escuta) e foca a aba,
 * sem recarregar: uma edição não salva no painel não se perde. Senão, abre um painel novo.
 */
export async function openPanelWithTarget(query: Record<string, string>): Promise<void> {
  const existing = await findOpenPanelTab();
  if (!existing) {
    const params = new URLSearchParams(query).toString();
    await chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') + (params ? `?${params}` : '') });
    return;
  }
  if (Object.keys(query).length > 0) {
    const message: RuntimeMessage = { type: 'showPanelTarget', targetTabId: existing.tabId, query };
    await chrome.runtime.sendMessage(message).catch(() => undefined);
  }
  await chrome.tabs.update(existing.tabId, { active: true });
  await chrome.windows.update(existing.windowId, { focused: true });
}
