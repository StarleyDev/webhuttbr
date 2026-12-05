/**
 * Linha discreta do popup quando o proxy da extensão está ativo ("Proxy: Empresa · Desligar"):
 * ele muda por onde o tráfego de todas as abas sai, então a pessoa precisa ver. Desligado, some.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { describeActiveProxy } from '../shared/proxy-config';
import { getProxyConfig, saveProxyConfig } from '../shared/proxy-store';
import { STORAGE_KEYS, getSettings } from '../shared/storage';

async function renderProxyNotice(notice: HTMLElement): Promise<void> {
  const [config, settings] = await Promise.all([getProxyConfig(), getSettings()]);
  const label = settings.enabled ? describeActiveProxy(config) : undefined;
  notice.classList.toggle('hidden', !label);
  if (!label) {
    notice.replaceChildren();
    return;
  }
  notice.title = t('proxy.popupTitle', { name: label });
  notice.replaceChildren(
    createIcon('network', { size: 13 }),
    createElement('span', { class: 'grow popup-travel-text' },
      createElement('span', { class: 'popup-travel-label' }, t('proxy.popupLabel')), ` ${label}`),
    createElement('button', {
      type: 'button', class: 'popup-travel-off', id: 'proxy-turn-off', 'aria-label': t('proxy.turnOffLabel'),
      onclick: async () => {
        const current = await getProxyConfig();
        const { fixedProfileId: _fixed, ...rest } = current;
        await saveProxyConfig({ ...rest, mode: 'off' });
      },
    }, t('proxy.turnOff')),
  );
}

/** Desenha a linha e a mantém atual (proxy ou extensão ligados/desligados em outro lugar). */
export function initProxyNotice(): void {
  const notice = document.getElementById('proxy-notice');
  if (!notice) return;
  void renderProxyNotice(notice);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (STORAGE_KEYS.proxyConfig in changes || STORAGE_KEYS.settings in changes)) {
      void renderProxyNotice(notice);
    }
  });
}
