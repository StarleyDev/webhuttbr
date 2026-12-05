/**
 * Configurações → "Sincronizar entre computadores" (chrome.storage.sync, a conta do navegador):
 * liga/desliga (desligado por padrão), mostra o estado (sincronizado, pendente, erro, cota) e o uso
 * da cota, e "Sincronizar agora". Quem sincroniza é o service worker (background/browser-sync.ts).
 */
import { BROWSER_SYNC_QUOTA, type BrowserSyncState, type BrowserSyncStatus } from '../shared/browser-sync';
import { getBrowserSyncSettings, getBrowserSyncStatus, runBrowserSync, saveBrowserSyncSettings } from '../shared/browser-sync-engine';
import { createElement, formatTime, showToast } from '../shared/dom';
import { getCurrentLanguage, t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS } from '../shared/storage';
import { registerCommandProvider, type PaletteCommand } from './command-registry';
import { createSettingsCard } from './settings-card';

const STATE_KEYS: Record<BrowserSyncState, TranslationKey> = {
  off: 'browserSync.stateOff',
  synced: 'browserSync.stateSynced',
  pending: 'browserSync.statePending',
  error: 'browserSync.stateError',
  quota: 'browserSync.stateQuota',
};

const STATE_TONES: Record<BrowserSyncState, 'ok' | 'warn' | 'danger' | 'muted'> = {
  off: 'muted', synced: 'ok', pending: 'warn', error: 'danger', quota: 'danger',
};

let cardBody: HTMLElement | undefined;
let isEnabled = false;
let status: BrowserSyncStatus | undefined;

function formatKilobytes(bytes: number): string {
  return new Intl.NumberFormat(getCurrentLanguage(), { maximumFractionDigits: 1 }).format(bytes / 1024);
}

async function runBrowserSyncNow(): Promise<void> {
  const result = await runBrowserSync();
  if (result.state === 'synced') showToast(t('browserSync.syncedToast'));
  else showToast(t(STATE_KEYS[result.state]), result.state === 'pending' ? 'ok' : 'error');
}

async function setBrowserSyncEnabled(isChecked: boolean): Promise<void> {
  isEnabled = isChecked;
  await saveBrowserSyncSettings({ enabled: isChecked });
  showToast(t(isChecked ? 'browserSync.enabledToast' : 'browserSync.disabledToast'));
}

function renderBrowserSyncCard(): void {
  if (!cardBody?.isConnected) return;
  const state: BrowserSyncState = isEnabled ? (status && status.state !== 'off' ? status.state : 'pending') : 'off';
  const bytes = status?.bytesInUse ?? 0;
  const quota = status?.quotaBytes ?? BROWSER_SYNC_QUOTA.totalBytes;
  const percent = Math.min(100, Math.round((bytes / quota) * 100));
  const usageText = t('browserSync.usage', { used: formatKilobytes(bytes), total: formatKilobytes(quota), percent });
  const toggle = createElement('input', {
    type: 'checkbox', id: 'browser-sync-enabled', checked: isEnabled,
    onchange: (e: Event) => void setBrowserSyncEnabled((e.target as HTMLInputElement).checked),
  });
  cardBody.replaceChildren(...[
    createElement('div', { class: 'settings-option-list' },
      createElement('label', { class: 'settings-option-row' },
        createElement('span', { class: 'settings-option-text' },
          createElement('span', { class: 'settings-option-stack' },
            createElement('strong', {}, t('browserSync.enable')),
            createElement('span', { class: 'settings-option-help' }, t('browserSync.enableHelp')),
          ),
        ),
        toggle,
      ),
    ),
    createElement('div', { class: 'folder-sync-status', role: 'status', 'aria-live': 'polite', id: 'browser-sync-status', 'data-state': state },
      createElement('span', { class: `sync-state-dot is-${STATE_TONES[state]}`, 'aria-hidden': 'true' }),
      createElement('span', { class: 'folder-sync-status-text' }, t(STATE_KEYS[state])),
      status?.lastSyncedAt && isEnabled ? createElement('span', { class: 'muted small' }, t('browserSync.lastSynced', { time: formatTime(status.lastSyncedAt) })) : null,
    ),
    isEnabled ? createElement('div', { class: 'sync-usage' },
      createElement('div', {
        class: `sync-usage-bar ${state === 'quota' ? 'is-over' : ''}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100,
        'aria-valuenow': percent, 'aria-valuetext': usageText, 'aria-label': t('browserSync.usageLabel'),
      }, createElement('span', { class: 'sync-usage-fill', style: `width: ${percent}%` })),
      createElement('span', { class: 'small', id: 'browser-sync-usage' }, usageText),
    ) : null,
    isEnabled && state === 'quota' ? createElement('p', { class: 'settings-card-note status-error' }, t('browserSync.quotaHelp')) : null,
    isEnabled && status?.unreadableCount ? createElement('p', { class: 'settings-card-note' }, t('browserSync.unreadable', { count: status.unreadableCount })) : null,
    isEnabled && state === 'error' && status?.error ? createElement('p', { class: 'settings-card-note status-error' }, status.error) : null,
    isEnabled ? createElement('div', { class: 'row' },
      createElement('button', { type: 'button', class: 'btn', id: 'browser-sync-now', onclick: () => void runBrowserSyncNow() },
        createIcon('reload'), ` ${t('browserSync.syncNow')}`),
    ) : null,
    createElement('p', { class: 'settings-card-note' }, t('browserSync.secretsNote')),
  ].filter((node) => !!node) as Node[]);
}

async function refreshBrowserSyncCard(): Promise<void> {
  [isEnabled, status] = await Promise.all([getBrowserSyncSettings().then((s) => s.enabled), getBrowserSyncStatus()]);
  renderBrowserSyncCard();
}

/** Cartão das Configurações (recriado a cada redesenho da aba; o estado fica no módulo). */
export function createBrowserSyncSection(): HTMLElement {
  cardBody = createElement('div', { class: 'folder-sync-body' });
  const card = createSettingsCard({ title: t('browserSync.title'), description: t('browserSync.description'), id: 'browser-sync-settings' }, cardBody);
  renderBrowserSyncCard();
  return card;
}

export function initBrowserSyncSection(): void {
  void refreshBrowserSyncCard();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (STORAGE_KEYS.browserSyncStatus in changes || STORAGE_KEYS.browserSyncSettings in changes)) void refreshBrowserSyncCard();
  });
  registerCommandProvider('settings.browserSync', buildBrowserSyncCommands);
}

function buildBrowserSyncCommands(): PaletteCommand[] {
  if (!isEnabled) return [];
  return [{
    id: 'browserSync.now', category: 'settings', icon: 'reload', title: t('browserSync.commandSyncNow'),
    keywords: ['sync', 'sincronizar', 'computadores', 'computers', 'conta', 'account'], run: () => runBrowserSyncNow(),
  }];
}
