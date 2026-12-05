/**
 * Atalhos globais (`commands` do manifest): ligar/desligar a extensão, abrir o painel e
 * ligar/desligar o último grupo usado. O retorno visual é o badge: notificação pediria a
 * permissão "notifications", e o pedido aqui é não pedir permissão nova.
 */
import { getGroups, getLastUsedGroupId, getSettings, saveSettings, updateGroups } from '../shared/storage';
import { setBadgeForTab } from './hit-log';
import { openPanelWithTarget } from './panel-opener';

export const EXTENSION_COMMANDS = ['toggle-extension', 'open-panel', 'toggle-last-group'] as const;
export type ExtensionCommand = typeof EXTENSION_COMMANDS[number];

/** Quanto tempo o badge mostra o novo estado ("ON"/"OFF") antes de voltar à contagem da aba. */
const COMMAND_BADGE_FLASH_MS = 1500;
let badgeFlashTimer: ReturnType<typeof setTimeout> | undefined;

export function isExtensionCommand(value: string): value is ExtensionCommand {
  return (EXTENSION_COMMANDS as readonly string[]).includes(value);
}

/**
 * Mostra o estado no badge da aba ativa por um instante (o texto da aba passa na frente do
 * global, então só o global não apareceria numa aba com contagem). Depois volta ao que era.
 */
async function flashBadgeOnActiveTab(text: string): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tabId = tab?.id;
  if (tabId === undefined) return;
  await chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
  clearTimeout(badgeFlashTimer);
  badgeFlashTimer = setTimeout(() => void setBadgeForTab(tabId), COMMAND_BADGE_FLASH_MS);
}

/** Liga/desliga a extensão inteira (o mesmo interruptor do popup e do painel). Devolve o novo estado. */
async function toggleExtensionEnabled(): Promise<boolean> {
  const settings = await getSettings();
  const enabled = !settings.enabled;
  await saveSettings({ ...settings, enabled });
  await flashBadgeOnActiveTab(enabled ? 'ON' : 'OFF');
  return enabled;
}

/**
 * Liga/desliga o último grupo ligado/desligado (no painel, no popup ou por este atalho). Sem
 * nenhum registrado (ou excluído), usa o primeiro grupo da lista. Sem grupos, não faz nada.
 * Devolve o novo estado, ou undefined sem grupo.
 */
async function toggleLastUsedGroup(): Promise<boolean | undefined> {
  const [groups, lastUsedGroupId] = await Promise.all([getGroups(), getLastUsedGroupId()]);
  const group = groups.find((g) => g.id === lastUsedGroupId) ?? groups[0];
  if (!group) {
    await flashBadgeOnActiveTab('—');
    return undefined;
  }
  const enabled = !group.enabled;
  await updateGroups((current) => current.map((g) => (g.id === group.id ? { ...g, enabled } : g)));
  await flashBadgeOnActiveTab(enabled ? 'ON' : 'OFF');
  return enabled;
}

/** Executa o atalho. Exposto também em `globalThis` para o e2e (no headless não dá para apertar a tecla). */
export async function runExtensionCommand(command: string): Promise<void> {
  if (!isExtensionCommand(command)) return;
  switch (command) {
    case 'toggle-extension':
      await toggleExtensionEnabled();
      return;
    case 'open-panel':
      await openPanelWithTarget({});
      return;
    case 'toggle-last-group':
      await toggleLastUsedGroup();
      return;
  }
}

chrome.commands.onCommand.addListener((command) => void runExtensionCommand(command));
(globalThis as { webhuttbrRunExtensionCommand?: typeof runExtensionCommand }).webhuttbrRunExtensionCommand = runExtensionCommand;
