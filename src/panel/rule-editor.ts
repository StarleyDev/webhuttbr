import { createAutoDisableMenuButton } from './auto-disable-menu';
import { createAutoDisableBadge } from '../shared/auto-disable-badge';
import { getDomainPatternFromUrl, getWildcardDomainPattern } from '../shared/domain-scope';
import { openRuleTestCodeExport, shareRuleByLink } from './export-share-actions';
import { createElement } from '../shared/dom';
import { createIcon, type IconName } from '../shared/icons';
import { showPromptDialog } from '../shared/app-dialog';
import { t, type TranslationKey } from '../shared/i18n';
import { NETWORK_FAILURE_REASONS } from '../shared/rule-validation';
import { createEmptyStreamMock } from '../shared/stream-mock';
import { TEMPLATE_VARIABLES } from '../shared/template';
import type { NetworkFailureReason, Rule, RuleEngine, RuleGroup, RuleMode } from '../shared/types';
import { renderBodyActionEditor } from './body-action-editor';
import { getThrottleHelp, renderBreakpointCard, renderThrottleField } from './breakpoint-editor';
import { renderCookiesAndUserAgentCard } from './cookie-ua-editors';
import { limitKvScrollAreas, restoreKvScrollPositions, saveKvScrollPositions } from './kv-scroll';
import { renderHeadersEditor } from './list-editors';
import {
  getScriptTestInput, getTestResponseBody, openRulePreview, renderInterceptCard, renderLivePreview, renderRequestCard,
  type RequestCardCallbacks,
} from './request-card';
import { renderRequestChangesCard } from './request-changes-editor';
import { renderSequenceCard } from './sequence-editor';
import { renderStreamEditor } from './stream-editor';
import { renderCrudCard } from './crud-editor';
import { renderRateLimitCard } from './rate-limit-editor';
import { createPaneResizer } from './pane-resizer';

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
 * Modo da regra: uma linha de opções compactas (ícone + título) em radiogroup: setas ←/→ (e ↑/↓)
 * escolhem o vizinho, Home/End o primeiro/último; só o escolhido entra no Tab. A descrição curta vai
 * no `title` (tooltip) e a frase do modo escolhido aparece uma vez abaixo da linha. Em coluna
 * estreita os títulos quebram dentro da própria opção (nunca cortados) e a linha rola se preciso.
 */
