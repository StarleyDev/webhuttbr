import { getDomainPatternFromUrl, getWildcardDomainPattern } from '../shared/domain-scope';
import { createElement } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { showPromptDialog } from '../shared/app-dialog';
import { t, type TranslationKey } from '../shared/i18n';
import { NETWORK_FAILURE_REASONS } from '../shared/rule-validation';
import { createEmptyStreamMock } from '../shared/stream-mock';
import { TEMPLATE_VARIABLES } from '../shared/template';
import type { NetworkFailureReason, Rule, RuleEngine, RuleGroup, RuleMode } from '../shared/types';
import { renderBodyActionEditor } from './body-action-editor';
import { renderBreakpointCard, renderThrottleField } from './breakpoint-editor';
import { renderResponseCookiesEditor } from './cookie-ua-editors';
import { limitKvScrollAreas, restoreKvScrollPositions, saveKvScrollPositions } from './kv-scroll';
import { renderHeadersEditor } from './list-editors';
import { getScriptTestInput, getTestResponseBody, openRulePreview, renderRequestCard } from './request-card';
import { renderRequestChangesCard } from './request-changes-editor';
import { renderSequenceCard } from './sequence-editor';
import { renderStreamEditor } from './stream-editor';
import { renderCrudCard } from './crud-editor';
import { renderRateLimitCard } from './rate-limit-editor';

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
  /** Abre o histórico de versões da regra (só regra já salva). */
  onShowHistory?: () => void;
  /** Cópia da regra com as variáveis do grupo e do ambiente ativo (prévia da resposta). */
  attachRuntimeVariables: (rule: Rule) => Rule;
  /** Posição da regra na lista (1 = a primeira a ser testada). Sem valor: regra nova, sem posição. */
  priority?: number;
}

/** Botões de escolha única. `isFullWidth`: botões de largura igual ocupando a linha toda. */
function renderSegmented<T extends string>(
  options: Array<{ value: T; label: string; title?: string }>,
  current: T,
  onSelect: (value: T) => void,
  isFullWidth = false,
): HTMLElement {
  return createElement('div', {
    class: isFullWidth ? 'segmented segmented-fill' : 'segmented',
    style: isFullWidth ? `grid-template-columns: repeat(${options.length}, minmax(0, 1fr))` : undefined,
  },
    ...options.map((option) =>
      createElement('button', {
        type: 'button',
        class: option.value === current ? 'active' : '',
        'aria-pressed': String(option.value === current),
        title: option.title,
        onclick: () => onSelect(option.value),
      }, option.label),
    ),
  );
}

/**
 * Modo da regra: grade 2×2 de cartões (título + 1 linha de descrição), que cabe na coluna estreita
 * do editor sem quebrar os rótulos. A descrição vai em `data-description` (desenhada pelo CSS): o
 * texto do botão continua só o título. Mantém `.segmented` e `button.active`.
 */
function renderModeCards(
  options: Array<{ value: RuleMode; label: string; description: string; title: string }>,
  current: RuleMode,
  onSelect: (value: RuleMode) => void,
): HTMLElement {
  return createElement('div', { class: 'segmented mode-cards', role: 'group', 'aria-label': t('editor.mode') },
    ...options.map((option) => createElement('button', {
      type: 'button',
      class: `mode-card ${option.value === current ? 'active' : ''}`,
      'aria-pressed': String(option.value === current),
      'data-mode': option.value,
      'data-description': option.description,
      title: option.title,
      onclick: () => onSelect(option.value),
    }, option.label)),
  );
}

function renderField(label: string, input: HTMLElement, help?: string): HTMLElement {
  return createElement('label', { class: 'field' }, label, input, help && createElement('span', { class: 'help' }, help));
}

/** Texto com os trechos `{{…}}` destacados em código (como no rótulo das variáveis). */
function renderTextWithTemplateCode(text: string): Node[] {
  return text.split(/(\{\{…\}\})/).filter(Boolean).map((part) =>
    part === '{{…}}' ? createElement('code', { class: 'template-code' }, part) : document.createTextNode(part));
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
  return renderField(t('editor.delay'), createElement('input', {
    type: 'number', class: 'mono', min: 0, max: 120000, value: draft.delayMs,
    oninput: (e: Event) => { draft.delayMs = Number((e.target as HTMLInputElement).value) || 0; onValueChanged(); },
  }));
}

