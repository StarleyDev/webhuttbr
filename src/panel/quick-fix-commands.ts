/**
 * Onde os atalhos "Corrigir CORS" e "Bloquear rastreadores" aparecem: cartões na galeria de
 * cenários (lista de regras) e comandos na paleta. O painel diz o que fazer com o grupo criado.
 */
import { registerCommandProvider } from './command-registry';
import { openCorsFixDialog } from './cors-fix-dialog';
import { setQuickFixRulesCreatedListener } from './quick-fix-dialog';
import { registerScenarioShortcut } from './scenario-gallery';
import { openTrackerBlockDialog } from './tracker-block-dialog';
import { t } from '../shared/i18n';

export function initQuickFixes(options: { onRulesCreated: (firstRuleId: string) => void }): void {
  setQuickFixRulesCreatedListener(options.onRulesCreated);
  registerScenarioShortcut({
    id: 'cors-fix', icon: 'wand', tone: 'outgoing', titleKey: 'corsFix.title', descriptionKey: 'corsFix.cardDescription',
    open: () => void openCorsFixDialog(),
  });
  registerScenarioShortcut({
    id: 'tracker-block', icon: 'ban', tone: 'guard', titleKey: 'trackers.title', descriptionKey: 'trackers.cardDescription',
    open: () => void openTrackerBlockDialog(),
  });
  registerCommandProvider('quick-fixes', () => [
    {
      id: 'quickFix.corsFix', category: 'rules', icon: 'wand', iconTone: 'outgoing', title: t('corsFix.commandTitle'),
      keywords: ['cors', 'preflight', 'options', 'access-control', 'origin', 'corrigir', 'fix'],
      run: () => openCorsFixDialog(),
    },
    {
      id: 'quickFix.trackerBlock', category: 'rules', icon: 'ban', iconTone: 'guard', title: t('trackers.commandTitle'),
      keywords: ['tracker', 'rastreador', 'analytics', 'pixel', 'gtm', 'hotjar', 'bloquear', 'block'],
      run: () => openTrackerBlockDialog(),
    },
  ]);
}
