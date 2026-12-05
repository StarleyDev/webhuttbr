/**
 * Aba Ajuda do painel: o que a extensão faz, como usar cada parte e o que ela não faz.
 * O texto fica nos dicionários (help.*), então segue o idioma escolhido nas Configurações.
 */
import { createElement, getElementById } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { HELP_SECTIONS, type HelpSection } from '../shared/help-sections';
import { createGitHuttBrPromoCard } from './githuttbr-promo';
import { createPaneResizer } from './pane-resizer';

/** Seção cuja lista é montada na hora com os atalhos atuais (chrome.commands). */
const SHORTCUTS_SECTION_ID = 'shortcuts';
/** Onde o usuário troca as teclas (o Brave aceita o endereço chrome:// também). */
const SHORTCUTS_SETTINGS_URL = 'chrome://extensions/shortcuts';

/** Atalhos globais como estão agora (teclas que o usuário definiu; "sem tecla" quando não tem). */
function renderCurrentShortcuts(): HTMLElement {
  const list = createElement('ul', { class: 'help-list help-shortcuts', id: 'help-shortcuts-list' });
  void chrome.commands.getAll().then((commands) => {
    list.replaceChildren(...commands.filter((command) => command.name && command.description).map((command) =>
      createElement('li', {},
        createElement('kbd', { class: `help-shortcut-key ${command.shortcut ? '' : 'is-empty'}` }, command.shortcut || t('help.shortcutsNoKey')),
        ` ${command.description}`)));
  }).catch(() => undefined);
  return createElement('div', { class: 'stack' },
    list,
    createElement('div', { class: 'row' },
      createElement('button', {
        type: 'button', class: 'btn', id: 'open-shortcut-settings',
        onclick: () => void chrome.tabs.create({ url: SHORTCUTS_SETTINGS_URL }),
      }, createIcon('keyboard'), ` ${t('help.shortcutsChange')}`),
      createElement('code', { class: 'muted small' }, SHORTCUTS_SETTINGS_URL),
    ),
  );
}

function renderHelpSection(section: HelpSection): HTMLElement {
  if (section.id === SHORTCUTS_SECTION_ID) {
    return createElement('section', { class: 'card stack help-section', id: `help-${section.id}` },
      createElement('h3', { class: 'row', style: 'gap: 6px' }, createIcon(section.icon, { tone: section.tone }), t(section.titleKey)),
      ...section.paragraphKeys.map((key) => createElement('p', {}, t(key))),
      renderCurrentShortcuts(),
    );
  }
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
  const index = renderHelpIndex();
  const layout = createElement('div', { class: 'help-layout' },
    index,
    createElement('div', { class: 'help-content stack' },
      createElement('h2', { class: 'row', style: 'gap: 8px' }, createIcon('help', { size: 16, tone: 'ref' }), t('help.title')),
      createElement('p', { class: 'muted' }, t('help.subtitle')),
      createGitHuttBrPromoCard(),
      ...HELP_SECTIONS.map(renderHelpSection),
    ),
  );
  index.append(createPaneResizer({
    paneId: 'helpIndex', container: layout, getPane: () => index, cssVariable: '--help-index-width', edge: 'end',
    labelKey: 'paneResizer.helpIndex',
  }));
  getElementById('help-view').replaceChildren(layout);
}
