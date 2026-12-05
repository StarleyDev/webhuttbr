/** Aba Configurações do painel: idioma, paleta de cores (Aparência), Privacidade (Máscara LGPD) e Permissões opcionais. */
import { PALETTE_OPTIONS, type PaletteOption, applyPaletteToDocument } from '../shared/appearance';
import { showConfirmDialog } from '../shared/app-dialog';
import { createElement, getElementById, showToast } from '../shared/dom';
import { LANGUAGE_OPTIONS, type TranslationKey, detectBrowserLanguage, isLanguage, setCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  OPTIONAL_PERMISSIONS, type OptionalPermission, getOptionalPermissionStates, removeOptionalPermission, requestOptionalPermission,
  watchOptionalPermissionChanges,
} from '../shared/optional-permissions';
import {
  STORAGE_KEYS, clearRuleUsage, getAppearance, getLanguagePreference, getPrivacySettings, removeLanguagePreference, saveAppearance, saveLanguagePreference,
  savePrivacySettings,
} from '../shared/storage';
import type { Language, PaletteId, PrivacySettings } from '../shared/types';
import { createEnvironmentsSection } from './environments-settings';
import { createSettingsCard } from './settings-card';
import { registerCommandProvider, type PaletteCommand } from './command-registry';
import { createBrowserSyncSection, initBrowserSyncSection } from './browser-sync-section';
import { createProjectFolderSection, initProjectFolderSync } from './project-folder-section';

/** Linha de opção: o texto à esquerda e o controle (checkbox, select) à direita. */
function createSettingsOptionRow(text: Node, control: HTMLElement, tag: 'label' | 'div' = 'label'): HTMLElement {
  return createElement(tag, { class: 'settings-option-row' }, createElement('span', { class: 'settings-option-text' }, text), control);
}

/** Miniatura da interface pintada com a paleta: fundo, cartão, botão de destaque e texto. */
function createPalettePreview(option: PaletteOption): HTMLElement {
  const { bg, elevated, accent, text } = option.swatches;
  return createElement('div', { class: 'palette-preview', style: `background: ${bg}` },
    createElement('div', { class: 'palette-preview-card', style: `background: ${elevated}` },
      createElement('span', { class: 'palette-preview-line', style: `background: ${text}` }),
      createElement('span', { class: 'palette-preview-line short', style: `background: ${text}` }),
      createElement('span', { class: 'palette-preview-button', style: `background: ${accent}` }),
    ),
  );
}

function createPaletteCard(option: PaletteOption, selected: PaletteId, onSelect: (id: PaletteId) => void): HTMLElement {
  const isSelected = option.id === selected;
  return createElement('button', {
    type: 'button',
    class: `palette-card ${isSelected ? 'selected' : ''}`,
    'aria-pressed': String(isSelected),
    title: t(option.descriptionKey),
    onclick: () => onSelect(option.id),
  },
    createPalettePreview(option),
    createElement('div', { class: 'palette-card-title' },
      createElement('span', { class: 'grow' }, t(option.nameKey)),
      isSelected ? createIcon('check', { tone: 'outgoing' }) : null,
    ),
    createElement('div', { class: 'help' }, t(option.descriptionKey)),
  );
}

/**
 * Troca o idioma desta aba na hora (via `onLanguageApplied`) e salva; o popup e as outras
 * abas do painel recebem pelo storage (watchLanguageChanges).
 */
function createLanguageSection(savedLanguage: Language | undefined, onLanguageApplied: () => void): HTMLElement {
  const select = createElement('select', {
    id: 'language-select',
    onchange: async (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      const isAutomatic = value === AUTOMATIC_LANGUAGE_VALUE;
      setCurrentLanguage(isAutomatic ? detectBrowserLanguage() : value as Language);
      onLanguageApplied();
      if (isAutomatic) await removeLanguagePreference();
      else await saveLanguagePreference(value as Language);
      showToast(t('settings.languageApplied'));
    },
  },
    createElement('option', { value: AUTOMATIC_LANGUAGE_VALUE, selected: !isLanguage(savedLanguage) }, t('settings.languageAutomatic')),
    ...LANGUAGE_OPTIONS.map((option) =>
      createElement('option', { value: option.id, selected: option.id === savedLanguage }, option.name)));
  return createSettingsCard({ title: t('settings.language'), description: t('settings.languageHelp') },
    createSettingsOptionRow(createElement('span', {}, t('settings.languageLabel')), select),
  );
}

