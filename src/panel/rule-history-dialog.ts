/**
 * Histórico de uma regra (versões anteriores, comparação com a atual e "Restaurar esta versão")
 * e Lixeira (regras excluídas nos últimos 7 dias). Os dois abrem num <dialog>; o painel decide o
 * que fazer ao restaurar (o editor pode estar com a regra aberta).
 */
import { showConfirmDialog } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { diffLines } from '../shared/hit-change';
import { getCurrentLanguage, t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  formatRuleForDiff, getRuleChangeFields, getTrashedRuleExpiry, type RuleChangeField, type RuleVersion, type TrashedRule,
} from '../shared/rule-history';
import { getRuleHistory, getRuleTrash, removeRulesFromTrash, restoreRuleFromTrash } from '../shared/storage';
import type { Rule } from '../shared/types';

/** Guarda a chave, não o texto: o idioma pode mudar com o painel aberto. */
const CHANGE_FIELD_KEYS: Record<RuleChangeField, TranslationKey> = {
  name: 'history.fieldName',
  enabled: 'history.fieldEnabled',
  group: 'history.fieldGroup',
  scope: 'history.fieldScope',
  engine: 'history.fieldEngine',
  match: 'history.fieldMatch',
  mode: 'history.fieldMode',
  status: 'history.fieldStatus',
  headers: 'history.fieldHeaders',
  body: 'history.fieldBody',
  request: 'history.fieldRequest',
  delay: 'history.fieldDelay',
  sequence: 'history.fieldSequence',
  stream: 'history.fieldStream',
  breakpoint: 'history.fieldBreakpoint',
  testRequest: 'history.fieldTestRequest',
  other: 'history.fieldOther',
};

function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(getCurrentLanguage(), { dateStyle: 'short', timeStyle: 'short' });
}

/** "URL, corpo" (o que o salvamento seguinte mudou). */
function getChangeSummaryText(before: Rule, after: Rule): string {
  const fields = getRuleChangeFields(before, after);
  return fields.length ? fields.map((field) => t(CHANGE_FIELD_KEYS[field])).join(', ') : t('history.noFieldChanges');
}

/** Diferença linha a linha entre a versão e a regra atual (JSON formatado). */
function renderRuleVersionDiff(version: Rule, current: Rule): HTMLElement {
  const lines = diffLines(formatRuleForDiff(version), formatRuleForDiff(current));
  const hasChanges = lines.some((line) => line.kind !== 'same');
  return createElement('div', { class: 'stack rule-history-diff' },
    createElement('div', { class: 'muted small' }, hasChanges ? t('history.diffHelp') : t('history.diffSame')),
    createElement('pre', { class: 'code diff' },
      ...lines.map((line) => createElement('div', { class: `diff-${line.kind}` },
        `${line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}${line.text}`))),
  );
}

function openDialog(className: string): HTMLDialogElement {
  const dialog = createElement('dialog', { class: `rule-history-dialog ${className}` });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  return dialog;
}

/**
 * Histórico da regra `current` (a versão salva). `onRestore` recebe a versão escolhida; o painel
 * grava e atualiza o editor.
 */
export async function openRuleHistoryDialog(current: Rule, onRestore: (version: RuleVersion) => void): Promise<void> {
  const versions = [...((await getRuleHistory())[current.id] ?? [])].reverse(); // mais recente primeiro
  const dialog = openDialog('rule-history');
  let selectedIndex = 0;

  const draw = () => {
    const selected = versions[selectedIndex];
    // O que mudou depois de cada versão: compara com a seguinte (mais nova) ou com a atual.
    const list = createElement('div', { class: 'rule-history-list', role: 'listbox' },
      ...versions.map((version, index) => {
        const newer = index === 0 ? current : versions[index - 1].rule;
        return createElement('button', {
          type: 'button', role: 'option', class: `rule-history-item ${index === selectedIndex ? 'selected' : ''}`,
          'aria-selected': String(index === selectedIndex),
          onclick: () => {
            selectedIndex = index;
            draw();
          },
        },
          createElement('span', { class: 'rule-history-date' }, formatDateTime(version.rule.updatedAt)),
          createElement('span', { class: 'rule-history-summary' }, t('history.changedAfter', { fields: getChangeSummaryText(version.rule, newer) })),
        );
      }));
    dialog.replaceChildren(
      createElement('div', { class: 'stack' },
        createElement('div', { class: 'row rule-history-head' },
          createElement('h3', { class: 'row grow', style: 'gap: 6px' }, createIcon('history', { tone: 'ref' }), t('history.title', { name: current.name })),
          createElement('button', { type: 'button', class: 'icon-button', title: t('history.close'), 'aria-label': t('history.close'), onclick: () => dialog.close() }, createIcon('x')),
        ),
        createElement('div', { class: 'help' }, t('history.help')),
        versions.length === 0
          ? createElement('div', { class: 'empty' }, t('history.empty'))
          : createElement('div', { class: 'rule-history-body' },
              list,
              createElement('div', { class: 'stack rule-history-detail' },
                createElement('div', { class: 'small' }, t('history.compareTitle', { date: formatDateTime(selected.rule.updatedAt) })),
                renderRuleVersionDiff(selected.rule, current),
                createElement('div', { class: 'row' },
                  createElement('button', {
                    type: 'button', class: 'btn btn-primary', 'data-action': 'restore-version',
                    onclick: () => {
                      dialog.close();
                      onRestore(selected);
                    },
                  }, createIcon('undo'), ` ${t('history.restore')}`),
                ),
              ),
            ),
      ),
    );
  };
  draw();
  dialog.showModal();
}

