/**
 * Base das janelas dos atalhos "Corrigir CORS" e "Bloquear rastreadores": a moldura (<dialog> na
 * fila das janelas próprias, foco que volta), o seletor "Onde vale", a prévia das regras e a
 * gravação do grupo no topo da lista (vale antes das regras que já existiam).
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { getDomainPatternFromUrl } from '../shared/domain-scope';
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { createRuleBehaviorBadges } from '../shared/rule-badges';
import { getRuleValidationErrors } from '../shared/rule-validation';
import { createGroup, updateGroups, updateRules } from '../shared/storage';
import type { Rule, RuleScope } from '../shared/types';

/** O painel diz o que fazer depois de criar o grupo (abrir a 1ª regra, redesenhar a lista). */
let onQuickFixRulesCreated: (firstRuleId: string) => void = () => undefined;

export function setQuickFixRulesCreatedListener(handler: (firstRuleId: string) => void): void {
  onQuickFixRulesCreated = handler;
}

/** Página http(s) usada por último (sugestão de "Só neste site"); vazio = nenhuma. */
export async function getRecentPageUrl(): Promise<string> {
  const tabs = (await chrome.tabs.query({})).filter((tab) => /^https?:/i.test(tab.url ?? ''));
  return [...tabs].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]?.url ?? '';
}

/** Grava o grupo (ligado) e as regras no topo das listas. */
export async function saveQuickFixGroup(name: string, buildRules: (groupId: string) => Rule[]): Promise<Rule[]> {
  const group = createGroup(name);
  const rules = buildRules(group.id);
  await updateGroups((groups) => [group, ...groups]);
  await updateRules((current) => [...rules, ...current]);
  return rules;
}

/**
 * "Onde vale": todas as abas ou só nas páginas do site sugerido. Global no motor CDP conecta o
 * debugger em todas as abas, então o site vem primeiro quando existe.
 */
export function renderScopeSelect(id: string, sitePattern: string, initial?: RuleScope): {
  element: HTMLElement; getScope: () => RuleScope;
} {
  const select = createElement('select', { id },
    ...(sitePattern ? [createElement('option', { value: 'domain' }, t('quickFix.scopeSite', { site: sitePattern }))] : []),
    createElement('option', { value: 'global' }, t('quickFix.scopeGlobal')));
  select.value = sitePattern && initial?.type !== 'global' ? 'domain' : 'global';
  return {
    element: createElement('label', { class: 'field' }, createElement('span', {}, t('quickFix.scopeLabel')), select),
    getScope: () => (select.value === 'domain' && sitePattern ? { type: 'domain', pattern: sitePattern } : { type: 'global' }),
  };
}

/** Padrão de domínio para o seletor a partir de uma URL ou origem. */
export function getSitePatternForScope(pageUrl: string | undefined): string {
  return getDomainPatternFromUrl(pageUrl);
}

/** Prévia das regras que serão criadas (nome, selos e padrão de URL). */
export function renderQuickFixPreview(rules: Rule[], groupName: string): HTMLElement {
  return createElement('div', { class: 'scenario-preview stack quick-fix-preview', 'aria-live': 'polite' },
    createElement('div', { class: 'scenario-preview-title' }, t('scenarios.previewTitle')),
    createElement('div', { class: 'small' }, t('scenarios.previewGroup', { group: groupName, count: rules.length })),
    ...rules.slice(0, 6).map((rule) => createElement('div', { class: 'scenario-preview-rule' },
      createElement('div', { class: 'row scenario-preview-rule-head' },
        createElement('span', { class: 'scenario-preview-rule-name' }, rule.name),
        ...createRuleBehaviorBadges(rule)),
      createElement('div', { class: 'small muted mono scenario-preview-match' },
        `${rule.match.methods.length ? `${rule.match.methods.join(', ')} · ` : ''}${rule.match.url}`))),
    rules.length > 6 ? createElement('div', { class: 'small muted' }, t('quickFix.previewMore', { count: rules.length - 6 })) : null,
  );
}

