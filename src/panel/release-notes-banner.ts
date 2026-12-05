/**
 * Faixa discreta "Novidades da vX" depois de uma atualização (o service worker marca a versão no
 * onInstalled). Um link para o changelog e um X que fecha de vez.
 */
import { createElement, getElementById } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS, getPendingReleaseNotesVersion, removePendingReleaseNotesVersion } from '../shared/storage';

export const CHANGELOG_URL = 'https://github.com/StarleyDev/webhuttbr/blob/master/CHANGELOG.md';

/** Desenha (ou esconde) a faixa conforme a versão pendente. */
export async function renderReleaseNotesBanner(): Promise<void> {
  const banner = getElementById('release-notes-banner');
  const version = await getPendingReleaseNotesVersion();
  banner.classList.toggle('hidden', !version);
  if (!version) {
    banner.replaceChildren();
    return;
  }
  banner.replaceChildren(
    createIcon('wand', { size: 14, tone: 'outgoing' }),
    createElement('span', {}, t('releaseNotes.title', { version })),
    createElement('a', {
      href: CHANGELOG_URL, target: '_blank', rel: 'noopener', class: 'release-notes-link',
      'aria-label': `${t('releaseNotes.link')} — ${t('releaseNotes.title', { version })}`,
    }, t('releaseNotes.link')),
    createElement('button', {
      class: 'icon-button release-notes-dismiss', type: 'button', title: t('releaseNotes.dismiss'), 'aria-label': t('releaseNotes.dismiss'),
      onclick: () => void removePendingReleaseNotesVersion(),
    }, createIcon('x', { size: 14 })),
  );
}

/** Desenha agora e acompanha a chave (fechar noutra aba do painel some aqui também). */
export function initReleaseNotesBanner(): void {
  void renderReleaseNotesBanner();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.releaseNotesVersion in changes) void renderReleaseNotesBanner();
  });
}
