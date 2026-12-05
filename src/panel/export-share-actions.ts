/**
 * Ações de exportar como código de teste e compartilhar por link, chamadas pelo menu do grupo,
 * pelo cabeçalho do editor de regra e pela paleta de comandos.
 */
import { t } from '../shared/i18n';
import { getGroups, getRules } from '../shared/storage';
import type { Rule, RuleGroup } from '../shared/types';
import { registerCommandProvider, showPanelView, type PaletteCommand } from './command-registry';
import { importSharedScenarioFromPrompt, openShareLinkDialog } from './scenario-share-dialog';
import { openTestCodeDialog } from './test-code-dialog';

export function openGroupTestCodeExport(group: RuleGroup, rules: Rule[]): void {
  void openTestCodeDialog({ selectedRuleIds: rules.filter((rule) => rule.groupId === group.id).map((rule) => rule.id) });
}

export function shareGroupByLink(group: RuleGroup, rules: Rule[]): void {
  void openShareLinkDialog({ rules: rules.filter((rule) => rule.groupId === group.id), name: group.name, variables: group.variables });
}

/** Regra aberta no editor (pode ter alterações ainda não salvas: vai como está). */
export function openRuleTestCodeExport(rule: Rule): void {
  void openTestCodeDialog({ selectedRuleIds: [rule.id], draftRule: rule });
}

export async function shareRuleByLink(rule: Rule): Promise<void> {
  const group = rule.groupId ? (await getGroups()).find((g) => g.id === rule.groupId) : undefined;
  await openShareLinkDialog({ rules: [rule], name: rule.name, variables: group?.variables });
}

async function buildExportShareCommands(): Promise<PaletteCommand[]> {
  const [rules, groups] = await Promise.all([getRules(), getGroups()]);
  return [
    {
      id: 'rules.exportTestCode', category: 'rules', icon: 'code', iconTone: 'outgoing', title: t('testCode.commandAll'),
      keywords: ['msw', 'playwright', 'cypress', 'puppeteer', 'test', 'teste', 'código', 'code'],
      run: () => {
        showPanelView('rules');
        void openTestCodeDialog({ selectedRuleIds: [] });
      },
    },
    {
      id: 'rules.importSharedLink', category: 'rules', icon: 'link', iconTone: 'incoming', title: t('share.commandImport'),
      keywords: ['link', 'share', 'compartilhar', 'importar', 'import'],
      run: () => {
        showPanelView('rules');
        void importSharedScenarioFromPrompt();
      },
    },
    ...groups.filter((group) => rules.some((rule) => rule.groupId === group.id)).map((group): PaletteCommand => ({
      id: `rules.shareGroup:${group.id}`, category: 'rules', icon: 'share', iconTone: 'outgoing',
      title: t('share.commandGroup', { group: group.name }), keywords: ['link', 'share', 'compartilhar'],
      run: () => shareGroupByLink(group, rules),
    })),
  ];
}

export function registerExportShareCommands(): void {
  registerCommandProvider('export-share', buildExportShareCommands);
}
