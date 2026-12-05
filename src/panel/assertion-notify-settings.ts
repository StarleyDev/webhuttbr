/**
 * Asserções → notificação do sistema: a opção global (liga/desliga e intervalo mínimo por asserção)
 * no topo da seção e o "Notificar" de cada asserção no editor. Ligar pede a permissão opcional
 * `notifications` no clique; recusada, a opção não liga.
 */
import {
  ASSERTION_NOTIFY_MAX_INTERVAL_SECONDS, ASSERTION_NOTIFY_MIN_INTERVAL_SECONDS, type AssertionNotificationSettings,
  DEFAULT_ASSERTION_NOTIFICATION_SETTINGS, clampAssertionNotifyInterval, getAssertionNotificationSettings, saveAssertionNotificationSettings,
} from '../shared/assertion-notify';
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { getCachedOptionalPermission, hasOptionalPermission, requestOptionalPermission } from '../shared/optional-permissions';
import { STORAGE_KEYS } from '../shared/storage';
import type { TrafficAssertion } from '../shared/types';

let settings: AssertionNotificationSettings = { ...DEFAULT_ASSERTION_NOTIFICATION_SETTINGS };
let isWatching = false;
let onSettingsChanged: () => void = () => undefined;

/** Lê a opção global e segue as mudanças (`onChange` redesenha a seção). */
export async function watchAssertionNotificationSettings(onChange: () => void): Promise<void> {
  onSettingsChanged = onChange;
  settings = await getAssertionNotificationSettings();
  await hasOptionalPermission('notifications');
  if (isWatching) return;
  isWatching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.assertionNotifications in changes)) return;
    void getAssertionNotificationSettings().then((next) => {
      settings = next;
      onSettingsChanged();
    });
  });
}

/** Opção global: "Notificar falhas (notificação do sistema)" + "no máximo 1 a cada N s por asserção". */
export function renderAssertionNotificationSettings(): HTMLElement {
  const status = createElement('span', { class: 'small assertion-notify-status', role: 'status' });
  const isPermissionMissing = settings.enabled && getCachedOptionalPermission('notifications') === false;
  if (isPermissionMissing) status.textContent = t('assertionNotify.permissionMissing');
  const toggle = createElement('input', {
    type: 'checkbox', id: 'assertion-notify-enabled', checked: settings.enabled, 'aria-describedby': 'assertion-notify-help',
    onchange: (event: Event) => {
      const input = event.target as HTMLInputElement;
      if (!input.checked) {
        void saveAssertionNotificationSettings({ ...settings, enabled: false });
        return;
      }
      // O pedido sai direto no clique (gesto do usuário), antes de qualquer await.
      void requestOptionalPermission('notifications').then((isGranted) => {
        if (!isGranted) {
          input.checked = false;
          status.textContent = t('permissions.denied');
          showToast(t('permissions.denied'), 'error');
          return;
        }
        void saveAssertionNotificationSettings({ ...settings, enabled: true });
      });
    },
  });
  const interval = createElement('input', {
    type: 'number', id: 'assertion-notify-interval', class: 'mono', min: ASSERTION_NOTIFY_MIN_INTERVAL_SECONDS,
    max: ASSERTION_NOTIFY_MAX_INTERVAL_SECONDS, step: 5, value: String(settings.minIntervalSeconds), disabled: !settings.enabled,
    'aria-label': t('assertionNotify.intervalLabel'),
    onchange: (event: Event) => {
      const value = clampAssertionNotifyInterval(Number((event.target as HTMLInputElement).value));
      (event.target as HTMLInputElement).value = String(value);
      void saveAssertionNotificationSettings({ ...settings, minIntervalSeconds: value });
    },
  });
  return createElement('div', { class: 'assertion-notify-settings', id: 'assertion-notify-settings' },
    createElement('label', { class: 'check small', for: 'assertion-notify-enabled' },
      createElement('span', { class: 'switch switch-sm' }, toggle, createElement('span')),
      createIcon('bell', { size: 13 }),
      t('assertionNotify.globalToggle')),
    createElement('label', { class: 'small assertion-notify-interval', for: 'assertion-notify-interval' },
      t('assertionNotify.intervalPrefix'), interval, t('assertionNotify.intervalSuffix')),
    status,
    createElement('span', { id: 'assertion-notify-help', class: 'help' }, t('assertionNotify.globalHelp')),
  );
}

/** "Notificar" da asserção em edição (`onChange` grava). */
export function renderAssertionNotifyToggle(assertion: TrafficAssertion, onChange: () => void): HTMLElement {
  return createElement('label', {
    class: 'check small assertion-notify-toggle',
    title: settings.enabled ? t('assertionNotify.perAssertionTitle') : t('assertionNotify.perAssertionGlobalOffTitle'),
  },
    createElement('span', { class: 'switch' },
      createElement('input', {
        type: 'checkbox', class: 'assertion-notify', checked: assertion.notify === true,
        onchange: (event: Event) => {
          if ((event.target as HTMLInputElement).checked) assertion.notify = true;
          else delete assertion.notify;
          onChange();
        },
      }),
      createElement('span')),
    createIcon('bell', { size: 12 }),
    t('assertionNotify.perAssertion'));
}