/** Modo falha: como a requisição falha e quanto demora para falhar. */
function renderFailureEditor(draft: Rule, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const reason = draft.failureReason ?? 'failed';
  const select = createElement('select', {
    onchange: (e: Event) => { draft.failureReason = (e.target as HTMLSelectElement).value as NetworkFailureReason; commitDraftChange(); },
  }, ...NETWORK_FAILURE_REASONS.map((value) =>
    createElement('option', { value, selected: value === reason }, t(FAILURE_REASON_LABEL_KEYS[value]))));
  return createElement('div', { class: 'grid-2 editor-field-grid' },
    renderField(t('editor.failureReason'), select,
      draft.engine === 'page' ? t('editor.failurePageEngineHelp') : t('editor.failureCdpHelp')),
    renderDelayField(draft, onValueChanged),
  );
}

/** Variáveis {{…}}: liga/desliga e mostra as disponíveis. */
function renderTemplatesToggle(draft: Rule, commitDraftChange: () => void): HTMLElement {
  return createElement('div', { class: 'stack' },
    createElement('label', { class: 'check templates-toggle' },
      createElement('input', {
        type: 'checkbox', checked: !!draft.templatesEnabled,
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) draft.templatesEnabled = true;
          else delete draft.templatesEnabled;
          commitDraftChange();
        },
      }),
      createElement('span', {}, ...renderTextWithTemplateCode(t('editor.templatesEnabled'))),
    ),
    draft.templatesEnabled
      ? createElement('div', { class: 'help' },
          t('editor.templatesHelp'), ' ',
          ...TEMPLATE_VARIABLES.flatMap((variable, index) => [index > 0 ? ' · ' : '', createElement('code', {}, variable)]))
      : null,
  );
}

/** Modify e mock: status, atraso, headers e body da resposta. */
function renderResponseEditor(
  draft: Rule,
  commitDraftChange: () => void,
  onValueChanged: () => void,
  attachRuntimeVariables: (rule: Rule) => Rule,
): HTMLElement {
  return createElement('div', { class: 'stack editor-card-body' },
    createElement('div', { class: 'grid-2 editor-field-grid' },
      renderField('Status', createElement('input', {
        type: 'number', class: 'mono', min: 100, max: 599, value: draft.response.status ?? '',
        placeholder: draft.mode === 'mock' ? '200' : t('editor.statusOriginal'),
        oninput: (e: Event) => {
          const value = (e.target as HTMLInputElement).value;
          draft.response.status = value === '' ? undefined : Number(value);
          onValueChanged();
        },
      })),
      renderDelayField(draft, onValueChanged),
    ),
    renderThrottleField(draft, { commitDraftChange, onValueChanged }),
    draft.mode === 'modify'
      ? renderField(t('editor.whenStatus'), createElement('input', {
          type: 'text', class: 'mono', value: draft.response.whenStatus ?? '', placeholder: t('editor.whenStatusPlaceholder'),
          oninput: (e: Event) => {
            const value = (e.target as HTMLInputElement).value;
            if (value.trim() === '') delete draft.response.whenStatus;
            else draft.response.whenStatus = value;
            onValueChanged();
          },
        }), t('editor.whenStatusHelp'))
      : null,
    createElement('div', { class: 'stack editor-subsection' },
      createElement('span', { class: 'editor-label' }, t('editor.headersTitle')),
      renderHeadersEditor(draft.response.headers, 'response-headers', { onStructureChanged: commitDraftChange, onValueChanged }),
    ),
    createElement('div', { class: 'stack editor-subsection' },
      createElement('span', { class: 'editor-label' }, 'Body'),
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
        isScriptAllowed: true,
        isGraphqlSchemaAllowed: draft.mode === 'mock',
        getScriptTestInput: () => getScriptTestInput(draft, 1, attachRuntimeVariables),
      }),
    ),
    renderResponseCookiesEditor(draft, { onStructureChanged: commitDraftChange, onValueChanged }),
    renderTemplatesToggle(draft, commitDraftChange),
  );
}

/** Valor da opção "Domínio…" no select de escopo (não colide com ids de aba, que são números). */
const DOMAIN_SCOPE_VALUE = 'domain';

/**
 * Hosts sugeridos para o escopo por domínio, sem repetir: a aba da regra (quando era de aba), a
 * URL do cURL e a URL da regra, quando completa.
 */
function getDomainPatternSuggestions(draft: Rule, previousTabUrl?: string): string[] {
  const urls = [previousTabUrl, draft.curl?.url, draft.match.matchType === 'regex' ? undefined : draft.match.url];
  return [...new Set(urls.map(getDomainPatternFromUrl).filter(Boolean))];
}

