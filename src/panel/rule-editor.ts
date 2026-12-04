import { createElement } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t, type TranslationKey } from '../shared/i18n';
import { NETWORK_FAILURE_REASONS } from '../shared/rule-validation';
import { TEMPLATE_VARIABLES } from '../shared/template';
import type { NetworkFailureReason, Rule, RuleEngine, RuleGroup, RuleMode } from '../shared/types';
import { renderBodyActionEditor } from './body-action-editor';
import { limitKvScrollAreas, restoreKvScrollPositions, saveKvScrollPositions } from './kv-scroll';
import { renderHeadersEditor } from './list-editors';
import { getTestResponseBody, renderRequestCard } from './request-card';
import { renderRequestChangesCard } from './request-changes-editor';
import { renderSequenceCard } from './sequence-editor';

export interface OpenTabOption {
  id: number;
  title: string;
  url: string;
}

export interface RuleEditorOptions {
  draft: Rule;
  isNew: boolean;
  openTabs: OpenTabOption[];
  groups: RuleGroup[];
  /** Cria um grupo novo (pelo seletor) e devolve, para já vincular a regra. */
  onCreateGroup: (name: string) => Promise<RuleGroup>;
  onDraftChanged: () => void;
  onSave: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  /** Cópia da regra com as variáveis do grupo e do ambiente ativo (prévia da resposta). */
  attachRuntimeVariables: (rule: Rule) => Rule;
}

function renderSegmented<T extends string>(
  options: Array<{ value: T; label: string; title?: string }>,
  current: T,
  onSelect: (value: T) => void,
): HTMLElement {
  return createElement('div', { class: 'segmented' },
    ...options.map((option) =>
      createElement('button', {
        type: 'button',
        class: option.value === current ? 'active' : '',
        title: option.title,
        onclick: () => onSelect(option.value),
      }, option.label),
    ),
  );
}

function renderField(label: string, input: HTMLElement, help?: string): HTMLElement {
  return createElement('label', { class: 'field' }, label, input, help && createElement('span', { class: 'help' }, help));
}

const FAILURE_REASON_LABEL_KEYS: Record<NetworkFailureReason, TranslationKey> = {
  failed: 'editor.failureFailed',
  offline: 'editor.failureOffline',
  timeout: 'editor.failureTimeout',
  refused: 'editor.failureRefused',
  blocked: 'editor.failureBlocked',
  hang: 'editor.failureHang',
};

function renderDelayField(draft: Rule, onValueChanged: () => void): HTMLElement {
  return createElement('div', { style: 'width: 130px' },
    renderField(t('editor.delay'), createElement('input', {
      type: 'number', min: 0, max: 120000, value: draft.delayMs,
      oninput: (e: Event) => { draft.delayMs = Number((e.target as HTMLInputElement).value) || 0; onValueChanged(); },
    })),
  );
}

/** Modo falha: como a requisição falha e quanto demora para falhar. */
function renderFailureEditor(draft: Rule, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const reason = draft.failureReason ?? 'failed';
  const select = createElement('select', {
    onchange: (e: Event) => { draft.failureReason = (e.target as HTMLSelectElement).value as NetworkFailureReason; commitDraftChange(); },
  }, ...NETWORK_FAILURE_REASONS.map((value) =>
    createElement('option', { value, selected: value === reason }, t(FAILURE_REASON_LABEL_KEYS[value]))));
  return createElement('div', { class: 'stack' },
    createElement('div', { class: 'row', style: 'align-items: start; gap: 16px' },
      createElement('div', { class: 'grow' }, renderField(t('editor.failureReason'), select,
        draft.engine === 'page' ? t('editor.failurePageEngineHelp') : t('editor.failureCdpHelp'))),
      renderDelayField(draft, onValueChanged),
    ),
  );
}

/** Variáveis {{…}}: liga/desliga e mostra as disponíveis. */
function renderTemplatesToggle(draft: Rule, commitDraftChange: () => void): HTMLElement {
  return createElement('div', { class: 'stack' },
    createElement('label', { class: 'check' },
      createElement('input', {
        type: 'checkbox', checked: !!draft.templatesEnabled,
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) draft.templatesEnabled = true;
          else delete draft.templatesEnabled;
          commitDraftChange();
        },
      }),
      t('editor.templatesEnabled'),
    ),
    draft.templatesEnabled
      ? createElement('div', { class: 'help' },
          t('editor.templatesHelp'), ' ',
          ...TEMPLATE_VARIABLES.flatMap((variable, index) => [index > 0 ? ' · ' : '', createElement('code', {}, variable)]))
      : null,
  );
}

