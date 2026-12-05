/**
 * Idioma das mensagens geradas no service worker (tempo esgotado do código JS, sandbox
 * indisponível, regra não encontrada…). Sem isso o `t()` do SW ficava no idioma do navegador,
 * mesmo com outro idioma escolhido nas Configurações.
 */
import { loadSavedLanguage, watchLanguageChanges } from '../shared/i18n';

let savedLanguageLoading: Promise<void> | undefined;

/** Espera o idioma salvo ser aplicado (uma leitura por vida do SW; troca depois vem pelo watch). */
export function waitForSavedLanguage(): Promise<void> {
  savedLanguageLoading ??= loadSavedLanguage().then(() => undefined, () => undefined);
  return savedLanguageLoading;
}

/** Na subida do SW: lê o idioma salvo e passa a seguir a troca feita nas Configurações. */
export function startServiceWorkerLanguageSync(): void {
  void waitForSavedLanguage();
  // watchLanguageChanges já aplica o idioma novo (setCurrentLanguage); o SW não tem tela a redesenhar.
  watchLanguageChanges(() => undefined);
}
