/**
 * Registro de comandos da paleta (Ctrl+Shift+P). Cada módulo do painel registra os seus com
 * `registerCommandProvider`; a paleta pede a lista na hora de abrir, então títulos e estados
 * (ligar/desligar, nomes de regras) saem sempre atuais e no idioma atual.
 *
 * Funcionalidade nova = um provedor novo (ou um comando a mais num existente). A paleta não
 * precisa mudar. Para trocar de tela use `showPanelView` (o painel define como se navega).
 */
import type { IconName, IconTone } from '../shared/icons';
import type { KnownCommandCategory, SearchableCommand } from '../shared/command-search';

/** Categorias conhecidas têm rótulo e ordem; um módulo futuro pode usar outra (vai para o fim). */
export type CommandCategory = KnownCommandCategory | (string & {});

export interface PaletteCommand extends SearchableCommand {
  /** Único e estável (os recentes são guardados por id): ex. `rule.toggle:<id da regra>`. */
  id: string;
  category: CommandCategory;
  /** Texto já traduzido. */
  title: string;
  /** Texto secundário à direita do título (ex.: URL da regra, "ativo"). */
  detail?: string;
  icon?: IconName;
  iconTone?: IconTone;
  /** Atalho mostrado ao lado: "Mod+S" (Mod = Ctrl ou ⌘), "Alt+L" ou o texto do chrome.commands. */
  shortcut?: string;
  run: () => void | Promise<void>;
}

export type CommandProvider = () => PaletteCommand[] | Promise<PaletteCommand[]>;

const providers = new Map<string, CommandProvider>();

/** Registra (ou troca, pelo mesmo `providerId`) os comandos de um módulo. */
export function registerCommandProvider(providerId: string, provider: CommandProvider): void {
  providers.set(providerId, provider);
}

export function removeCommandProvider(providerId: string): void {
  providers.delete(providerId);
}

/**
 * Todos os comandos agora, na ordem de registro. Um provedor com erro fica de fora (os outros
 * seguem); id repetido vale o primeiro.
 */
export async function getRegisteredCommands(): Promise<PaletteCommand[]> {
  const lists = await Promise.all([...providers.values()].map(async (provider) => {
    try {
      return await provider();
    } catch (error) {
      console.warn('[WebHuttBr] comandos da paleta:', error);
      return [];
    }
  }));
  const seen = new Set<string>();
  return lists.flat().filter((command) => {
    if (seen.has(command.id)) return false;
    seen.add(command.id);
    return true;
  });
}

// ───────────────────────────── navegação ─────────────────────────────

let panelViewNavigator: (view: string) => void = () => undefined;

/** O painel diz como trocar de tela (hoje abas no topo; no redesenho, a barra lateral). */
export function setPanelViewNavigator(navigator: (view: string) => void): void {
  panelViewNavigator = navigator;
}

/** Mostra uma tela do painel: 'rules', 'listen', 'collections', 'sessions', 'log', 'settings', 'help'. */
export function showPanelView(view: string): void {
  panelViewNavigator(view);
}
