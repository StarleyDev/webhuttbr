import { createElement } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t } from '../shared/i18n';
import type { BodyAction, HeaderEntry, JsonPatchOperation, Rule, RuleEngine, RuleGroup, RuleMode } from '../shared/types';
import { renderRequestCard } from './request-card';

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

/** Editor da lista de headers (nome/valor) — muda a lista no lugar. */
function renderHeadersEditor(headers: HeaderEntry[], onStructureChanged: () => void, onValueChanged: () => void): HTMLElement {
  const rows = headers.map((header, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 1fr 2fr auto' },
      createElement('input', {
        type: 'text', value: header.name, placeholder: t('editor.headerNamePlaceholder'),
        oninput: (e: Event) => { header.name = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      createElement('input', {
        type: 'text', value: header.value, placeholder: t('editor.headerValuePlaceholder'),
        oninput: (e: Event) => { header.value = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      createElement('button', {
        class: 'btn btn-icon btn-danger', title: t('editor.removeHeader'),
        onclick: () => { headers.splice(index, 1); onStructureChanged(); },
      }, createIcon('x')),
    ),
  );
  return createElement('div', {},
    ...rows,
    createElement('button', {
      class: 'btn', onclick: () => { headers.push({ name: '', value: '' }); onStructureChanged(); },
    }, createIcon('plus', { tone: 'outgoing' }), ` ${t('editor.addHeader')}`),
  );
}

function renderJsonPatchEditor(
  operations: JsonPatchOperation[],
  onStructureChanged: () => void,
  onValueChanged: () => void,
): HTMLElement {
  const rows = operations.map((operation, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 120px 1fr 1.4fr auto' },
      createElement('select', {
        onchange: (e: Event) => {
          operation.op = (e.target as HTMLSelectElement).value as JsonPatchOperation['op'];
          onStructureChanged();
        },
      },
        createElement('option', { value: 'set', selected: operation.op === 'set' }, t('editor.opSet')),
        createElement('option', { value: 'remove', selected: operation.op === 'remove' }, t('editor.opRemove')),
      ),
      createElement('input', {
        type: 'text', class: 'mono', value: operation.path, placeholder: t('editor.jsonPathPlaceholder'),
        oninput: (e: Event) => { operation.path = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      operation.op === 'set'
        ? createElement('input', {
            type: 'text', class: 'mono', value: operation.value ?? '', placeholder: t('editor.jsonValuePlaceholder'),
            oninput: (e: Event) => { operation.value = (e.target as HTMLInputElement).value; onValueChanged(); },
          })
        : createElement('span'),
      createElement('button', {
        class: 'btn btn-icon btn-danger', title: t('editor.removeOperation'),
        onclick: () => { operations.splice(index, 1); onStructureChanged(); },
      }, createIcon('x')),
    ),
  );
  return createElement('div', {},
    ...rows,
    createElement('button', {
      class: 'btn', onclick: () => { operations.push({ op: 'set', path: '', value: '' }); onStructureChanged(); },
    }, createIcon('plus', { tone: 'outgoing' }), ` ${t('editor.addOperation')}`),
    createElement('div', { class: 'help', style: 'margin-top: 6px' },
      t('editor.jsonPatchHelp')),
  );
}

function createDefaultBodyAction(type: BodyAction['type'], previous: BodyAction): BodyAction {
  switch (type) {
    case 'none':
      return { type: 'none' };
    case 'replace':
      return { type: 'replace', content: previous.type === 'replace' ? previous.content : '' };
    case 'jsonPatch':
      return { type: 'jsonPatch', operations: [{ op: 'set', path: '', value: '' }] };
    case 'regex':
      return { type: 'regex', pattern: '', flags: 'g', replacement: '' };
  }
}

function renderBodyEditor(draft: Rule, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const body = draft.response.body;
  const typeOptions: Array<{ value: BodyAction['type']; label: string }> = [
    { value: 'none', label: draft.mode === 'mock' ? t('editor.bodyEmpty') : t('editor.bodyKeep') },
    { value: 'replace', label: t('editor.bodyReplace') },
    { value: 'jsonPatch', label: t('editor.bodyJsonPatch') },
    { value: 'regex', label: 'Regex' },
  ];
  const selector = renderSegmented(typeOptions, body.type, (type) => {
    draft.response.body = createDefaultBodyAction(type, body);
    commitDraftChange();
  });

  let content: HTMLElement | null = null;
  if (body.type === 'replace') {
    const textarea = createElement('textarea', {
      rows: 14, spellcheck: 'false',
      placeholder: t('editor.bodyReplacePlaceholder'),
      oninput: (e: Event) => { body.content = (e.target as HTMLTextAreaElement).value; onValueChanged(); },
    });
    textarea.value = body.content;
    const jsonStatus = createElement('span', { class: 'small' });
    const formatJson = () => {
      try {
        body.content = JSON.stringify(JSON.parse(body.content), null, 2);
        textarea.value = body.content;
        jsonStatus.textContent = t('editor.jsonValid');
        jsonStatus.className = 'small status-ok';
        onValueChanged();
      } catch (error) {
        jsonStatus.textContent = t('editor.jsonInvalid', { error: (error as Error).message });
        jsonStatus.className = 'small status-error';
      }
    };
    content = createElement('div', { class: 'stack' },
      textarea,
      createElement('div', { class: 'row' },
        createElement('button', { class: 'btn', onclick: formatJson }, 'Formatar / validar JSON'),
        jsonStatus,
      ),
    );
  } else if (body.type === 'jsonPatch') {
    content = renderJsonPatchEditor(body.operations, commitDraftChange, onValueChanged);
  } else if (body.type === 'regex') {
    content = createElement('div', { class: 'grid-3' },
      renderField(t('editor.regexPattern'), createElement('input', {
        type: 'text', class: 'mono', value: body.pattern, placeholder: '"status":\\s*"\\w+"',
        oninput: (e: Event) => { body.pattern = (e.target as HTMLInputElement).value; onValueChanged(); },
      })),
      renderField('Flags', createElement('input', {
        type: 'text', class: 'mono', value: body.flags, placeholder: 'g, gi, gm…',
        oninput: (e: Event) => { body.flags = (e.target as HTMLInputElement).value; onValueChanged(); },
      })),
      renderField(t('editor.regexReplacement'), createElement('input', {
        type: 'text', class: 'mono', value: body.replacement, placeholder: t('editor.regexReplacementPlaceholder'),
        oninput: (e: Event) => { body.replacement = (e.target as HTMLInputElement).value; onValueChanged(); },
      })),
    );
  }

  return createElement('div', { class: 'stack' }, createElement('div', {}, selector), content);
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
    renderRuleEditor(container, options);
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
  };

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
    createElement('div', { class: 'row', style: 'align-items: start; gap: 16px' },
      renderField(t('editor.mode'),
        renderSegmented<RuleMode>(
          [{ value: 'modify', label: t('editor.modeModify') }, { value: 'mock', label: t('editor.modeMock') }],
          draft.mode,
          (mode) => { draft.mode = mode; commitDraftChange(); },
        ),
        modeHelp[draft.mode],
      ),
      createElement('div', { style: 'width: 130px' },
        renderField('Status', createElement('input', {
          type: 'number', min: 100, max: 599, value: draft.response.status ?? '',
          placeholder: draft.mode === 'mock' ? '200' : t('editor.statusOriginal'),
          oninput: (e: Event) => {
            const value = (e.target as HTMLInputElement).value;
            draft.response.status = value === '' ? undefined : Number(value);
            onDraftChanged();
          },
        })),
      ),
      createElement('div', { style: 'width: 130px' },
        renderField(t('editor.delay'), createElement('input', {
          type: 'number', min: 0, max: 120000, value: draft.delayMs,
          oninput: (e: Event) => { draft.delayMs = Number((e.target as HTMLInputElement).value) || 0; onDraftChanged(); },
        })),
      ),
    ),
    createElement('div', { class: 'stack' },
      createElement('span', { class: 'muted small' }, t('editor.headersTitle')),
      renderHeadersEditor(draft.response.headers, commitDraftChange, onDraftChanged),
    ),
    createElement('div', { class: 'stack' },
      createElement('span', { class: 'muted small' }, 'Body'),
      renderBodyEditor(draft, commitDraftChange, onDraftChanged),
    ),
  );

  const actions = createElement('div', { class: 'sticky-actions' },
    createElement('button', { class: 'btn btn-primary', onclick: options.onSave }, createIcon(options.isNew ? 'plus' : 'circle-check'), ` ${options.isNew ? t('editor.createRule') : t('editor.save')}`),
    !options.isNew && createElement('button', { class: 'btn', onclick: options.onDuplicate }, createIcon('copy'), ` ${t('editor.duplicate')}`),
    createElement('div', { class: 'grow' }),
    !options.isNew && createElement('button', { class: 'btn btn-danger', onclick: options.onDelete }, createIcon('trash', { tone: 'guard' }), ` ${t('editor.delete')}`),
  );

  container.replaceChildren(
    createElement('div', { class: 'editor' },
      header,
      renderRequestCard(draft, { redrawEditor, commitDraftChange, onValueChanged: onDraftChanged }),
      general,
      response,
      actions,
    ),
  );
}