function renderModeOptions(
  options: Array<{ value: RuleMode; label: string; description: string; icon: IconName }>,
  current: RuleMode,
  onSelect: (value: RuleMode) => void,
): HTMLElement {
  const selectMode = (value: RuleMode) => {
    if (value !== current) onSelect(value);
    // O editor é redesenhado ao trocar o modo: o foco vai para a opção nova.
    document.querySelector<HTMLElement>(`.editor-mode .mode-option[data-mode="${value}"]`)?.focus();
  };
  const group = createElement('div', { class: 'segmented mode-options', role: 'radiogroup', 'aria-label': t('editor.mode') },
    ...options.map((option) => createElement('button', {
      type: 'button',
      role: 'radio',
      class: `mode-option ${option.value === current ? 'active' : ''}`,
      'aria-checked': String(option.value === current),
      tabindex: option.value === current ? 0 : -1,
      'data-mode': option.value,
      title: option.description,
      onclick: () => selectMode(option.value),
    }, createIcon(option.icon, { size: 14 }), createElement('span', { class: 'mode-option-label' }, option.label))),
  );
  group.addEventListener('keydown', (e) => {
    const index = options.findIndex((option) => option.value === current);
    const lastIndex = options.length - 1;
    const nextIndex = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (index + 1) % options.length
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (index - 1 + options.length) % options.length
        : e.key === 'Home' ? 0 : e.key === 'End' ? lastIndex : -1;
    if (nextIndex < 0) return;
    e.preventDefault();
    selectMode(options[nextIndex].value);
  });
  return group;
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
  return createElement('div', { class: 'card stack' },
    createElement('div', { class: 'grid-2 editor-field-grid' },
      renderField(t('editor.failureReason'), select,
        draft.engine === 'page' ? t('editor.failurePageEngineHelp') : t('editor.failureCdpHelp')),
      renderDelayField(draft, onValueChanged),
    ),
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

/**
 * Modify e mock: cartão Status | Atraso | Banda (com "só alterar quando" no modify), cartão dos
 * headers e cartão do body (com as variáveis {{…}}), como no mockup.
 */
function renderResponseEditor(
  draft: Rule,
  commitDraftChange: () => void,
  onValueChanged: () => void,
  attachRuntimeVariables: (rule: Rule) => Rule,
): HTMLElement[] {
  return [
    createElement('div', { class: 'card stack response-basics' },
      createElement('div', { class: 'grid-3 editor-field-grid' },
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
        renderThrottleField(draft, { commitDraftChange, onValueChanged }),
      ),
      draft.response.throttleKbps ? createElement('span', { class: 'help' }, getThrottleHelp(draft)) : null,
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
    ),
    createElement('div', { class: 'card stack editor-subsection response-headers-card' },
      createElement('h3', {}, t('editor.headersTitle')),
      renderHeadersEditor(draft.response.headers, 'response-headers', { onStructureChanged: commitDraftChange, onValueChanged }),
    ),
    createElement('div', { class: 'card stack editor-subsection response-body-card' },
      createElement('h3', {}, 'Body'),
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
        getLibrarySaveFields: () => ({ status: draft.response.status, headers: draft.response.headers }),
      }),
      renderTemplatesToggle(draft, commitDraftChange),
    ),
  ];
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

// ───────────────────────────── etapas do editor ─────────────────────────────

/** Etapas do editor, na ordem das abas: Quando · Requisição · Resposta · Sequência · Avançado. */
export type EditorStep = 'when' | 'request' | 'response' | 'sequence' | 'advanced';
const EDITOR_STEPS: Array<{ value: EditorStep; labelKey: TranslationKey }> = [
  { value: 'when', labelKey: 'editor.stepWhen' },
  { value: 'request', labelKey: 'editor.stepRequest' },
  { value: 'response', labelKey: 'editor.stepResponse' },
  { value: 'sequence', labelKey: 'editor.stepSequence' },
  { value: 'advanced', labelKey: 'editor.stepAdvanced' },
];

/** Etapa aberta por regra (preservada entre redesenhos e ao voltar para a regra). */
const stepByRuleId = new Map<string, EditorStep>();

function getEditorStep(draft: Rule, isNew: boolean): EditorStep {
  // Regra nova sem URL começa pela requisição (colar a URL ou o cURL monta o resto); as outras, pela resposta.
  return stepByRuleId.get(draft.id) ?? (isNew && !draft.match.url ? 'request' : 'response');
}

/** Etapas com algo configurado (o ponto laranja da aba). */
function getConfiguredSteps(draft: Rule): Set<EditorStep> {
  const configured = new Set<EditorStep>();
  const match = draft.match;
  if (match.url.trim() || match.graphqlOperation || match.bodyContains || match.hitLimit || match.probability
    || match.requestHeaders?.some((c) => c.name.trim()) || match.queryParams?.some((c) => c.name.trim())) configured.add('when');
  const request = draft.request;
  if (request && (request.redirectUrl.trim() || request.headers.some((op) => op.name.trim())
    || request.queryParams.some((op) => op.name.trim()) || request.body.type !== 'none')) configured.add('request');
  const response = draft.response;
  if (draft.mode !== 'modify' || response.status !== undefined || draft.delayMs > 0 || response.body.type !== 'none'
    || response.headers.some((h) => h.name.trim()) || response.whenStatus || response.throttleKbps) configured.add('response');
  if ((draft.sequence?.steps.length ?? 0) > 0 && draft.mode !== 'stream') configured.add('sequence');
  if (draft.breakpoint || draft.rateLimit || response.setCookies?.length || request?.cookies?.some((op) => op.name.trim()) || request?.userAgent?.trim()) {
    configured.add('advanced');
  }
  return configured;
}

/** Abas das etapas (padrão tablist: setas ←/→ trocam, só a aberta entra no Tab). */
function renderStepTabs(current: EditorStep, configured: Set<EditorStep>, onSelect: (step: EditorStep) => void): HTMLElement {
  const nav = createElement('div', { class: 'editor-steps', role: 'tablist', 'aria-label': t('editor.stepsLabel') },
    ...EDITOR_STEPS.map((step) => createElement('button', {
      type: 'button', role: 'tab', class: `editor-step ${step.value === current ? 'active' : ''}`,
      id: `editor-step-${step.value}`, 'aria-controls': `editor-step-panel-${step.value}`,
      'aria-selected': String(step.value === current), tabindex: step.value === current ? '0' : '-1',
      'data-step': step.value,
      title: configured.has(step.value) ? t('editor.stepConfiguredTitle', { step: t(step.labelKey) }) : undefined,
      onclick: () => onSelect(step.value),
    },
      t(step.labelKey),
      configured.has(step.value) ? createElement('span', { class: 'editor-step-dot', 'aria-hidden': 'true' }) : null,
    )),
  );
  nav.addEventListener('keydown', (e) => {
    const index = EDITOR_STEPS.findIndex((step) => step.value === current);
    const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!delta && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const nextIndex = e.key === 'Home' ? 0 : e.key === 'End' ? EDITOR_STEPS.length - 1 : (index + delta + EDITOR_STEPS.length) % EDITOR_STEPS.length;
    onSelect(EDITOR_STEPS[nextIndex].value);
    document.querySelector<HTMLElement>(`.editor-steps [data-step="${EDITOR_STEPS[nextIndex].value}"]`)?.focus();
  });
  return nav;
}

/** Rótulo de uma ação do cabeçalho que some em área estreita (fica o ícone). */
function renderActionLabel(text: string): HTMLElement {
  return createElement('span', { class: 'editor-action-label' }, text);
}

/** Espera entre a última tecla e o redesenho da prévia ao vivo. */
const LIVE_PREVIEW_DELAY_MS = 250;

/** Desenha o editor completo da regra em `container`. Mudanças vão direto para `draft`. */
export function renderRuleEditor(container: HTMLElement, options: RuleEditorOptions): void {
  const { draft, openTabs } = options;
  /** Só redesenha (troca de aba, resultado do envio): não marca a regra como alterada. */
  const redrawEditor = () => {
    const body = container.querySelector<HTMLElement>('.editor-body');
    const scrollTop = body?.scrollTop ?? 0;
    const listScrollPositions = saveKvScrollPositions(container);
    renderRuleEditor(container, options);
    restoreKvScrollPositions(container, listScrollPositions);
    const newBody = container.querySelector<HTMLElement>('.editor-body');
    if (newBody) newBody.scrollTop = scrollTop;
  };
  const commitDraftChange = () => {
    options.onDraftChanged();
    redrawEditor();
  };

  // Prévia ao vivo: redesenha sozinha (com espera) a cada alteração digitada, sem tocar no formulário.
  let livePreview: HTMLElement | undefined;
  let livePreviewTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshLivePreview = () => {
    clearTimeout(livePreviewTimer);
    if (!livePreview?.isConnected || livePreview.contains(document.activeElement)) return;
    const next = renderLivePreview(draft, requestCallbacks);
    livePreview.replaceWith(next);
    livePreview = next;
  };
  const onDraftChanged = () => {
    options.onDraftChanged();
    clearTimeout(livePreviewTimer);
    livePreviewTimer = setTimeout(refreshLivePreview, LIVE_PREVIEW_DELAY_MS);
  };
  const requestCallbacks: RequestCardCallbacks = {
    redrawEditor, commitDraftChange, onValueChanged: onDraftChanged, attachRuntimeVariables: options.attachRuntimeVariables, refreshLivePreview,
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

  // "Comparar": abre o antes × depois da prévia ao vivo (envia antes, se preciso).
  const showRulePreview = () => openRulePreview(draft, redrawEditor);
  // Regra ligada num grupo desligado não vale: o cabeçalho avisa, como a lista.
  const pausingGroup = options.groups.find((g) => g.id === draft.groupId && !g.enabled);
  // Cabeçalho: liga/desliga, nome, salvamento automático e as ações da regra (antes no rodapé fixo).
  // O nome vem primeiro no HTML (é o 1º campo do editor); o CSS põe o liga/desliga à esquerda.
  const header = createElement('div', { class: 'editor-title-bar editor-head' },
    createElement('input', {
      type: 'text', class: 'editor-title-input', value: draft.name, placeholder: t('editor.ruleNamePlaceholder'),
      'aria-label': t('editor.ruleNameLabel'),
      oninput: (e: Event) => { draft.name = (e.target as HTMLInputElement).value; onDraftChanged(); },
    }),
    createElement('label', { class: 'check editor-title-switch', title: t('editor.ruleEnabled') },
      createElement('label', { class: 'switch' },
        createElement('input', {
          type: 'checkbox', checked: draft.enabled, 'aria-label': t('editor.ruleEnabled'),
          onchange: (e: Event) => { draft.enabled = (e.target as HTMLInputElement).checked; onDraftChanged(); },
        }),
        createElement('span'),
      ),
    ),
    pausingGroup && draft.enabled
      ? createElement('span', { class: 'badge badge-paused', title: t('panel.rulePausedByGroupTitle', { group: pausingGroup.name }) }, t('panel.rulePausedByGroup'))
      : null,
    !options.isNew && createAutoDisableBadge({ kind: 'rule', id: draft.id }),
    createElement('div', { class: 'editor-actions' },
      // Preenchido pelo salvamento automático do painel (salvo às…, falta algo…).
      createElement('span', { id: 'autosave-status', class: 'small muted autosave-status', role: 'status' },
        options.isNew ? t('editor.autoSaveNewHint') : t('editor.autoSaveHint')),
      createElement('button', { class: 'btn btn-primary', title: t('editor.saveTitle'), onclick: options.onSave },
        createIcon(options.isNew ? 'plus' : 'check'), ` ${options.isNew ? t('editor.createRule') : t('editor.save')}`),
      // Em área estreita estes três ficam só com o ícone (o nome continua no aria-label).
      !options.isNew && options.onShowHistory && createElement('button', {
        class: 'btn', 'data-action': 'rule-history', title: t('history.buttonTitle'), 'aria-label': t('history.button'),
        onclick: options.onShowHistory,
      }, createIcon('history'), renderActionLabel(t('history.button'))),
      // "Ligar por X min": liga a regra salva e ela desliga sozinha no fim do prazo (auto-disable-menu.ts).
      !options.isNew && createAutoDisableMenuButton({ kind: 'rule', id: draft.id }, { isIconOnly: true, className: 'btn auto-disable-button' }),
      !options.isNew && createElement('button', { class: 'btn', 'aria-label': t('editor.duplicate'), onclick: options.onDuplicate },
        createIcon('copy'), renderActionLabel(t('editor.duplicate'))),
      createElement('button', {
        class: 'btn editor-compare-button', title: t('editor.compareTitle'), 'aria-label': t('editor.compare'), onclick: showRulePreview,
      }, createIcon('panel'), renderActionLabel(t('editor.compare'))),
      createElement('button', {
        class: 'btn', 'data-action': 'rule-test-code', title: t('testCode.editorButtonTitle'), 'aria-label': t('testCode.editorButton'),
        onclick: () => openRuleTestCodeExport(draft),
      }, createIcon('code', { tone: 'outgoing' }), renderActionLabel(t('testCode.editorButton'))),
      createElement('button', {
        class: 'btn', 'data-action': 'rule-share-link', title: t('share.editorButtonTitle'), 'aria-label': t('share.editorButton'),
        onclick: () => void shareRuleByLink(draft),
      }, createIcon('share', { tone: 'outgoing' }), renderActionLabel(t('share.editorButton'))),
      !options.isNew && createElement('button', { class: 'btn btn-danger', onclick: options.onDelete }, createIcon('trash'), ` ${t('editor.delete')}`),
    ),
  );

  // ── Quando: padrão, condições, teste do padrão e onde/como (grupo, escopo, motor) ──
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

  // ── Resposta: Modo em uma linha e o editor do modo ──
  const modeCard = createElement('div', { class: 'card stack editor-mode' },
    createElement('h3', {}, t('editor.mode')),
    renderModeOptions(
      [
        { value: 'modify', label: t('editor.modeModify'), description: t('editor.modeModifyShort'), icon: 'pencil' },
        { value: 'mock', label: t('editor.modeMock'), description: t('editor.modeMockShort'), icon: 'braces' },
        { value: 'fail', label: t('editor.modeFail'), description: t('editor.modeFailShort'), icon: 'cloud-off' },
        { value: 'stream', label: t('editor.modeStream'), description: `${t('editor.modeStreamShort')} — ${t('editor.modeStreamTitle')}`, icon: 'radio' },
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
  );
  const responseParts: HTMLElement[] = draft.mode === 'stream'
    ? [createElement('div', { class: 'card stack' }, renderStreamEditor(draft, { commitDraftChange, onValueChanged: onDraftChanged }))]
    : draft.mode === 'fail'
      ? [renderFailureEditor(draft, commitDraftChange, onDraftChanged)]
      : renderResponseEditor(draft, commitDraftChange, onDraftChanged, options.attachRuntimeVariables);

  // ── Sequência (WebSocket/SSE não tem sequência de respostas) ──
  const sequenceCard = draft.mode === 'stream' ? null : renderSequenceCard(draft, {
    commitDraftChange, onValueChanged: onDraftChanged,
    getSampleText: () => getTestResponseBody(draft.id), sampleLabel: t('editor.sampleResponse'),
    getScriptTestInput: (hitCount) => getScriptTestInput(draft, hitCount, options.attachRuntimeVariables),
  });
  // Na etapa própria o bloco já abre (recolhido ele só mostraria o título).
  if (sequenceCard instanceof HTMLDetailsElement) sequenceCard.open = true;

  const stepContents: Record<EditorStep, Array<HTMLElement | null>> = {
    when: [renderInterceptCard(draft, requestCallbacks, { priority: options.priority }), general],
    request: [
      renderRequestCard(draft, requestCallbacks),
      draft.mode === 'modify'
        ? renderRequestChangesCard(draft, { commitDraftChange, onValueChanged: onDraftChanged })
        : createElement('div', { class: 'card help' }, t('editor.requestChangesModifyOnly')),
    ],
    response: [
      modeCard,
      draft.mode === 'mock' ? renderCrudCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }) : null,
      ...responseParts,
    ],
    sequence: [sequenceCard ?? createElement('div', { class: 'card help' }, t('editor.sequenceStreamNote'))],
    advanced: [
      draft.mode === 'stream' ? null : renderRateLimitCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }),
      renderBreakpointCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }),
      renderCookiesAndUserAgentCard(draft, { commitDraftChange, onValueChanged: onDraftChanged }),
    ],
  };

  // Todas as etapas ficam no DOM (só a aberta aparece): trocar de etapa não redesenha nem perde o que foi digitado.
  const panels = EDITOR_STEPS.map((step) => {
    const panel = createElement('section', {
      class: 'editor-step-panel stack', role: 'tabpanel', id: `editor-step-panel-${step.value}`,
      'aria-labelledby': `editor-step-${step.value}`, 'data-step-panel': step.value,
    }, ...stepContents[step.value]);
    panel.hidden = step.value !== getEditorStep(draft, options.isNew);
    return panel;
  });
  let stepTabs: HTMLElement;
  const selectStep = (step: EditorStep) => {
    stepByRuleId.set(draft.id, step);
    const tabs = renderStepTabs(step, getConfiguredSteps(draft), selectStep);
    stepTabs.replaceWith(tabs);
    stepTabs = tabs;
    panels.forEach((panel) => { panel.hidden = panel.dataset.stepPanel !== step; });
    limitKvScrollAreas(container);
  };
  stepTabs = renderStepTabs(getEditorStep(draft, options.isNew), getConfiguredSteps(draft), selectStep);

  livePreview = renderLivePreview(draft, requestCallbacks);
  // O formulário da etapa à esquerda e a prévia ao vivo fixa à direita (desce para baixo em tela estreita);
  // o divisor entre os dois ajusta a largura da prévia.
  const editorBody = createElement('div', { class: 'editor-body' }, createElement('div', { class: 'editor-form' }, ...panels));
  editorBody.append(
    createPaneResizer({
      paneId: 'livePreview', container: editorBody, getPane: () => editorBody.querySelector('.live-preview'), cssVariable: '--live-preview-width',
      edge: 'start', labelKey: 'paneResizer.livePreview',
    }),
    livePreview,
  );
  container.replaceChildren(
    createElement('div', { class: 'editor rule-editor' },
      createElement('div', { class: 'editor-top' }, header, stepTabs),
      editorBody,
    ),
  );
  // Listas longas (headers, operações) mostram 6 linhas e rolam o resto: mede antes da pintura.
  limitKvScrollAreas(container);
}
