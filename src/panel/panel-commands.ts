/**
 * Comandos da paleta que dependem do estado do painel (regras, grupos, telas): o painel passa as
 * ações em `registerPanelCommands` e este módulo monta a lista na hora de abrir a paleta.
 * Escuta, coleções, injeções e aparência registram os seus nos próprios módulos.
 */
import { t, type TranslationKey } from '../shared/i18n';
import type { IconName } from '../shared/icons';
import { getActiveEnvironmentId, getEnvironments, getSettings, saveActiveEnvironmentId, saveSettings } from '../shared/storage';
import type { Rule, RuleGroup } from '../shared/types';
import { registerCommandProvider, showPanelView, type PaletteCommand } from './command-registry';

export interface PanelCommandActions {
  getRules: () => Rule[];
  getGroups: () => RuleGroup[];
  /** Há regra aberta no editor (o "Salvar regra" só aparece com ela). */
  hasOpenRule: () => boolean;
  openRule: (ruleId: string) => void | Promise<void>;
  startNewRule: () => void | Promise<void>;
  saveOpenRule: () => void | Promise<void>;
  promptNewGroup: () => void | Promise<void>;
  setRuleEnabled: (ruleId: string, enabled: boolean) => void | Promise<void>;
  setGroupEnabled: (groupId: string, enabled: boolean) => void | Promise<void>;
  /** Mostra o grupo na lista de regras (abre se estiver recolhido) e leva o foco até ele. */
  showGroup: (groupId: string) => void | Promise<void>;
  focusRuleSearch: () => void;
  exportRules: () => void | Promise<void>;
  openImportFile: () => void;
  openScenarios: () => void | Promise<void>;
  openCurlImport: () => void | Promise<void>;
  toggleSensitiveDataMask: () => void | Promise<void>;
  isSensitiveDataMaskEnabled: () => boolean;
  openEnvironmentSettings: () => void;
  /** Regras na lixeira (7 dias); com zero, o comando da lixeira não aparece. */
  getTrashedRuleCount: () => number;
  openRuleTrash: () => void | Promise<void>;
  /** Há requisições pausadas por breakpoint (a área Pausas só aparece no rail com elas). */
  hasPausedRequests: () => boolean;
}

/** Telas do painel na paleta ("Ir para …"), com o rótulo da aba. */
const NAVIGATION_TARGETS: Array<{ view: string; labelKey: TranslationKey; icon: IconName; keywords?: string[] }> = [
  { view: 'rules', labelKey: 'tab.rules', icon: 'clipboard', keywords: ['rules', 'regras'] },
  { view: 'listen', labelKey: 'tab.listen', icon: 'radio', keywords: ['listen', 'network', 'rede', 'captura'] },
  { view: 'collections', labelKey: 'tab.collections', icon: 'folder', keywords: ['collections', 'postman'] },
  { view: 'sessions', labelKey: 'tab.sessions', icon: 'video', keywords: ['sessions', 'gravação', 'rrweb'] },
  { view: 'personas', labelKey: 'tab.personas', icon: 'users', keywords: ['personas', 'login', 'usuários', 'cookies'] },
  { view: 'log', labelKey: 'tab.log', icon: 'clock', keywords: ['log', 'histórico'] },
  { view: 'settings', labelKey: 'tab.settings', icon: 'settings', keywords: ['settings', 'preferências'] },
  { view: 'help', labelKey: 'tab.help', icon: 'help', keywords: ['help', 'ajuda', 'manual'] },
];

/** Tecla atual de um comando global do manifest (o usuário pode ter trocado em chrome://extensions/shortcuts). */
async function getGlobalShortcut(commandName: string): Promise<string | undefined> {
  try {
    return (await chrome.commands.getAll()).find((command) => command.name === commandName)?.shortcut || undefined;
  } catch {
    return undefined;
  }
}

function getRuleDetail(rule: Rule): string {
  const methods = rule.match.methods.length ? `${rule.match.methods.join(',')} ` : '';
  return `${methods}${rule.match.url}`.trim();
}