/** Privacidade: a Máscara LGPD (o mesmo estado do botão "LGPD" do cabeçalho e do popup). */
function createPrivacySection(privacy: PrivacySettings): HTMLElement {
  const checkbox = createElement('input', {
    type: 'checkbox',
    id: 'mask-sensitive-data',
    checked: privacy.maskSensitiveData,
    onchange: async (e: Event) => {
      const maskSensitiveData = (e.target as HTMLInputElement).checked;
      await savePrivacySettings({ ...privacy, maskSensitiveData });
      showToast(t(maskSensitiveData ? 'privacy.enabledToast' : 'privacy.disabledToast'));
    },
  });
  const statusBadge = createElement('span', { class: `settings-status-badge ${privacy.maskSensitiveData ? 'is-on' : ''}` },
    t(privacy.maskSensitiveData ? 'settings.privacyOn' : 'settings.privacyOff'));
  return createSettingsCard({ title: t('settings.privacy'), description: t('settings.privacyHelp'), aside: statusBadge },
    createElement('div', { class: 'settings-option-list' },
      createSettingsOptionRow(createElement('span', { class: 'settings-option-stack' },
        createElement('strong', {}, t('settings.maskSensitiveData')),
        createElement('span', { class: 'settings-option-help' }, t('settings.maskSensitiveDataHelp')),
      ), checkbox),
    ),
    createElement('p', { class: 'settings-card-note' }, t('settings.maskSensitiveDataCaveat')),
  );
}

/** Contadores de uso das regras (número na lista e filtro "Nunca agiram"): botão para zerar. */
function createRuleUsageSection(): HTMLElement {
  return createSettingsCard({ title: t('settings.ruleUsage'), description: t('settings.ruleUsageHelp') },
    createElement('div', { class: 'row' },
      createElement('button', {
        type: 'button', class: 'btn btn-danger', id: 'clear-rule-usage',
        onclick: async () => {
          const isConfirmed = await showConfirmDialog({
            title: t('dialog.clearRuleUsageTitle'), message: t('settings.ruleUsageConfirmClear'), confirmLabel: t('settings.ruleUsageClear'), tone: 'danger',
          });
          if (!isConfirmed) return;
          await clearRuleUsage();
          showToast(t('settings.ruleUsageCleared'));
        },
      }, createIcon('eraser'), ` ${t('settings.ruleUsageClear')}`),
    ),
  );
}

const PERMISSION_TEXT_KEYS: Record<OptionalPermission, { name: TranslationKey; description: TranslationKey }> = {
  offscreen: { name: 'permissions.offscreenName', description: 'permissions.offscreenDescription' },
  userScripts: { name: 'permissions.userScriptsName', description: 'permissions.userScriptsDescription' },
  cookies: { name: 'permissions.cookiesName', description: 'permissions.cookiesDescription' },
  webRequestAuthProvider: { name: 'permissions.proxyAuthName', description: 'permissions.proxyAuthDescription' },
  alarms: { name: 'permissions.alarmsName', description: 'permissions.alarmsDescription' },
  notifications: { name: 'permissions.notificationsName', description: 'permissions.notificationsDescription' },
};

/**
 * Permissões opcionais: status de cada uma e o botão de conceder (pedido nativo no clique) ou
 * revogar. O cartão se redesenha pelo chrome.permissions.onAdded/onRemoved.
 */
function createPermissionsSection(states: Record<OptionalPermission, boolean>): HTMLElement {
  const rows = OPTIONAL_PERMISSIONS.map((permission) => {
    const isGranted = states[permission];
    const keys = PERMISSION_TEXT_KEYS[permission];
    const button = createElement('button', {
      type: 'button', class: `btn ${isGranted ? '' : 'btn-primary'} permission-toggle`,
      onclick: () => {
        // Conceder: o pedido sai direto no clique (gesto do usuário), sem await antes.
        if (!isGranted) {
          void requestOptionalPermission(permission).then((isNowGranted) => {
            if (!isNowGranted) showToast(t('permissions.denied'), 'error');
          });
          return;
        }
        void removeOptionalPermission(permission).then((isRemoved) => {
          showToast(isRemoved ? t('permissions.revokedToast') : t('permissions.removeFailed'), isRemoved ? 'ok' : 'error');
        });
      },
    }, isGranted ? t('permissions.revoke') : t('permissions.grant'));
    return createElement('div', { class: 'settings-option-row permission-row', 'data-permission': permission },
      createElement('span', { class: 'settings-option-text' },
        createElement('span', { class: 'settings-option-stack' },
          createElement('strong', {}, t(keys.name), ' ', createElement('code', { class: 'permission-api-name' }, permission)),
          createElement('span', { class: 'settings-option-help' }, t(keys.description)),
        ),
      ),
      createElement('span', { class: 'row permission-row-actions' },
        createElement('span', { class: `settings-status-badge permission-status ${isGranted ? 'is-on' : ''}` },
          isGranted ? t('permissions.granted') : t('permissions.notGranted')),
        button,
      ),
    );
  });
  return createSettingsCard({ title: t('settings.permissions'), description: t('settings.permissionsHelp'), id: 'permissions-settings' },
    createElement('div', { class: 'settings-option-list' }, ...rows),
  );
}

