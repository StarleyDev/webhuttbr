/**
 * Cartão de divulgação do GitHuttBr (cliente Git do mesmo autor) na Ajuda.
 * Só um link para o site: nada é carregado de fora (o logo vem empacotado em icons/).
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';

/** Site do GitHuttBr. */
export const GITHUTTBR_URL = 'https://git.huttbr.com/';

/** Cartão "Do mesmo autor: GitHuttBr", com logo, frase e link para o site. */
export function createGitHuttBrPromoCard(): HTMLElement {
  return createElement('aside', { class: 'card githuttbr-promo', id: 'githuttbr-promo', 'aria-labelledby': 'githuttbr-promo-title' },
    createElement('img', { class: 'githuttbr-promo-logo', src: 'icons/githuttbr-mark.png', alt: '', width: '56', height: '56' }),
    createElement('div', { class: 'stack githuttbr-promo-text' },
      createElement('div', { class: 'muted small githuttbr-promo-kicker' }, t('promo.githuttbrKicker')),
      createElement('h3', { id: 'githuttbr-promo-title' }, 'Git', createElement('span', {}, 'HuttBr')),
      createElement('p', {}, t('promo.githuttbrText')),
    ),
    createElement('a', {
      class: 'btn githuttbr-promo-link', href: GITHUTTBR_URL, target: '_blank', rel: 'noopener', id: 'githuttbr-promo-link',
    }, t('promo.githuttbrLink'), createIcon('external-link')),
  );
}