function buildNavigationCommands(actions: PanelCommandActions): PaletteCommand[] {
  const commands: PaletteCommand[] = NAVIGATION_TARGETS.map((target) => ({
    id: `navigate:${target.view}`, category: 'navigate', icon: target.icon, iconTone: 'ref',
    title: t('commandPalette.goTo', { view: t(target.labelKey) }), keywords: target.keywords,
    run: () => showPanelView(target.view),
  }));
  if (actions.hasPausedRequests()) {
    commands.push({ id: 'navigate:pauses', category: 'navigate', icon: 'pause', iconTone: 'shelf',
      title: t('commandPalette.goTo', { view: t('tab.pauses') }), keywords: ['breakpoint', 'pausas', 'paused'],
      run: () => showPanelView('pauses') });
  }
  const trashedCount = actions.getTrashedRuleCount();
  if (trashedCount > 0) {
    commands.push({ id: 'rules.trash', category: 'rules', icon: 'trash', iconTone: 'guard', title: t('commandPalette.openTrash'),
      detail: t('commandPalette.groupRuleCount', { count: trashedCount }), keywords: ['trash', 'lixeira', 'excluídas', 'restaurar', 'undo'],
      run: () => actions.openRuleTrash() });
  }
  return commands;
}

function buildRuleCommands(actions: PanelCommandActions): PaletteCommand[] {
  const groupsById = new Map(actions.getGroups().map((group) => [group.id, group]));
  const commands: PaletteCommand[] = [
    { id: 'rules.new', category: 'rules', icon: 'plus', iconTone: 'outgoing', title: t('commandPalette.newRule'),
      keywords: ['new rule', 'criar', 'adicionar'], run: () => actions.startNewRule() },
    { id: 'rules.curl', category: 'rules', icon: 'clipboard-paste', iconTone: 'incoming', title: t('commandPalette.pasteCurl'),
      keywords: ['curl', 'colar', 'paste', 'importar', 'mock'], run: () => actions.openCurlImport() },
    { id: 'rules.search', category: 'rules', icon: 'search', title: t('commandPalette.searchRules'), shortcut: 'Mod+K',
      keywords: ['find', 'filtrar', 'procurar'], run: () => actions.focusRuleSearch() },
    { id: 'rules.scenarios', category: 'rules', icon: 'layout-template', iconTone: 'outgoing', title: t('commandPalette.openScenarios'),
      keywords: ['scenarios', 'templates', 'modelos', 'erro 500', 'lenta'], run: () => actions.openScenarios() },
    { id: 'rules.export', category: 'rules', icon: 'upload', iconTone: 'outgoing', title: t('commandPalette.exportRules'),
      keywords: ['export', 'backup', 'json', 'salvar arquivo'], run: () => actions.exportRules() },
    { id: 'rules.import', category: 'rules', icon: 'download', iconTone: 'shelf', title: t('commandPalette.importFile'),
      keywords: ['import', 'har', 'postman', 'openapi', 'requestly', 'arquivo'], run: () => actions.openImportFile() },
  ];
  if (actions.hasOpenRule()) {
    commands.push({ id: 'rules.save', category: 'rules', icon: 'check', title: t('commandPalette.saveRule'), shortcut: 'Mod+S',
      keywords: ['save'], run: () => actions.saveOpenRule() });
  }
  for (const rule of actions.getRules()) {
    const group = rule.groupId ? groupsById.get(rule.groupId) : undefined;
    const detail = group ? `${group.name} · ${getRuleDetail(rule)}` : getRuleDetail(rule);
    commands.push(
      { id: `rule.open:${rule.id}`, category: 'rules', icon: 'pencil', title: t('commandPalette.openRule', { name: rule.name }), detail,
        keywords: [rule.match.url, 'edit', 'editar'], run: () => actions.openRule(rule.id) },
      { id: `rule.toggle:${rule.id}`, category: 'rules', icon: rule.enabled ? 'circle-x' : 'circle-check', iconTone: rule.enabled ? 'guard' : 'outgoing',
        title: t(rule.enabled ? 'commandPalette.disableRule' : 'commandPalette.enableRule', { name: rule.name }), detail,
        keywords: [rule.match.url, rule.enabled ? 'off' : 'on'], run: () => actions.setRuleEnabled(rule.id, !rule.enabled) },
    );
  }
  return commands;
}

