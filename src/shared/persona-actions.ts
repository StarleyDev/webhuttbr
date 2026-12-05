/**
 * Ações de persona com janela e aviso, usadas pelo painel (aba Personas) e pelo popup:
 * salvar o estado da aba com um nome e entrar numa persona (com confirmação).
 */
import { showConfirmDialog, showPromptDialog } from './app-dialog';
import { showToast } from './dom';
import { t } from './i18n';
import { PersonaError, applyPersonaToTab, getPersonaStateFromTab } from './persona-browser';
import { type SitePersona, createPersona, getPersonaCounts, savePersona } from './personas';

/** Mensagem do erro da persona no idioma atual. */
export function getPersonaErrorMessage(error: unknown): string {
  if (error instanceof PersonaError) {
    switch (error.code) {
      case 'notWebPage': return t('personas.errorNotWebPage');
      case 'otherOrigin': return t('personas.errorOtherOrigin');
      case 'noCookiesPermission': return t('personas.errorNoPermission');
      case 'scriptFailed': return t('personas.errorScript');
    }
  }
  return t('personas.errorGeneric', { error: error instanceof Error ? error.message : String(error) });
}

/** Resumo "2 cookies · 3 localStorage · 1 sessionStorage". */
export function describePersonaCounts(persona: SitePersona): string {
  const counts = getPersonaCounts(persona);
  return t('personas.counts', { cookies: counts.cookies, local: counts.localStorage, session: counts.sessionStorage });
}

/** Pede o nome, lê o estado da aba e grava a persona nova. */
export async function savePersonaFromTab(tabId: number, suggestedName = ''): Promise<SitePersona | undefined> {
  const name = await showPromptDialog({
    title: t('personas.saveTitle'), label: t('personas.nameLabel'), defaultValue: suggestedName, placeholder: t('personas.namePlaceholder'),
    confirmLabel: t('personas.save'), validate: (value) => (value ? undefined : t('personas.nameRequired')),
  });
  if (!name) return undefined;
  try {
    const persona = createPersona(name, await getPersonaStateFromTab(tabId));
    await savePersona(persona);
    showToast(t('personas.savedToast', { name: persona.name }));
    return persona;
  } catch (error) {
    showToast(getPersonaErrorMessage(error), 'error');
    return undefined;
  }
}

/** Confirma e entra na persona na aba (limpa o estado do site, aplica e recarrega). */
export async function enterPersonaInTab(persona: SitePersona, tabId: number): Promise<boolean> {
  const isConfirmed = await showConfirmDialog({
    title: t('personas.enterTitle', { name: persona.name }),
    message: t('personas.enterMessage', { origin: persona.origin, counts: describePersonaCounts(persona) }),
    confirmLabel: t('personas.enter'), tone: 'danger',
  });
  if (!isConfirmed) return false;
  try {
    const { rejectedCookies } = await applyPersonaToTab(persona, tabId);
    showToast(rejectedCookies ? t('personas.enteredWithRejected', { name: persona.name, count: rejectedCookies }) : t('personas.enteredToast', { name: persona.name }));
    return true;
  } catch (error) {
    showToast(getPersonaErrorMessage(error), 'error');
    return false;
  }
}
