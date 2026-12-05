/**
 * Comandos da paleta para as ferramentas da Escuta (busca no conteúdo, relatório de bug, feature
 * flags, asserções) e para entrar numa persona. As ferramentas da Escuta são acionadas pelos
 * próprios botões da barra (o módulo de cada uma continua dono do estado).
 */
import { t, type TranslationKey } from '../shared/i18n';
import type { IconName } from '../shared/icons';
import { enterPersonaInTab } from '../shared/persona-actions';
import { getPersonaHost, getPersonaOrigin, getPersonas } from '../shared/personas';
import { registerCommandProvider, showPanelView, type PaletteCommand } from './command-registry';

interface ListenToolTarget {
  id: string;
  buttonId: string;
  labelKey: TranslationKey;
  icon: IconName;
  shortcut?: string;
  keywords: string[];
  /** Botão que abre/fecha um painel: só clica se estiver fechado. */
  isToggle: boolean;
}

const LISTEN_TOOLS: ListenToolTarget[] = [
  { id: 'listen.contentSearch', buttonId: 'listen-content-search-toggle', labelKey: 'trafficSearch.toggle', icon: 'text-search',
    shortcut: 'Mod+Shift+F', keywords: ['search', 'content', 'body', 'buscar', 'tráfego'], isToggle: true },
  { id: 'listen.bugReport', buttonId: 'listen-bug-report', labelKey: 'bugReport.button', icon: 'bug',
    keywords: ['bug', 'report', 'relatório', 'issue', 'jira'], isToggle: false },
  { id: 'listen.featureFlags', buttonId: 'listen-feature-flags-toggle', labelKey: 'featureFlags.toggle', icon: 'flag',
    keywords: ['flags', 'feature', 'launchdarkly', 'toggle'], isToggle: true },
  { id: 'listen.assertions', buttonId: 'listen-assertions-toggle', labelKey: 'assertions.title', icon: 'shield-check',
    keywords: ['assertions', 'asserções', 'testes', 'checks'], isToggle: true },
];

function buildListenToolCommands(): PaletteCommand[] {
  return LISTEN_TOOLS.filter((tool) => document.getElementById(tool.buttonId)).map((tool) => ({
    id: tool.id, category: 'listen', icon: tool.icon, iconTone: 'incoming', shortcut: tool.shortcut, keywords: tool.keywords,
    title: t(tool.labelKey),
    run: () => {
      showPanelView('listen');
      const button = document.getElementById(tool.buttonId);
      if (!button) return;
      if (tool.isToggle && button.getAttribute('aria-expanded') === 'true') {
        button.focus();
        return;
      }
      button.click();
    },
  }));
}

/** "Entrar na persona" só para as que têm uma aba aberta no site (igual ao botão da tela Personas). */
async function buildPersonaCommands(): Promise<PaletteCommand[]> {
  const [personas, tabs] = await Promise.all([getPersonas(), chrome.tabs.query({})]);
  return personas.flatMap((persona) => {
    const tab = tabs.find((candidate) => getPersonaOrigin(candidate.url) === persona.origin);
    if (tab?.id === undefined) return [];
    const tabId = tab.id;
    return [{
      id: `persona.enter:${persona.id}`, category: 'navigate', icon: 'users' as const, iconTone: 'ref' as const,
      title: t('commandPalette.enterPersona', { name: persona.name }), detail: getPersonaHost(persona.origin),
      keywords: ['persona', 'login', 'usuário', 'user', 'cookies'],
      run: () => void enterPersonaInTab(persona, tabId),
    }];
  });
}

export function registerToolCommands(): void {
  registerCommandProvider('listen.tools', buildListenToolCommands);
  registerCommandProvider('personas', buildPersonaCommands);
}