/** Lista "Lixeira": restaurar, excluir de vez ou esvaziar. `onRestored` é chamado com a regra devolvida à lista. */
export async function openRuleTrashDialog(onRestored: (rule: Rule) => void): Promise<void> {
  const dialog = openDialog('rule-trash');

  const draw = async () => {
    const trash: TrashedRule[] = (await getRuleTrash()).slice().reverse(); // excluída por último primeiro
    const now = Date.now();
    dialog.replaceChildren(
      createElement('div', { class: 'stack' },
        createElement('div', { class: 'row rule-history-head' },
          createElement('h3', { class: 'row grow', style: 'gap: 6px' }, createIcon('trash', { tone: 'guard' }), t('trash.title')),
          createElement('button', { type: 'button', class: 'icon-button', title: t('history.close'), 'aria-label': t('history.close'), onclick: () => dialog.close() }, createIcon('x')),
        ),
        createElement('div', { class: 'help' }, t('trash.help')),
        trash.length === 0
          ? createElement('div', { class: 'empty' }, t('trash.empty'))
          : createElement('div', { class: 'rule-trash-list' },
              ...trash.map((item) => createElement('div', { class: 'rule-trash-item' },
                createElement('div', { class: 'grow rule-trash-text' },
                  createElement('div', { class: 'rule-title' }, item.rule.name),
                  createElement('div', { class: 'rule-url mono' }, item.rule.match.url),
                  createElement('div', { class: 'help' }, t('trash.deletedAt', {
                    date: formatDateTime(item.deletedAt),
                    days: Math.max(1, Math.ceil((getTrashedRuleExpiry(item) - now) / 86_400_000)),
                  })),
                ),
                createElement('button', {
                  type: 'button', class: 'btn', 'data-action': 'restore-trashed-rule',
                  onclick: async () => {
                    if (await restoreRuleFromTrash(item.rule.id)) {
                      showToast(t('trash.restored', { name: item.rule.name }));
                      onRestored(item.rule);
                    }
                    await draw();
                  },
                }, createIcon('undo'), ` ${t('trash.restore')}`),
                createElement('button', {
                  type: 'button', class: 'icon-button', title: t('trash.deleteForever'), 'aria-label': t('trash.deleteForever'),
                  onclick: async () => {
                    const isConfirmed = await showConfirmDialog({
                      title: t('dialog.deleteForeverTitle'), message: t('trash.confirmDeleteForever', { name: item.rule.name }),
                      confirmLabel: t('trash.deleteForever'), tone: 'danger',
                    });
                    if (!isConfirmed) return;
                    await removeRulesFromTrash([item.rule.id]);
                    await draw();
                  },
                }, createIcon('trash')),
              )),
            ),
        createElement('div', { class: 'row' },
          createElement('div', { class: 'grow' }),
          trash.length > 0 && createElement('button', {
            type: 'button', class: 'btn btn-danger',
            onclick: async () => {
              const isConfirmed = await showConfirmDialog({
                title: t('dialog.emptyTrashTitle'), message: t('trash.confirmEmpty', { count: trash.length }), confirmLabel: t('trash.emptyTrash'), tone: 'danger',
              });
              if (!isConfirmed) return;
              await removeRulesFromTrash();
              await draw();
            },
          }, createIcon('trash'), ` ${t('trash.emptyTrash')}`),
          createElement('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, t('history.close')),
        ),
      ),
    );
  };
  await draw();
  dialog.showModal();
}
