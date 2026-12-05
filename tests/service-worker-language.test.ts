import { afterEach, describe, expect, it, vi } from 'vitest';

type StorageListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;

/** chrome.storage falso: idioma salvo e os listeners de onChanged. */
function stubChromeStorage(savedLanguage: string | undefined): { listeners: StorageListener[] } {
  const listeners: StorageListener[] = [];
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: vi.fn(async (key: string) => (savedLanguage ? { [key]: savedLanguage } : {})) },
      onChanged: { addListener: (listener: StorageListener) => listeners.push(listener) },
    },
  });
  return { listeners };
}

describe('idioma do service worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('usa o idioma salvo nas mensagens de erro, não o do navegador', async () => {
    stubChromeStorage('en');
    const { setCurrentLanguage, t } = await import('../src/shared/i18n');
    setCurrentLanguage('pt-BR'); // como num navegador em português
    const { waitForSavedLanguage, startServiceWorkerLanguageSync } = await import('../src/background/service-worker-language');
    startServiceWorkerLanguageSync();
    await waitForSavedLanguage();
    expect(t('script.errorTimeout', { ms: 5000 })).toBe('the code took longer than 5000 ms and was stopped');
  });

  it('segue a troca de idioma feita nas Configurações', async () => {
    const { listeners } = stubChromeStorage('en');
    const { STORAGE_KEYS } = await import('../src/shared/storage');
    const { getCurrentLanguage } = await import('../src/shared/i18n');
    const { waitForSavedLanguage, startServiceWorkerLanguageSync } = await import('../src/background/service-worker-language');
    startServiceWorkerLanguageSync();
    await waitForSavedLanguage();
    expect(getCurrentLanguage()).toBe('en');
    listeners.forEach((listener) => listener({ [STORAGE_KEYS.language]: { newValue: 'pt-BR' } }, 'local'));
    expect(getCurrentLanguage()).toBe('pt-BR');
  });

  it('lê o storage uma vez só', async () => {
    stubChromeStorage('pt-BR');
    const { waitForSavedLanguage } = await import('../src/background/service-worker-language');
    await Promise.all([waitForSavedLanguage(), waitForSavedLanguage()]);
    expect(chrome.storage.local.get).toHaveBeenCalledTimes(1);
  });
});