function buildGroupCommands(actions: PanelCommandActions): PaletteCommand[] {
  const rules = actions.getRules();
  const commands: PaletteCommand[] = [
    { id: 'groups.new', category: 'groups', icon: 'folder-plus', iconTone: 'outgoing', title: t('commandPalette.newGroup'),
      keywords: ['new group', 'criar', 'pasta'], run: () => actions.promptNewGroup() },
  ];
  for (const group of actions.getGroups()) {
    const ruleCount = rules.filter((rule) => rule.groupId === group.id).length;
    const detail = t('commandPalette.groupRuleCount', { count: ruleCount });
    commands.push(
      { id: `group.open:${group.id}`, category: 'groups', icon: 'folder', iconTone: 'ref', title: t('commandPalette.openGroup', { name: group.name }),
        detail, run: () => actions.showGroup(group.id) },
      { id: `group.toggle:${group.id}`, category: 'groups', icon: group.enabled ? 'circle-x' : 'circle-check', iconTone: group.enabled ? 'guard' : 'outgoing',
        title: t(group.enabled ? 'commandPalette.disableGroup' : 'commandPalette.enableGroup', { name: group.name }), detail,
        keywords: [group.enabled ? 'off' : 'on'], run: () => actions.setGroupEnabled(group.id, !group.enabled) },
    );
  }
  return commands;
}

async function buildEnvironmentCommands(actions: PanelCommandActions): Promise<PaletteCommand[]> {
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  const commands: PaletteCommand[] = environments.map((environment) => ({
    id: `environment.use:${environment.id}`, category: 'environments', icon: 'circle-dot', iconTone: 'ref',
    title: t('commandPalette.useEnvironment', { name: environment.name }),
    detail: environment.id === activeId ? t('commandPalette.activeMark') : undefined,
    keywords: ['env', 'environment', 'trocar'],
    run: () => saveActiveEnvironmentId(environment.id),
  }));
  if (environments.length) {
    commands.push({ id: 'environment.none', category: 'environments', icon: 'circle', title: t('commandPalette.noEnvironment'),
      detail: activeId === undefined ? t('commandPalette.activeMark') : undefined, keywords: ['env', 'nenhum', 'none'],
      run: () => saveActiveEnvironmentId(undefined) });
  }
  commands.push({ id: 'environment.manage', category: 'environments', icon: 'settings', title: t('commandPalette.manageEnvironments'),
    keywords: ['env', 'variáveis', 'variables'], run: () => actions.openEnvironmentSettings() });
  return commands;
}

async function buildSettingsCommands(actions: PanelCommandActions): Promise<PaletteCommand[]> {
  const [settings, toggleShortcut] = await Promise.all([getSettings(), getGlobalShortcut('toggle-extension')]);
  const isMaskOn = actions.isSensitiveDataMaskEnabled();
  return [
    { id: 'settings.toggleExtension', category: 'settings', icon: 'shield', iconTone: settings.enabled ? 'guard' : 'outgoing',
      title: t(settings.enabled ? 'commandPalette.disableExtension' : 'commandPalette.enableExtension'), shortcut: toggleShortcut,
      keywords: ['on', 'off', 'power', 'extensão', 'pausar'],
      run: async () => saveSettings({ ...(await getSettings()), enabled: !settings.enabled }) },
    { id: 'settings.toggleMask', category: 'settings', icon: 'lock', title: t(isMaskOn ? 'commandPalette.disableMask' : 'commandPalette.enableMask'),
      shortcut: 'Alt+L', keywords: ['lgpd', 'privacy', 'privacidade', 'cpf', 'token'], run: () => actions.toggleSensitiveDataMask() },
  ];
}

/** Registra os provedores do painel. Chame uma vez, com o painel pronto. */
export function registerPanelCommands(actions: PanelCommandActions): void {
  registerCommandProvider('panel.navigation', () => buildNavigationCommands(actions));
  registerCommandProvider('panel.rules', () => buildRuleCommands(actions));
  registerCommandProvider('panel.groups', () => buildGroupCommands(actions));
  registerCommandProvider('panel.environments', () => buildEnvironmentCommands(actions));
  registerCommandProvider('panel.settings', () => buildSettingsCommands(actions));
}
