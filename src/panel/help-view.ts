/**
 * Aba Ajuda do painel: o que a extensão faz, como usar cada parte e o que ela não faz.
 * O texto fica nos dicionários (help.*), então segue o idioma escolhido nas Configurações.
 */
import { createElement, getElementById } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { HELP_SECTIONS, type HelpSection } from '../shared/help-sections';

function renderHelpSection(section: HelpSection): HTMLElement {
  const items = section.itemKeys?.length
    ? createElement(section.isOrdered ? 'ol' : 'ul', { class: 'help-list' },
        ...section.itemKeys.map((key) => createElement('li', {}, t(key))))
    : null;
  return createElement('section', { class: 'card stack help-section', id: `help-${section.id}` },
    createElement('h3', { class: 'row', style: 'gap: 6px' }, createIcon(section.icon, { tone: section.tone }), t(section.titleKey)),
    ...section.paragraphKeys.map((key) => createElement('p', {}, t(key))),
    items,
  );
}

/** Índice lateral: rola até a seção sem mudar o endereço (o ?view=help continua valendo). */
function renderHelpIndex(): HTMLElement {
  return createElement('nav', { class: 'help-index stack' },
    createElement('div', { class: 'muted small' }, t('help.indexTitle')),
    ...HELP_SECTIONS.map((section) => createElement('a', {
      href: `#help-${section.id}`,
      onclick: (e: Event) => {
        e.preventDefault();
        document.getElementById(`help-${section.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    }, t(section.titleKey))),
  );
}

export function renderHelpView(): void {
  getElementById('help-view').replaceChildren(
    createElement('div', { class: 'help-layout' },
      renderHelpIndex(),
      createElement('div', { class: 'help-content stack' },
        createElement('h2', { class: 'row', style: 'gap: 8px' }, createIcon('help', { size: 16, tone: 'ref' }), t('help.title')),
        createElement('p', { class: 'muted' }, t('help.subtitle')),
        ...HELP_SECTIONS.map(renderHelpSection),
      ),
    ),
  );
}
