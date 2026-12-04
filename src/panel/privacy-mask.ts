/**
 * Estado da Máscara LGPD no painel: lido do storage uma vez, mantido em memória para as telas
 * decidirem na hora de desenhar/copiar, e atualizado quando muda (Configurações, botão do
 * cabeçalho, Alt+L ou o popup).
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { DEFAULT_PRIVACY_SETTINGS, STORAGE_KEYS, getPrivacySettings, savePrivacySettings } from '../shared/storage';
import type { PrivacySettings } from '../shared/types';

let privacySettings: PrivacySettings = { ...DEFAULT_PRIVACY_SETTINGS };
const changeListeners: Array<() => void> = [];

export function isSensitiveDataMaskEnabled(): boolean {
  return privacySettings.maskSensitiveData;
}

/** Grava a escolha; as telas se redesenham pelo `chrome.storage.onChanged`. */
export async function saveSensitiveDataMaskEnabled(enabled: boolean): Promise<void> {
  privacySettings = { ...privacySettings, maskSensitiveData: enabled };
  await savePrivacySettings(privacySettings);
}

export async function toggleSensitiveDataMask(): Promise<void> {
  await saveSensitiveDataMaskEnabled(!isSensitiveDataMaskEnabled());
}

/** Avisa quando a máscara for ligada/desligada (aqui ou em outra tela da extensão). */
export function watchSensitiveDataMaskChanges(listener: () => void): void {
  changeListeners.push(listener);
}

export async function initPrivacyMask(): Promise<void> {
  privacySettings = await getPrivacySettings();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.privacy in changes)) return;
    const saved = changes[STORAGE_KEYS.privacy].newValue as Partial<PrivacySettings> | undefined;
    privacySettings = { ...DEFAULT_PRIVACY_SETTINGS, ...saved };
    changeListeners.forEach((listener) => listener());
  });
}

/** Selo "🔒 dados sensíveis mascarados", mostrado onde a máscara de fato trocou algo. */
export function createMaskedDataNotice(): HTMLElement {
  return createElement('span', { class: 'masked-notice', title: t('privacy.maskedNoticeTitle') },
    createIcon('lock', { size: 11 }), ` ${t('privacy.maskedNotice')}`);
}

/** Texto curto para juntar ao toast das exportações e cópias quando a máscara agiu. */
export function getMaskedToastSuffix(): string {
  return ` ${t('privacy.maskedToastSuffix')}`;
}