/** Modify e mock: status, atraso, headers e body da resposta. */
function renderResponseEditor(draft: Rule, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  return createElement('div', { class: 'stack' },
    createElement('div', { class: 'row', style: 'align-items: start; gap: 16px' },
      createElement('div', { style: 'width: 130px' },
        renderField('Status', createElement('input', {
          type: 'number', min: 100, max: 599, value: draft.response.status ?? '',
          placeholder: draft.mode === 'mock' ? '200' : t('editor.statusOriginal'),
          oninput: (e: Event) => {
            const value = (e.target as HTMLInputElement).value;
            draft.response.status = value === '' ? undefined : Number(value);
            onValueChanged();
          },
        })),
      ),
      renderDelayField(draft, onValueChanged),
      draft.mode === 'modify'
        ? createElement('div', { class: 'grow' },
            renderField(t('editor.whenStatus'), createElement('input', {
              type: 'text', class: 'mono', value: draft.response.whenStatus ?? '', placeholder: t('editor.whenStatusPlaceholder'),
              oninput: (e: Event) => {
                const value = (e.target as HTMLInputElement).value;
                if (value.trim() === '') delete draft.response.whenStatus;
                else draft.response.whenStatus = value;
                onValueChanged();
              },
            }), t('editor.whenStatusHelp')))
        : null,
    ),
    createElement('div', { class: 'stack' },
      createElement('span', { class: 'muted small' }, t('editor.headersTitle')),
      renderHeadersEditor(draft.response.headers, 'response-headers', { onStructureChanged: commitDraftChange, onValueChanged }),
    ),
    createElement('div', { class: 'stack' },
      createElement('span', { class: 'muted small' }, 'Body'),
      renderBodyActionEditor({
        action: draft.response.body,
        noneLabel: draft.mode === 'mock' ? t('editor.bodyEmpty') : t('editor.bodyKeep'),
        setAction: (action) => { draft.response.body = action; },
        scrollKey: 'response-json-patch',
        onStructureChanged: commitDraftChange,
        onValueChanged,
        getSampleText: () => getTestResponseBody(draft.id),
        sampleLabel: t('editor.sampleResponse'),
        areTemplatesEnabled: !!draft.templatesEnabled,
      }),
    ),
    renderTemplatesToggle(draft, commitDraftChange),
  );
}

function renderScopeEditor(draft: Rule, openTabs: OpenTabOption[], commitDraftChange: () => void): HTMLElement {
  const scope = draft.scope;
  const select = createElement('select', {
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === 'global') {
        draft.scope = { type: 'global' };
      } else {
        const tab = openTabs.find((openTab) => String(openTab.id) === value);
        if (tab) draft.scope = { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url };
      }
      commitDraftChange();
    },
  },
    createElement('option', { value: 'global', selected: scope.type === 'global' }, t('editor.scopeGlobal')),
  );

  if (scope.type === 'tab' && !openTabs.some((tab) => tab.id === scope.tabId)) {
    select.append(createElement('option', { value: 'orphan', selected: true, disabled: true },
      t('editor.scopeClosedTab', { tab: scope.tabTitle ?? scope.tabUrl ?? t('editor.unknownTab') })));
  }
  const group = createElement('optgroup', { label: t('editor.scopeTabGroup') });
  for (const tab of openTabs) {
    group.append(createElement('option', {
      value: String(tab.id), selected: scope.type === 'tab' && scope.tabId === tab.id,
    }, `${tab.title || tab.url} (#${tab.id})`));
  }
  select.append(group);

  const help = scope.type === 'tab'
    ? t('editor.scopeTabHelp')
    : t('editor.scopeGlobalHelp');
  return renderField(t('editor.scope'), select, help);
}

function renderGroupEditor(draft: Rule, options: RuleEditorOptions, commitDraftChange: () => void): HTMLElement {
  const NEW_GROUP_VALUE = '__new__';
  const currentGroup = options.groups.find((g) => g.id === draft.groupId);
  const select = createElement('select', {
    onchange: async (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === NEW_GROUP_VALUE) {
        const name = prompt(t('editor.promptNewGroup'))?.trim();
        if (name) draft.groupId = (await options.onCreateGroup(name)).id;
      } else {
        draft.groupId = value || undefined;
      }
      commitDraftChange();
    },
  },
    createElement('option', { value: '', selected: !currentGroup }, t('panel.noGroup')),
    ...options.groups.map((group) =>
      createElement('option', { value: group.id, selected: group.id === draft.groupId },
        group.enabled ? group.name : t('editor.groupOffOption', { name: group.name })),
    ),
    createElement('option', { value: NEW_GROUP_VALUE }, t('editor.newGroupOption')),
  );
  const help = currentGroup && !currentGroup.enabled
    ? t('editor.groupOffHelp')
    : t('editor.groupHelp');
  return renderField(t('editor.group'), select, help);
}

