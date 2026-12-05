/**
 * Popup: UMA linha quando o modo caos está ligado ("⚡ Modo caos ligado · esta aba · ⏱ 12 min ·
 * Desligar"). Ele quebra chamadas de propósito, então tem de estar à vista. Desligado, some.
 */
import { createAutoDisableBadge } from '../shared/auto-disable-badge';
import { setAutoDisableExpiry, updateAutoDisableTimers } from '../shared/auto-disable';
import { getChaosConfig, isChaosTargetingTab, turnOffChaos } from '../shared/chaos';
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS } from '../shared/storage';

async function turnOffChaosFromPopup(): Promise<void> {
  await turnOffChaos();
  await updateAutoDisableTimers((timers) => setAutoDisableExpiry(timers, { kind: 'chaos' }, undefined));
}

/** Desenha (ou esconde) a linha do caos para a aba atual do popup. */
export async function renderChaosNotice(notice: HTMLElement, tab: chrome.tabs.Tab | undefined): Promise<void> {
  const config = await getChaosConfig();
  notice.classList.toggle('hidden', !config.enabled);
  if (!config.enabled) {
    notice.replaceChildren();
    return;
  }
  const isOnThisTab = tab?.id !== undefined && isChaosTargetingTab(config, tab.id, tab.url);
  const where = isOnThisTab
    ? t('chaos.popupThisTab')
    : config.target.type === 'tab' ? t('chaos.popupOtherTab', { tabId: config.target.tabId }) : config.target.patterns.join(', ');
  notice.title = t('chaos.popupTitle');
  notice.replaceChildren(
    createIcon('zap', { size: 13 }),
    createElement('span', { class: 'grow popup-chaos-text' },
      createElement('span', { class: 'popup-chaos-label' }, t('chaos.popupActive')), ` ${where}`),
    createAutoDisableBadge({ kind: 'chaos' }),
    createElement('button', {
      type: 'button', class: 'popup-chaos-off', id: 'chaos-turn-off-popup', onclick: () => void turnOffChaosFromPopup(),
    }, t('chaos.turnOff')),
  );
}

/** Segue as mudanças da configuração do caos. */
export function watchChaosNotice(notice: HTMLElement, getTab: () => chrome.tabs.Tab | undefined): void {
  void renderChaosNotice(notice, getTab());
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.chaosConfig in changes) void renderChaosNotice(notice, getTab());
  });
}