/** Valor do seletor para "seguir o idioma do navegador" (sem chave salva). */
const AUTOMATIC_LANGUAGE_VALUE = 'auto';

let onLanguageAppliedInPanel: () => void = () => undefined;

export async function renderSettingsView(): Promise<void> {
  const [appearance, savedLanguage, privacy, permissionStates] = await Promise.all([
    getAppearance(), getLanguagePreference(), getPrivacySettings(), getOptionalPermissionStates(),
  ]);
  const selectPalette = async (palette: PaletteId) => {
    if (palette === appearance.palette) return;
    applyPaletteToDocument(palette); // na hora; o popup e outras abas recebem pelo storage
    await saveAppearance({ ...appearance, palette });
    const option = PALETTE_OPTIONS.find((o) => o.id === palette);
    showToast(t('settings.paletteApplied', { name: option ? t(option.nameKey) : palette }));
  };

  getElementById('settings-view').replaceChildren(
    createElement('div', { class: 'settings-content' },
      createElement('h2', { class: 'settings-page-title' }, t('tab.settings')),
      createPrivacySection(privacy),
      createEnvironmentsSection(),
      createProjectFolderSection(),
      createBrowserSyncSection(),
      createRuleUsageSection(),
      createPermissionsSection(permissionStates),
      createLanguageSection(savedLanguage, onLanguageAppliedInPanel),
      createSettingsCard({ title: t('settings.appearance'), description: t('settings.appearanceHelp') },
        createElement('div', { class: 'palette-grid' },
          ...PALETTE_OPTIONS.map((option) => createPaletteCard(option, appearance.palette, (id) => void selectPalette(id))),
        ),
      ),
    ),
  );
}

/** `onLanguageApplied`: redesenha o painel inteiro no idioma novo. */
export function initSettingsView(onLanguageApplied: () => void): void {
  onLanguageAppliedInPanel = onLanguageApplied;
  void renderSettingsView();
  // Paleta, idioma ou máscara trocados em outra tela (aba do painel, cabeçalho, popup): redesenha.
  chrome.storage.onChanged.addListener((changes, area) => {
    const isWatchedKeyChanged = STORAGE_KEYS.appearance in changes || STORAGE_KEYS.language in changes || STORAGE_KEYS.privacy in changes;
    if (area === 'local' && isWatchedKeyChanged) void renderSettingsView();
  });
  // Permissão concedida ou revogada (aqui, no editor ou em chrome://extensions): atualiza o status.
  watchOptionalPermissionChanges(() => void renderSettingsView());
  registerCommandProvider('settings.appearance', buildAppearanceCommands);
  // Regras como código (.webhutt/) e sincronizar entre computadores: estado, automático e comandos.
  initProjectFolderSync();
  initBrowserSyncSection();
}

// ───────────────────────────── paleta de comandos ─────────────────────────────

/** Paleta de cores e idioma pela paleta de comandos (o mesmo efeito dos cartões e do seletor). */
async function buildAppearanceCommands(): Promise<PaletteCommand[]> {
  const [appearance, savedLanguage] = await Promise.all([getAppearance(), getLanguagePreference()]);
  const paletteCommands: PaletteCommand[] = PALETTE_OPTIONS.map((option) => ({
    id: `settings.palette:${option.id}`, category: 'settings', icon: 'palette',
    title: t('commandPalette.usePalette', { name: t(option.nameKey) }),
    detail: option.id === appearance.palette ? t('commandPalette.activeMark') : undefined,
    keywords: ['theme', 'tema', 'cores', 'colors', 'aparência'],
    run: async () => {
      applyPaletteToDocument(option.id);
      await saveAppearance({ ...(await getAppearance()), palette: option.id });
      showToast(t('settings.paletteApplied', { name: t(option.nameKey) }));
    },
  }));
  const languageCommands: PaletteCommand[] = LANGUAGE_OPTIONS.map((option) => ({
    id: `settings.language:${option.id}`, category: 'settings', icon: 'globe',
    title: t('commandPalette.useLanguage', { name: option.name }),
    detail: option.id === (isLanguage(savedLanguage) ? savedLanguage : detectBrowserLanguage()) ? t('commandPalette.activeMark') : undefined,
    keywords: ['language', 'idioma', 'língua', 'english', 'português'],
    run: async () => {
      setCurrentLanguage(option.id);
      onLanguageAppliedInPanel();
      await saveLanguagePreference(option.id);
      showToast(t('settings.languageApplied'));
    },
  }));
  return [...paletteCommands, ...languageCommands];
}