/** Desenha o editor completo da regra em `container`. Mudanças vão direto para `draft`. */
export function renderRuleEditor(container: HTMLElement, options: RuleEditorOptions): void {
  const { draft, openTabs, onDraftChanged } = options;
  /** Só redesenha (troca de aba, resultado do envio): não marca a regra como alterada. */
  const redrawEditor = () => {
    const scrollTop = container.scrollTop;
    const listScrollPositions = saveKvScrollPositions(container);
    renderRuleEditor(container, options);
    restoreKvScrollPositions(container, listScrollPositions);
    container.scrollTop = scrollTop;
  };
  const commitDraftChange = () => {
    onDraftChanged();
    redrawEditor();
  };

  const engineHelp: Record<RuleEngine, string> = {
    page: t('editor.enginePageHelp'),
    cdp: t('editor.engineCdpHelp'),
  };
  const modeHelp: Record<RuleMode, string> = {
    modify: t('editor.modeModifyHelp'),
    mock: t('editor.modeMockHelp'),
    fail: t('editor.modeFailHelp'),
  };

  // Regra ligada num grupo desligado não vale: o cabeçalho avisa, como a lista.
  const pausingGroup = options.groups.find((g) => g.id === draft.groupId && !g.enabled);
  const header = createElement('div', { class: 'row' },
    createElement('input', {
      type: 'text', value: draft.name, placeholder: t('editor.ruleNamePlaceholder'), style: 'font-size: 16px; font-weight: 600',
      oninput: (e: Event) => { draft.name = (e.target as HTMLInputElement).value; onDraftChanged(); },
    }),
    createElement('label', { class: 'check' },
      createElement('label', { class: 'switch' },
        createElement('input', {
          type: 'checkbox', checked: draft.enabled,
          onchange: (e: Event) => { draft.enabled = (e.target as HTMLInputElement).checked; onDraftChanged(); },
        }),
        createElement('span'),
      ),
      t('editor.ruleEnabled'),
    ),
    pausingGroup && draft.enabled
      ? createElement('span', { class: 'badge badge-paused', title: t('panel.rulePausedByGroupTitle', { group: pausingGroup.name }) }, t('panel.rulePausedByGroup'))
      : null,
  );

  const general = createElement('div', { class: 'card stack' },
    createElement('h3', {}, t('editor.whereAndHow')),
    createElement('div', { class: 'grid-3' },
      renderGroupEditor(draft, options, commitDraftChange),
      renderScopeEditor(draft, openTabs, commitDraftChange),
      renderField(t('editor.engine'),
        renderSegmented<RuleEngine>(
          [{ value: 'page', label: t('editor.enginePage') }, { value: 'cdp', label: t('editor.engineCdp') }],
          draft.engine,
          (engine) => { draft.engine = engine; commitDraftChange(); },
        ),
        engineHelp[draft.engine],
      ),
    ),
  );

  const response = createElement('div', { class: 'card stack' },
    createElement('h3', {}, t('editor.responseTitle')),
    renderField(t('editor.mode'),
      renderSegmented<RuleMode>(
        [
          { value: 'modify', label: t('editor.modeModify') },
          { value: 'mock', label: t('editor.modeMock') },
          { value: 'fail', label: t('editor.modeFail') },
        ],
        draft.mode,
        (mode) => {
          draft.mode = mode;
          if (mode === 'fail') draft.failureReason ??= 'failed';
          commitDraftChange();
        },
      ),
      modeHelp[draft.mode],
    ),
    draft.mode === 'fail'
      ? renderFailureEditor(draft, commitDraftChange, onDraftChanged)
      : renderResponseEditor(draft, commitDraftChange, onDraftChanged),
  );

  const actions = createElement('div', { class: 'sticky-actions' },
    createElement('button', { class: 'btn btn-primary', title: t('editor.saveTitle'), onclick: options.onSave }, createIcon(options.isNew ? 'plus' : 'circle-check'), ` ${options.isNew ? t('editor.createRule') : t('editor.save')}`),
    !options.isNew && createElement('button', { class: 'btn', onclick: options.onDuplicate }, createIcon('copy'), ` ${t('editor.duplicate')}`),
    // Preenchido pelo salvamento automático do painel (salvo às…, falta algo…).
    createElement('span', { id: 'autosave-status', class: 'small muted autosave-status' }, options.isNew ? t('editor.autoSaveNewHint') : t('editor.autoSaveHint')),
    createElement('div', { class: 'grow' }),
    !options.isNew && createElement('button', { class: 'btn btn-danger', onclick: options.onDelete }, createIcon('trash', { tone: 'guard' }), ` ${t('editor.delete')}`),
  );

  container.replaceChildren(
    createElement('div', { class: 'editor' },
      header,
      // Em área larga vira duas colunas: a resposta real (Enviar) fica ao lado do mock/patch.
      createElement('div', { class: 'editor-split' },
        createElement('div', { class: 'editor-column' },
          renderRequestCard(draft, { redrawEditor, commitDraftChange, onValueChanged: onDraftChanged, attachRuntimeVariables: options.attachRuntimeVariables }),
        ),
        createElement('div', { class: 'editor-column' },
          draft.mode === 'modify' ? renderRequestChangesCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }) : null,
          response,
          renderSequenceCard(draft, {
            commitDraftChange, onValueChanged: onDraftChanged,
            getSampleText: () => getTestResponseBody(draft.id), sampleLabel: t('editor.sampleResponse'),
          }),
        ),
      ),
      general,
      actions,
    ),
  );
  // Listas longas (headers, operações) mostram 6 linhas e rolam o resto: mede antes da pintura.
  limitKvScrollAreas(container);
}
