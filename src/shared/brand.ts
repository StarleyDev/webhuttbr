/** Nome do produto e crédito do autor (mesmo formato do GitHuttBr, src/shared/brand.ts). */
import { createElement } from './dom';
import { t } from './i18n';

export const PRODUCT_NAME = 'WebHuttBr';
export const AUTHOR_NAME = 'Starley - Mestre Jedi';
export const AUTHOR_URL = 'https://github.com/StarleyDev';
/** Onde o "☕ Um café?" leva: o GitHub Sponsors aceita apoio único ou mensal (o mesmo link do README e do site). */
export const SUPPORT_URL = 'https://github.com/sponsors/StarleyDev';
/** Foto do GitHub pelo id da conta: continua valendo se o login mudar. */
const AUTHOR_AVATAR_URL = 'https://avatars.githubusercontent.com/u/9012499?s=64';

/**
 * Rodapé "com ♥ de Starley - Mestre Jedi" + "☕ Um café?" + versão, como no rodapé das configurações do GitHuttBr.
 * Sem internet a foto não carrega e some, ficando só o texto.
 */
/** Troca o crédito já desenhado pelo do idioma atual. */
export function redrawMadeByCredit(): void {
  document.querySelector('.made-by-footer')?.replaceWith(createMadeByCredit());
}

export function createMadeByCredit(): HTMLElement {
  const avatar = createElement('img', { src: AUTHOR_AVATAR_URL, alt: AUTHOR_NAME, draggable: 'false' });
  avatar.addEventListener('error', () => avatar.remove(), { once: true });
  return createElement('div', { class: 'made-by-footer' },
    createElement('a', { class: 'made-by', href: AUTHOR_URL, target: '_blank', rel: 'noopener', title: AUTHOR_URL },
      avatar,
      createElement('span', {}, t('brand.madeBy', { author: AUTHOR_NAME })),
    ),
    createElement('a', { class: 'buy-coffee', href: SUPPORT_URL, target: '_blank', rel: 'noopener', title: t('brand.buyCoffeeTitle') },
      t('brand.buyCoffee')),
    // Só o número: o nome do produto já está no cabeçalho, e a barra lateral tem 340 px no mínimo.
    createElement('span', { class: 'made-by-version', title: `${PRODUCT_NAME} v${chrome.runtime.getManifest().version}` },
      `v${chrome.runtime.getManifest().version}`),
  );
}
