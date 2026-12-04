/**
 * Aba Ajuda do painel: o que a extensão faz, como usar cada parte e o que ela não faz.
 * O texto fica nos dicionários (help.*), então segue o idioma escolhido nas Configurações.
 */
import { createElement, getElementById } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { type IconName, type IconTone, createIcon } from '../shared/icons';

interface HelpSection {
  id: string;
  icon: IconName;
  tone?: IconTone;
  titleKey: TranslationKey;
  /** Parágrafos (texto corrido: o porquê). */
  paragraphKeys: TranslationKey[];
  /** Itens de lista (passos ou opções). */
  itemKeys?: TranslationKey[];
  /** Lista numerada (passos em ordem) em vez de marcadores. */
  isOrdered?: boolean;
}

/** Guarda as chaves, não o texto: o idioma pode mudar com o painel aberto. */
const HELP_SECTIONS: HelpSection[] = [
  { id: 'what', icon: 'wand', tone: 'outgoing', titleKey: 'help.whatTitle', paragraphKeys: ['help.whatText1', 'help.whatText2'] },
  {
    id: 'quick-start', icon: 'send', tone: 'incoming', titleKey: 'help.quickStartTitle', paragraphKeys: [], isOrdered: true,
    itemKeys: ['help.quickStart1', 'help.quickStart2', 'help.quickStart3', 'help.quickStart4'],
  },
  {
    id: 'rules', icon: 'pencil', titleKey: 'help.rulesTitle', paragraphKeys: ['help.rulesText'],
    itemKeys: ['help.rulesMatch', 'help.rulesMode', 'help.rulesBody', 'help.rulesExtras'],
  },
  {
    id: 'engines', icon: 'circle-dot', tone: 'ref', titleKey: 'help.enginesTitle', paragraphKeys: ['help.enginesText'],
    itemKeys: ['help.enginesPage', 'help.enginesCdp'],
  },
  {
    id: 'scope', icon: 'globe', tone: 'outgoing', titleKey: 'help.scopeTitle', paragraphKeys: [],
    itemKeys: ['help.scopeGlobal', 'help.scopeTab'],
  },
  {
    id: 'groups', icon: 'folder', tone: 'ref', titleKey: 'help.groupsTitle', paragraphKeys: ['help.groupsText'],
    itemKeys: ['help.groupsPriority', 'help.groupsToggle', 'help.groupsDrag'],
  },
  {
    id: 'listen', icon: 'radio', tone: 'incoming', titleKey: 'help.listenTitle', paragraphKeys: ['help.listenText'],
    itemKeys: ['help.listenStart', 'help.listenCreate', 'help.listenLimits'],
  },
  {
    id: 'request', icon: 'clipboard-paste', tone: 'incoming', titleKey: 'help.requestTitle', paragraphKeys: ['help.requestText'],
    itemKeys: ['help.requestCurl', 'help.requestSend', 'help.requestTest'],
  },
  {
    id: 'popup', icon: 'panel', tone: 'ref', titleKey: 'help.popupTitle', paragraphKeys: ['help.popupText'],
  },
  {
    id: 'data', icon: 'file-json', tone: 'outgoing', titleKey: 'help.dataTitle', paragraphKeys: [],
    itemKeys: ['help.dataExport', 'help.dataImport', 'help.dataLog', 'help.dataSettings'],
  },
  {
    id: 'limits', icon: 'warning', tone: 'shelf', titleKey: 'help.limitsTitle', paragraphKeys: ['help.limitsText'],
    itemKeys: ['help.limitsPages', 'help.limitsPageEngine', 'help.limitsCdp', 'help.limitsPrivacy'],
  },
];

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