/** Campo do padrão de domínio, com botões que preenchem a partir das sugestões. */
function renderDomainPatternInput(
  draft: Rule & { scope: { type: 'domain' } },
  onDraftChanged: () => void,
  commitDraftChange: () => void,
): HTMLElement {
  const suggestions = getDomainPatternSuggestions(draft)
    .flatMap((host) => [host, getWildcardDomainPattern(host) ?? ''])
    .filter((pattern, index, all) => pattern && pattern !== draft.scope.pattern.trim() && all.indexOf(pattern) === index);
  return createElement('div', { class: 'stack domain-scope-editor' },
    createElement('input', {
      type: 'text', class: 'mono domain-scope-input', value: draft.scope.pattern,
      placeholder: t('editor.scopeDomainPlaceholder'), 'aria-label': t('editor.scopeDomainPattern'),
      spellcheck: 'false', autocomplete: 'off',
      oninput: (e: Event) => { draft.scope.pattern = (e.target as HTMLInputElement).value; onDraftChanged(); },
    }),
    suggestions.length > 0 && createElement('div', { class: 'domain-scope-suggestions' },
      createElement('span', { class: 'help' }, t('editor.scopeDomainSuggestions')),
      ...suggestions.map((pattern) => createElement('button', {
        type: 'button', class: 'domain-scope-suggestion mono', title: t('editor.scopeDomainUseTitle', { pattern }),
        onclick: () => { draft.scope.pattern = pattern; commitDraftChange(); },
      }, pattern)),
    ),
  );
}