export interface QuickFixDialogParts {
  id: string;
  title: string;
  subtitle: string;
  /** Campos do formulário. */
  body: HTMLElement[];
  /** Onde o foco começa. */
  initialFocus?: HTMLElement;
  /** Monta as regras (com o id do grupo) e o nome do grupo; `errors` = o que impede criar. */
  getPlan: () => { groupName: string; buildRules: (groupId?: string) => Rule[]; errors: string[] };
  createLabel: string;
  createdToast: string;
}

/** Janela aberta ou esperando na fila (evita abrir duas iguais). */
const pendingDialogIds = new Set<string>();

/** Abre a janela na fila das janelas próprias. Resolve ao fechar (criado ou não). */
export function openQuickFixDialog(parts: QuickFixDialogParts): Promise<void> {
  if (pendingDialogIds.has(parts.id)) return Promise.resolve();
  pendingDialogIds.add(parts.id);
  return runInDialogQueue(() => new Promise<void>((resolve) => renderQuickFixDialog(parts, resolve)))
    .finally(() => pendingDialogIds.delete(parts.id));
}

function renderQuickFixDialog(parts: QuickFixDialogParts, onClosed: () => void): void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const titleId = `${parts.id}-title`;
  const subtitleId = `${parts.id}-subtitle`;
  const dialog = createElement('dialog', {
    class: 'scenario-gallery-dialog quick-fix-dialog', id: parts.id, 'aria-labelledby': titleId, 'aria-describedby': subtitleId,
  });
  const previewContainer = createElement('div');
  const error = createElement('div', { class: 'small status-error', role: 'alert' });
  let createdRuleId: string | undefined;

  const redrawPreview = () => {
    const plan = parts.getPlan();
    const rules = plan.buildRules();
    previewContainer.replaceChildren(rules.length ? renderQuickFixPreview(rules, plan.groupName) : createElement('span'));
    error.textContent = '';
  };
  const createButton = createElement('button', { class: 'btn btn-primary', type: 'button', 'data-action': 'create' }, parts.createLabel);
  createButton.addEventListener('click', async () => {
    const plan = parts.getPlan();
    const preview = plan.buildRules();
    const errors = [...plan.errors, ...preview.flatMap((rule) => getRuleValidationErrors(rule))];
    if (errors.length > 0 || preview.length === 0) {
      error.textContent = errors[0] ?? t('quickFix.nothingToCreate');
      return;
    }
    createButton.disabled = true;
    const created = await saveQuickFixGroup(plan.groupName, (groupId) => plan.buildRules(groupId));
    createdRuleId = created[0]?.id;
    dialog.close();
  });

  dialog.addEventListener('input', redrawPreview);
  dialog.addEventListener('change', redrawPreview);
  // Atalhos da página (Ctrl+S, Esc da importação de cURL…) não valem com a janela aberta.
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  dialog.addEventListener('close', () => {
    dialog.remove();
    onClosed();
    if (createdRuleId) {
      onQuickFixRulesCreated(createdRuleId);
      showToast(parts.createdToast);
    } else if (previousFocus?.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }, { once: true });

  dialog.append(createElement('div', { class: 'stack' },
    createElement('div', { class: 'row scenario-gallery-head' },
      createElement('h3', { class: 'grow', id: titleId }, parts.title),
      createElement('button', {
        class: 'icon-button', type: 'button', title: t('quickFix.close'), 'aria-label': t('quickFix.close'), onclick: () => dialog.close(),
      }, createIcon('x', { size: 16 }))),
    createElement('div', { class: 'help', id: subtitleId }, parts.subtitle),
    ...parts.body,
    previewContainer,
    error,
    createElement('div', { class: 'row' },
      createButton,
      createElement('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, t('common.cancel'))),
  ));
  document.body.append(dialog);
  dialog.showModal();
  redrawPreview();
  const initialFocus = parts.initialFocus ?? createButton;
  initialFocus.focus();
  // Lista longa: começa do topo (o foco põe o cursor no fim e rola até lá).
  if (initialFocus instanceof HTMLTextAreaElement) {
    initialFocus.setSelectionRange(0, 0);
    initialFocus.scrollTop = 0;
  }
}
