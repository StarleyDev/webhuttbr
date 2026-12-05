/**
 * Janela das variáveis de um grupo (ambiente): `{{vars.baseUrl}}` nas regras do grupo que usam
 * variáveis. Trocar o valor aqui muda todas as regras do grupo de uma vez (dev → homologação).
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import type { HeaderEntry, RuleGroup } from '../shared/types';
import { limitKvScrollAreas } from './kv-scroll';
import { renderNameValueListEditor } from './list-editors';

const VARIABLE_NAME_PATTERN = /^[A-Za-z_][\w-]*$/;

/**
 * Abre a janela; `onSave` recebe a lista limpa (sem linhas em branco). `helpText` troca a
 * explicação (a aba Coleções usa a mesma janela para as variáveis da coleção).
 */
export function openGroupVariablesDialog(
  group: Pick<RuleGroup, 'name' | 'variables'>, onSave: (variables: HeaderEntry[]) => void, helpText?: string,
): void {
  const variables: HeaderEntry[] = structuredClone(group.variables ?? []);
  if (variables.length === 0) variables.push({ name: '', value: '' });

  const dialog = createElement('dialog', { class: 'group-variables-dialog' });
  const error = createElement('div', { class: 'small status-error' });
  const listContainer = createElement('div');
  const renderList = () => {
    listContainer.replaceChildren(renderNameValueListEditor(variables, 'group-variables', {
      add: t('groupVars.add'), namePlaceholder: 'baseUrl', valuePlaceholder: 'http://localhost:3000', remove: t('groupVars.remove'),
    }, { onStructureChanged: renderList, onValueChanged: () => { error.textContent = ''; } }));
    limitKvScrollAreas(listContainer);
  };

  const save = () => {
    const cleaned = variables.map((v) => ({ name: v.name.trim(), value: v.value })).filter((v) => v.name);
    const invalid = cleaned.find((v) => !VARIABLE_NAME_PATTERN.test(v.name));
    if (invalid) {
      error.textContent = t('groupVars.invalidName', { name: invalid.name });
      return;
    }
    onSave(cleaned);
    dialog.close();
  };

  dialog.append(
    createElement('div', { class: 'stack' },
      createElement('h3', {}, t('groupVars.title', { group: group.name })),
      createElement('div', { class: 'help' }, helpText ?? t('groupVars.help')),
      listContainer,
      error,
      createElement('div', { class: 'row' },
        createElement('button', { class: 'btn btn-primary', onclick: save }, t('editor.save')),
        createElement('button', { class: 'btn', onclick: () => dialog.close() }, t('common.cancel')),
      ),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  renderList();
  dialog.showModal();
}