function renderScopeEditor(
  draft: Rule,
  openTabs: OpenTabOption[],
  commitDraftChange: () => void,
  onDraftChanged: () => void,
): HTMLElement {
  const scope = draft.scope;
  const select = createElement('select', {
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === 'global') {
        draft.scope = { type: 'global' };
      } else if (value === DOMAIN_SCOPE_VALUE) {
        const previousTabUrl = draft.scope.type === 'tab' ? draft.scope.tabUrl : undefined;
        draft.scope = { type: 'domain', pattern: getDomainPatternSuggestions(draft, previousTabUrl)[0] ?? '' };
      } else {
        const tab = openTabs.find((openTab) => String(openTab.id) === value);
        if (tab) draft.scope = { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url };
      }
      commitDraftChange();
    },
  },
    createElement('option', { value: 'global', selected: scope.type === 'global' }, t('editor.scopeGlobal')),
    createElement('option', { value: DOMAIN_SCOPE_VALUE, selected: scope.type === 'domain' }, t('editor.scopeDomain')),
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

  if (draft.scope.type === 'domain') {
    const domainDraft = draft as Rule & { scope: { type: 'domain' } };
    return createElement('div', { class: 'field' },
      createElement('label', { class: 'field' }, t('editor.scope'), select),
      renderDomainPatternInput(domainDraft, onDraftChanged, commitDraftChange),
      createElement('span', { class: 'help' }, t('editor.scopeDomainHelp')),
    );
  }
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
        const name = await showPromptDialog({
          title: t('dialog.newGroupTitle'), label: t('editor.promptNewGroup'), confirmLabel: t('dialog.createGroup'),
        });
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
    stream: t('editor.modeStreamHelp'),
  };

  // Regra ligada num grupo desligado não vale: o cabeçalho avisa, como a lista.
  const pausingGroup = options.groups.find((g) => g.id === draft.groupId && !g.enabled);
  const header = createElement('div', { class: 'editor-title-bar' },
    createElement('input', {
      type: 'text', class: 'editor-title-input', value: draft.name, placeholder: t('editor.ruleNamePlaceholder'),
      oninput: (e: Event) => { draft.name = (e.target as HTMLInputElement).value; onDraftChanged(); },
    }),
    pausingGroup && draft.enabled
      ? createElement('span', { class: 'badge badge-paused', title: t('panel.rulePausedByGroupTitle', { group: pausingGroup.name }) }, t('panel.rulePausedByGroup'))
      : null,
    createElement('label', { class: 'check editor-title-switch' },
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
    createElement('div', { class: 'grid-3 editor-where-grid' },
      renderGroupEditor(draft, options, commitDraftChange),
      renderScopeEditor(draft, openTabs, commitDraftChange, onDraftChanged),
      renderField(t('editor.engine'),
        renderSegmented<RuleEngine>(
          [{ value: 'page', label: t('editor.enginePage') }, { value: 'cdp', label: t('editor.engineCdp') }],
          draft.engine,
          (engine) => { draft.engine = engine; commitDraftChange(); },
          true,
        ),
        engineHelp[draft.engine],
      ),
    ),
  );

  // "Comparar": abre a prévia antes × depois do card da requisição (envia antes, se preciso).
  const showRulePreview = () => openRulePreview(draft, redrawEditor);
  const response = createElement('div', { class: 'card stack' },
    createElement('div', { class: 'editor-card-head' },
      createElement('h3', {}, t('editor.responseTitle')),
      createElement('button', { type: 'button', class: 'editor-link-button', title: t('editor.compareTitle'), onclick: showRulePreview },
        createIcon('panel'), ` ${t('editor.compare')}`),
    ),
    createElement('div', { class: 'stack editor-mode' },
      createElement('span', { class: 'editor-label' }, t('editor.mode')),
      renderModeCards(
        [
          { value: 'modify', label: t('editor.modeModify'), description: t('editor.modeModifyShort'), title: modeHelp.modify },
          { value: 'mock', label: t('editor.modeMock'), description: t('editor.modeMockShort'), title: modeHelp.mock },
          { value: 'fail', label: t('editor.modeFail'), description: t('editor.modeFailShort'), title: modeHelp.fail },
          { value: 'stream', label: t('editor.modeStream'), description: t('editor.modeStreamShort'), title: t('editor.modeStreamTitle') },
        ],
        draft.mode,
        (mode) => {
          draft.mode = mode;
          if (mode === 'fail') draft.failureReason ??= 'failed';
          if (mode === 'stream') draft.stream ??= createEmptyStreamMock();
          commitDraftChange();
        },
      ),
      createElement('span', { class: 'help' }, modeHelp[draft.mode]),
    ),
    draft.mode === 'stream'
      ? renderStreamEditor(draft, { commitDraftChange, onValueChanged: onDraftChanged })
      : draft.mode === 'fail'
        ? renderFailureEditor(draft, commitDraftChange, onDraftChanged)
        : renderResponseEditor(draft, commitDraftChange, onDraftChanged, options.attachRuntimeVariables),
  );

  const actions = createElement('div', { class: 'sticky-actions editor-actions' },
    createElement('button', { class: 'btn btn-primary', title: t('editor.saveTitle'), onclick: options.onSave }, createIcon(options.isNew ? 'plus' : 'check'), ` ${options.isNew ? t('editor.createRule') : t('editor.save')}`),
    !options.isNew && createElement('button', { class: 'btn', onclick: options.onDuplicate }, createIcon('copy'), ` ${t('editor.duplicate')}`),
    !options.isNew && options.onShowHistory && createElement('button', {
      class: 'btn', 'data-action': 'rule-history', title: t('history.buttonTitle'), onclick: options.onShowHistory,
    }, createIcon('history'), ` ${t('history.button')}`),
    createElement('button', { class: 'btn editor-compare-button', title: t('editor.compareTitle'), onclick: showRulePreview }, createIcon('panel'), ` ${t('editor.compare')}`),
    // Preenchido pelo salvamento automático do painel (salvo às…, falta algo…).
    createElement('span', { id: 'autosave-status', class: 'small muted autosave-status' }, options.isNew ? t('editor.autoSaveNewHint') : t('editor.autoSaveHint')),
    createElement('div', { class: 'grow' }),
    !options.isNew && createElement('button', { class: 'btn btn-danger', onclick: options.onDelete }, createIcon('trash'), ` ${t('editor.delete')}`),
  );

  container.replaceChildren(
    createElement('div', { class: 'editor' },
      header,
      // Em área larga vira duas colunas: a resposta real (Enviar) fica ao lado do mock/patch.
      createElement('div', { class: 'editor-split' },
        createElement('div', { class: 'editor-column editor-column-request' },
          renderRequestCard(draft, {
            redrawEditor, commitDraftChange, onValueChanged: onDraftChanged, attachRuntimeVariables: options.attachRuntimeVariables,
          }, { priority: options.priority }),
        ),
        createElement('div', { class: 'editor-column editor-column-response' },
          draft.mode === 'modify' ? renderRequestChangesCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }) : null,
          response,
          draft.mode === 'mock' ? renderCrudCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }) : null,
          draft.mode === 'stream' ? null : renderRateLimitCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }),
          // WebSocket/SSE não tem sequência de respostas.
          draft.mode === 'stream' ? null : renderSequenceCard(draft, {
            commitDraftChange, onValueChanged: onDraftChanged,
            getSampleText: () => getTestResponseBody(draft.id), sampleLabel: t('editor.sampleResponse'),
            getScriptTestInput: (hitCount) => getScriptTestInput(draft, hitCount, options.attachRuntimeVariables),
          }),
          renderBreakpointCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }),
        ),
      ),
      general,
      actions,
    ),
  );
  // Listas longas (headers, operações) mostram 6 linhas e rolam o resto: mede antes da pintura.
  limitKvScrollAreas(container);
}
