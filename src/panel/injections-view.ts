/**
 * Injeções de JS/CSS no painel: a seção "Injeções" da lista lateral e o editor próprio (no mesmo
 * espaço do editor de regras). Salvamento automático como o das regras: a injeção válida é gravada
 * pouco depois da última alteração, sem redesenhar o editor (e tirar o foco) enquanto se digita.
 */
import { createElement, formatTime, makeElementKeyboardClickable, showToast, truncateText } from '../shared/dom';
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createIcon } from '../shared/icons';
import { t, type TranslationKey } from '../shared/i18n';
import {
  INJECTION_RUN_AT_VALUES, getChromeMajorVersion, getEffectiveInjections, getUserScriptsSetupStep, isInjectionMatchingSearch,
} from '../shared/injections';
import { getInjectionValidationErrors } from '../shared/injection-validation';
import { URL_MATCH_TYPES } from '../shared/match';
import { isRuleListFilter } from '../shared/panel-lists';
import { stringifyWithSortedKeys } from '../shared/stable-json';
import { STORAGE_KEYS, createEmptyInjection, getInjections, removeInjection, saveInjection } from '../shared/storage';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { isUserScriptsApiAvailable } from '../shared/user-scripts-api';
import type { InjectionKind, InjectionRunAt, PageInjection, RuleGroup, RuntimeMessage, UrlMatchType } from '../shared/types';
import { renderPermissionNotice } from './permission-notice';
import { registerCommandProvider, showPanelView } from './command-registry';
import { renderCodeField } from './code-field';

export interface InjectionsViewOptions {
  getGroups: () => RuleGroup[];
  getEditorContainer: () => HTMLElement;
  /** Fecha a regra aberta no editor (salva ou pergunta). false = o usuário quis continuar nela. */
  closeRuleEditor: () => Promise<boolean>;
  /** Cria um grupo (pelo seletor do editor) e devolve, para já vincular a injeção. */
  onCreateGroup: (name: string) => Promise<RuleGroup>;
}

const MATCH_TYPE_LABEL_KEYS: Record<UrlMatchType, TranslationKey> = {
  contains: 'match.contains',
  startsWith: 'match.startsWith',
  equals: 'match.equals',
  wildcard: 'match.wildcard',
  regex: 'match.regex',
};

const RUN_AT_LABEL_KEYS: Record<InjectionRunAt, TranslationKey> = {
  document_start: 'injection.runAtStart',
  document_end: 'injection.runAtEnd',
  document_idle: 'injection.runAtIdle',
};

const RUN_AT_BADGE_KEYS: Record<InjectionRunAt, TranslationKey> = {
  document_start: 'injection.badgeStart',
  document_end: 'injection.badgeEnd',
  document_idle: 'injection.badgeIdle',
};

/** Espera entre a última alteração e o salvamento automático (a mesma das regras). */
const AUTO_SAVE_DELAY_MS = 900;

let options: InjectionsViewOptions | undefined;
let injections: PageInjection[] = [];
let draft: PageInjection | undefined;
let isDraftNew = false;
let isDraftDirty = false;
let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
/** Injeção gravada pelo salvamento automático, para o storage.onChanged não redesenhar o editor. */
let autoSavedSignature: string | undefined;
/** Seção recolhida (só em memória, como o menu dos grupos). */
let isSectionCollapsed = false;
let isUserScriptsAvailable = false;
/** Permissão opcional `userScripts` concedida (sem ela, nem a chave "Permitir scripts de usuário" aparece). */
let isUserScriptsPermissionGranted = false;
/** Elemento fixo da seção: o painel o coloca no fim da lista a cada redesenho. */
const section = createElement('div', { class: 'group-card injection-section' });

function getOptions(): InjectionsViewOptions {
  if (!options) throw new Error('initInjectionsView não foi chamado');
  return options;
}

function getInjectionSignature(injection: PageInjection): string {
  return stringifyWithSortedKeys({ ...injection, updatedAt: 0 });
}

/** Tira espaços do nome e do padrão antes de validar e gravar. */
function trimInjectionFields(injection: PageInjection): PageInjection {
  return { ...injection, name: injection.name.trim(), match: { ...injection.match, url: injection.match.url.trim() } };
}

export function isInjectionEditorOpen(): boolean {
  return draft !== undefined;
}

/** Tem injeção JS ativa (efetiva) e falta a permissão ou a API dos scripts de usuário está bloqueada? */
function hasBlockedJsInjections(): boolean {
  if (isUserScriptsPermissionGranted && isUserScriptsAvailable) return false;
  return getEffectiveInjections(injections, getOptions().getGroups(), { enabled: true }).some((i) => i.kind === 'js');
}

// ───────────────────────────── salvamento ─────────────────────────────

function setAutoSaveStatus(text: string, tone: 'ok' | 'warn' | 'muted'): void {
  const status = document.getElementById('injection-autosave-status');
  if (!status) return;
  status.textContent = text;
  status.className = `small autosave-status ${tone === 'ok' ? 'status-ok' : tone === 'warn' ? 'status-warn' : 'muted'}`;
}

/**
 * Salvar no meio da digitação seria perigoso no padrão da URL (um padrão pela metade injeta onde
 * não devia) e em qualquer campo de injeção nova (ela só vira injeção quando o campo termina).
 */
function isAutoSaveWaitingForBlur(): boolean {
  const focused = document.activeElement as HTMLElement | null;
  const container = getOptions().getEditorContainer();
  if (!focused || !container.contains(focused) || !focused.matches('input, textarea')) return false;
  return isDraftNew || focused.classList.contains('injection-pattern');
}

function markDraftDirty(): void {
  isDraftDirty = true;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => void saveDraftAutomatically(), AUTO_SAVE_DELAY_MS);
}

async function saveDraftAutomatically(): Promise<void> {
  if (!draft || !isDraftDirty) return;
  if (isAutoSaveWaitingForBlur()) {
    setAutoSaveStatus(t('editor.autoSaveOnBlur'), 'muted');
    getOptions().getEditorContainer().addEventListener('focusout', () => markDraftDirty(), { once: true });
    return;
  }
  const injection = trimInjectionFields(draft);
  const errors = getInjectionValidationErrors(injection);
  if (errors.length > 0) {
    setAutoSaveStatus(t('editor.autoSaveBlocked', { error: errors[0] }), 'warn');
    return;
  }
  const savedDraft = draft;
  const wasNew = isDraftNew;
  autoSavedSignature = getInjectionSignature(injection);
  await saveInjection(injection);
  if (draft !== savedDraft) return; // abriu outra coisa enquanto salvava
  isDraftNew = false;
  if (getInjectionSignature(trimInjectionFields(draft)) === autoSavedSignature) isDraftDirty = false;
  if (wasNew) renderInjectionEditor(); // os botões mudam (Duplicar, Excluir)
  renderInjectionSection();
  setAutoSaveStatus(t('editor.autoSaved', { time: formatTime(Date.now()) }), 'ok');
}

/** Ctrl/⌘+S e o botão Salvar: grava já (com aviso dos erros). */
export async function saveInjectionDraftNow(): Promise<void> {
  if (!draft) return;
  const injection = trimInjectionFields(draft);
  const errors = getInjectionValidationErrors(injection);
  if (errors.length > 0) {
    showToast(errors.join(' '), 'error');
    return;
  }
  clearTimeout(autoSaveTimer);
  autoSavedSignature = getInjectionSignature(injection);
  await saveInjection(injection);
  draft = injection;
  isDraftNew = false;
  isDraftDirty = false;
  showToast(t('injection.saved'));
  renderInjectionEditor();
  renderInjectionSection();
}

/**
 * Fecha a injeção aberta antes de abrir outra coisa no editor. Alteração válida ainda não salva é
 * gravada; inválida, pergunta. false = o usuário quis continuar nela.
 */
export async function closeInjectionEditor(): Promise<boolean> {
  if (!draft) return true;
  if (isDraftDirty) {
    const injection = trimInjectionFields(draft);
    if (getInjectionValidationErrors(injection).length === 0) {
      autoSavedSignature = getInjectionSignature(injection);
      void saveInjection(injection);
    } else if (!await showConfirmDialog({
      title: t('dialog.discardTitle'), message: t('panel.confirmDiscard'), confirmLabel: t('dialog.discard'), tone: 'danger',
    })) {
      return false;
    }
  }
  clearTimeout(autoSaveTimer);
  draft = undefined;
  isDraftNew = false;
  isDraftDirty = false;
  renderInjectionSection();
  return true;
}

async function openInjectionDraft(injection: PageInjection, isNew: boolean): Promise<boolean> {
  if (draft && !await closeInjectionEditor()) return false;
  if (!await getOptions().closeRuleEditor()) return false;
  draft = structuredClone(injection);
  isDraftNew = isNew;
  isDraftDirty = false;
  history.replaceState(null, '', location.pathname);
  renderInjectionSection();
  renderInjectionEditor();
  return true;
}

async function selectInjection(injectionId: string): Promise<void> {
  if (draft?.id === injectionId) return;
  const injection = injections.find((i) => i.id === injectionId);
  if (injection) await openInjectionDraft(injection, false);
}

/** Abre o editor com uma injeção nova. `isCopy`: a cópia já nasce com conteúdo e é salva sozinha. */
async function startNewInjection(partial: Partial<PageInjection> = {}, isCopy = false): Promise<void> {
  if (await openInjectionDraft(createEmptyInjection({ name: t('injection.defaultName'), ...partial }), true) && isCopy) markDraftDirty();
}

async function deleteDraft(): Promise<void> {
  if (!draft) return;
  const injectionId = draft.id;
  const isConfirmed = await showConfirmDialog({
    title: t('dialog.deleteInjectionTitle'), message: t('injection.confirmDelete', { name: draft.name }), confirmLabel: t('dialog.delete'), tone: 'danger',
  });
  if (!isConfirmed || draft?.id !== injectionId) return;
  clearTimeout(autoSaveTimer);
  draft = undefined;
  isDraftDirty = false;
  await removeInjection(injectionId);
  renderInjectionSection();
  renderEmptyInjectionEditor();
}

async function duplicateDraft(): Promise<void> {
  if (!draft) return;
  const copy = trimInjectionFields(draft);
  if (!await closeInjectionEditor()) return;
  await startNewInjection({ ...copy, id: crypto.randomUUID(), name: t('panel.copyName', { name: copy.name }), createdAt: Date.now() }, true);
}

async function toggleInjectionFromList(injectionId: string, enabled: boolean): Promise<void> {
  const injection = injections.find((i) => i.id === injectionId);
  if (!injection) return;
  // Ligou uma injeção JS sem a permissão: abre o editor, que explica e tem o botão "Permitir".
  if (enabled && injection.kind === 'js' && !isUserScriptsPermissionGranted) selectInjection(injectionId);
  await saveInjection({ ...injection, enabled });
  if (draft?.id === injectionId && !isDraftDirty) draft.enabled = enabled;
}

// ───────────────────────────── lista lateral ─────────────────────────────

function renderInjectionRow(injection: PageInjection, groupsById: Map<string, RuleGroup>): HTMLElement {
  const group = injection.groupId ? groupsById.get(injection.groupId) : undefined;
  const isPausedByGroup = !!group && !group.enabled;
  const classes = [
    'rule-row injection-row',
    injection.id === draft?.id ? 'selected' : '',
    injection.enabled ? '' : 'disabled',
    isPausedByGroup ? 'group-off' : '',
  ].join(' ');
  return makeElementKeyboardClickable(createElement('div', {
    class: classes, onclick: () => void selectInjection(injection.id),
    'data-focus-key': `injection:${injection.id}`, 'aria-current': injection.id === draft?.id ? 'true' : undefined,
  },
    createElement('label', { class: 'switch switch-sm', onclick: (e: Event) => e.stopPropagation() },
      createElement('input', {
        type: 'checkbox', checked: injection.enabled && !isPausedByGroup, disabled: isPausedByGroup,
        title: isPausedByGroup ? t('injection.pausedByGroupTitle', { group: group.name }) : '',
        'aria-label': t('panel.ruleToggleAria', { name: injection.name }), 'data-focus-key': `injection-switch:${injection.id}`,
        onchange: (e: Event) => void toggleInjectionFromList(injection.id, (e.target as HTMLInputElement).checked),
      }),
      createElement('span'),
    ),
    createElement('div', { class: 'rule-body' },
      createElement('div', { class: 'rule-title' }, injection.name),
      createElement('div', { class: 'rule-url', title: injection.match.url },
        createElement('span', { class: `injection-kind injection-kind-${injection.kind}` }, injection.kind.toUpperCase()),
        ` ${truncateText(injection.match.url, 90)}`),
      createElement('div', { class: 'rule-badges' },
        group && createElement('span', { class: 'badge badge-injection-group', title: t('editor.group') }, group.name),
        createElement('span', { class: 'badge badge-injection-run-at', title: t(RUN_AT_LABEL_KEYS[injection.runAt]) },
          t(RUN_AT_BADGE_KEYS[injection.runAt])),
        isPausedByGroup && injection.enabled
          ? createElement('span', { class: 'badge badge-paused', title: t('injection.pausedByGroupTitle', { group: group.name }) }, t('panel.rulePausedByGroup'))
          : null,
      ),
    ),
  ));
}

/**
 * Redesenha a seção "Injeções" com a busca e o filtro atuais da lista e devolve o elemento (o
 * painel o coloca no fim da lista). Some quando um filtro só de regras (mock, aba…) está ativo.
 */
export function renderInjectionSection(): HTMLElement {
  if (!options) return section;
  const search = (document.getElementById('rule-search') as HTMLInputElement | null)?.value.trim() ?? '';
  // Filtro escolhido nos chips da lista (panel.ts guarda o valor em data-value).
  const filterValue = document.getElementById('rule-filter-chips')?.dataset.value ?? 'all';
  const listFilter = isRuleListFilter(filterValue) ? filterValue : 'all';
  const groups = options.getGroups();
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const effectiveIds = new Set(getEffectiveInjections(injections, groups, { enabled: true }).map((i) => i.id));
  const isFiltering = !!search || listFilter !== 'all';
  const visible = injections.filter((injection) => isInjectionMatchingSearch(injection, search)
    && (listFilter !== 'active' || effectiveIds.has(injection.id)));
  const isHidden = (listFilter !== 'all' && listFilter !== 'active' && listFilter !== 'global') || (isFiltering && visible.length === 0);
  section.classList.toggle('hidden', isHidden);
  const isCollapsed = isSectionCollapsed && !isFiltering;
  section.classList.toggle('is-collapsed', isCollapsed);
  const stop = (e: Event) => e.stopPropagation();
  const header = createElement('div', {
    class: 'group-header injection-section-header',
    title: t('injection.sectionToggleTitle'),
    onclick: () => {
      isSectionCollapsed = !isSectionCollapsed;
      renderInjectionSection();
    },
  },
    createElement('button', {
      class: 'caret', type: 'button', 'aria-label': t('injection.sectionToggleTitle'),
      'aria-expanded': String(!isCollapsed), 'data-focus-key': 'injection-section-caret',
    },
      createIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 12 })),
    createElement('span', { class: 'group-name grow' }, createIcon('code', { tone: 'incoming' }),
      createElement('span', { class: 'group-name-text' }, t('injection.sectionTitle'))),
    hasBlockedJsInjections()
      ? createElement('span', { class: 'injection-blocked-icon', title: t('injection.blockedListTitle') }, createIcon('warning', { size: 12, tone: 'shelf' }))
      : null,
    createElement('span', { class: 'group-count', title: t('injection.activeCountTitle') },
      `${injections.filter((i) => effectiveIds.has(i.id)).length}/${injections.length}`),
    createElement('button', {
      class: 'group-add', type: 'button', id: 'new-injection', title: t('injection.newTitle'), 'aria-label': t('injection.newTitle'),
      onclick: (e: Event) => {
        stop(e);
        void startNewInjection();
      },
    }, '+'),
  );
  const body = isCollapsed
    ? null
    : createElement('div', { class: 'group-rules' },
        injections.length === 0 && createElement('div', { class: 'group-empty' }, t('injection.emptyList')),
        ...visible.map((injection) => renderInjectionRow(injection, groupsById)),
      );
  section.replaceChildren(header, ...(body ? [body] : []));
  return section;
}

// ───────────────────────────── editor ─────────────────────────────

function renderField(label: string, input: HTMLElement, help?: string): HTMLElement {
  return createElement('label', { class: 'field' }, label, input, help && createElement('span', { class: 'help' }, help));
}

function renderSegmented<T extends string>(choices: Array<{ value: T; label: string }>, current: T, onSelect: (value: T) => void): HTMLElement {
  return createElement('div', { class: 'segmented segmented-fill', style: `grid-template-columns: repeat(${choices.length}, minmax(0, 1fr))` },
    ...choices.map((choice) => createElement('button', {
      type: 'button', class: choice.value === current ? 'active' : '', 'aria-pressed': String(choice.value === current),
      onclick: () => onSelect(choice.value),
    }, choice.label)));
}

/** Aviso com o passo a passo quando a injeção é JS e o navegador ainda bloqueia scripts de usuário. */
function renderUserScriptsNotice(): HTMLElement {
  const step = getUserScriptsSetupStep(getChromeMajorVersion(navigator.userAgent));
  const stepKeys: TranslationKey[] = step === 'unsupported'
    ? ['injection.blockedUnsupported']
    : step === 'developerMode'
      ? ['injection.blockedStepOpen', 'injection.blockedStepDeveloperMode', 'injection.blockedStepReload']
      : ['injection.blockedStepOpen', 'injection.blockedStepAllow', 'injection.blockedStepReload'];
  return createElement('div', { class: 'card stack injection-blocked', role: 'status' },
    createElement('div', { class: 'injection-blocked-title' }, createIcon('warning', { size: 14 }), t('injection.blockedTitle')),
    createElement('p', { class: 'small' }, t('injection.blockedText')),
    createElement('ol', { class: 'small injection-blocked-steps' }, ...stepKeys.map((key) => createElement('li', {}, t(key)))),
    step !== 'unsupported' && createElement('div', { class: 'row' },
      createElement('button', {
        class: 'btn', type: 'button',
        onclick: () => void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }),
      }, createIcon('settings'), ` ${t('injection.openExtensionPage')}`),
      createElement('button', { class: 'btn', type: 'button', onclick: () => void refreshUserScriptsAvailability() },
        createIcon('reload'), ` ${t('injection.checkAgain')}`),
    ),
  );
}

/** Injeção JS parada: primeiro falta a permissão opcional; com ela, a chave do navegador (outro aviso). */
function renderJsInjectionBlockedNotice(): HTMLElement | null {
  if (!isUserScriptsPermissionGranted) {
    return renderPermissionNotice({
      permission: 'userScripts', titleKey: 'permissions.userScriptsNoticeTitle', textKey: 'permissions.userScriptsNoticeText',
    });
  }
  return isUserScriptsAvailable ? null : renderUserScriptsNotice();
}

function renderGroupSelect(current: PageInjection, commitChange: () => void): HTMLElement {
  const NEW_GROUP_VALUE = '__new__';
  const groups = getOptions().getGroups();
  const currentGroup = groups.find((g) => g.id === current.groupId);
  const select = createElement('select', {
    onchange: async (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === NEW_GROUP_VALUE) {
        const name = await showPromptDialog({
          title: t('dialog.newGroupTitle'), label: t('editor.promptNewGroup'), confirmLabel: t('dialog.createGroup'),
        });
        if (name) current.groupId = (await getOptions().onCreateGroup(name)).id;
      } else if (value) {
        current.groupId = value;
      } else {
        delete current.groupId;
      }
      commitChange();
    },
  },
    createElement('option', { value: '', selected: !currentGroup }, t('panel.noGroup')),
    ...groups.map((group) => createElement('option', { value: group.id, selected: group.id === current.groupId },
      group.enabled ? group.name : t('editor.groupOffOption', { name: group.name }))),
    createElement('option', { value: NEW_GROUP_VALUE }, t('editor.newGroupOption')),
  );
  return renderField(t('editor.group'), select, currentGroup && !currentGroup.enabled ? t('injection.groupOffHelp') : t('injection.groupHelp'));
}

function renderEmptyInjectionEditor(): void {
  getOptions().getEditorContainer().replaceChildren(
    createElement('div', { class: 'empty' }, createElement('p', {}, t('panel.emptyEditor'))),
  );
}

/** Desenha o editor da injeção aberta. Mudanças vão direto para `draft`. */
function renderInjectionEditor(): void {
  const container = getOptions().getEditorContainer();
  const current = draft;
  if (!current) return;
  const redraw = () => {
    const scrollTop = container.scrollTop;
    renderInjectionEditor();
    container.scrollTop = scrollTop;
  };
  const commitChange = () => {
    markDraftDirty();
    redraw();
  };
  const pausingGroup = getOptions().getGroups().find((g) => g.id === current.groupId && !g.enabled);

  const header = createElement('div', { class: 'editor-title-bar' },
    createElement('input', {
      type: 'text', class: 'editor-title-input', value: current.name, placeholder: t('injection.namePlaceholder'),
      oninput: (e: Event) => { current.name = (e.target as HTMLInputElement).value; markDraftDirty(); },
    }),
    pausingGroup && current.enabled
      ? createElement('span', { class: 'badge badge-paused', title: t('injection.pausedByGroupTitle', { group: pausingGroup.name }) }, t('panel.rulePausedByGroup'))
      : null,
    createElement('label', { class: 'check editor-title-switch' },
      createElement('label', { class: 'switch' },
        createElement('input', {
          type: 'checkbox', checked: current.enabled,
          onchange: (e: Event) => { current.enabled = (e.target as HTMLInputElement).checked; markDraftDirty(); },
        }),
        createElement('span'),
      ),
      t('injection.enabled'),
    ),
  );

  const patternRow = createElement('div', { class: 'injection-pattern-row' },
    createElement('select', {
      class: 'injection-match-type', 'aria-label': t('injection.matchType'),
      onchange: (e: Event) => { current.match.matchType = (e.target as HTMLSelectElement).value as UrlMatchType; commitChange(); },
    }, ...URL_MATCH_TYPES.map((type) => createElement('option', { value: type, selected: current.match.matchType === type }, t(MATCH_TYPE_LABEL_KEYS[type])))),
    createElement('input', {
      type: 'text', class: 'mono injection-pattern', value: current.match.url, spellcheck: 'false',
      placeholder: t('injection.patternPlaceholder'), 'aria-label': t('injection.pattern'),
      oninput: (e: Event) => { current.match.url = (e.target as HTMLInputElement).value; markDraftDirty(); },
    }),
  );

  const where = createElement('div', { class: 'card stack' },
    createElement('h3', {}, t('injection.whereTitle')),
    createElement('div', { class: 'stack' },
      createElement('span', { class: 'editor-label' }, t('injection.pattern')),
      patternRow,
      createElement('span', { class: 'help' }, t('injection.patternHelp')),
    ),
    createElement('div', { class: 'grid-3 injection-options-grid' },
      renderField(t('injection.kind'),
        renderSegmented<InjectionKind>([{ value: 'js', label: 'JS' }, { value: 'css', label: 'CSS' }], current.kind,
          (kind) => { current.kind = kind; commitChange(); }),
        current.kind === 'js' ? t('injection.kindJsHelp') : t('injection.kindCssHelp')),
      renderField(t('injection.runAt'),
        createElement('select', {
          onchange: (e: Event) => { current.runAt = (e.target as HTMLSelectElement).value as InjectionRunAt; commitChange(); },
        }, ...INJECTION_RUN_AT_VALUES.map((value) => createElement('option', { value, selected: value === current.runAt }, t(RUN_AT_LABEL_KEYS[value])))),
        current.kind === 'js' ? t('injection.runAtJsHelp') : t('injection.runAtCssHelp')),
      renderGroupSelect(current, commitChange),
    ),
  );

  const code = createElement('div', { class: 'card stack' },
    createElement('h3', {}, current.kind === 'js' ? t('injection.codeTitleJs') : t('injection.codeTitleCss')),
    renderCodeField({
      name: 'injection', className: 'injection-code', language: current.kind === 'js' ? 'javascript' : 'css',
      value: current.code, minLines: 16, maxLines: 40,
      ariaLabel: current.kind === 'js' ? t('injection.codeTitleJs') : t('injection.codeTitleCss'),
      placeholder: current.kind === 'js' ? t('injection.codePlaceholderJs') : t('injection.codePlaceholderCss'),
      onChange: (value) => { current.code = value; markDraftDirty(); },
    }).element,
  );

  const actions = createElement('div', { class: 'sticky-actions editor-actions' },
    createElement('button', { class: 'btn btn-primary', title: t('editor.saveTitle'), onclick: () => void saveInjectionDraftNow() },
      createIcon(isDraftNew ? 'plus' : 'check'), ` ${isDraftNew ? t('injection.create') : t('editor.save')}`),
    !isDraftNew && createElement('button', { class: 'btn', onclick: () => void duplicateDraft() }, createIcon('copy'), ` ${t('editor.duplicate')}`),
    createElement('span', { id: 'injection-autosave-status', class: 'small muted autosave-status' },
      isDraftNew ? t('injection.autoSaveNewHint') : t('editor.autoSaveHint')),
    createElement('div', { class: 'grow' }),
    !isDraftNew && createElement('button', { class: 'btn btn-danger', onclick: () => void deleteDraft() }, createIcon('trash'), ` ${t('editor.delete')}`),
  );

  container.replaceChildren(
    createElement('div', { class: 'editor injection-editor' },
      header,
      current.kind === 'js' ? renderJsInjectionBlockedNotice() : null,
      where,
      code,
      actions,
    ),
  );
}

/**
 * Redesenha o editor da injeção aberta (grupos ou idioma mudaram), menos quando o foco está num
 * campo de texto dele: redesenhar tiraria o foco no meio da digitação.
 */
export function redrawInjectionEditor(): void {
  if (!draft) return;
  const focused = document.activeElement;
  if (focused?.matches('input[type="text"], textarea') && getOptions().getEditorContainer().contains(focused)) return;
  renderInjectionEditor();
}

// ───────────────────────────── estado de fora ─────────────────────────────

/**
 * Confere de novo a permissão e se os scripts de usuário foram liberados (o usuário volta de
 * chrome://extensions ou concedeu/revogou a permissão).
 */
async function refreshUserScriptsAvailability(): Promise<void> {
  const wasAvailable = isUserScriptsAvailable;
  const wasGranted = isUserScriptsPermissionGranted;
  isUserScriptsPermissionGranted = await hasOptionalPermission('userScripts');
  isUserScriptsAvailable = isUserScriptsApiAvailable();
  if (isUserScriptsPermissionGranted && isUserScriptsAvailable && !wasAvailable) {
    const message: RuntimeMessage = { type: 'syncUserScripts' };
    await chrome.runtime.sendMessage(message).catch(() => undefined);
  }
  if (isUserScriptsAvailable !== wasAvailable || isUserScriptsPermissionGranted !== wasGranted) {
    renderInjectionSection();
    redrawInjectionEditor();
  }
}

/** Injeções mudaram no storage (salvamento, popup, outra aba do painel, importação). */
async function refreshInjectionsFromStorage(): Promise<void> {
  injections = await getInjections();
  const stored = draft ? injections.find((i) => i.id === draft!.id) : undefined;
  const isOwnAutoSave = !!stored && autoSavedSignature !== undefined && getInjectionSignature(stored) === autoSavedSignature;
  if (isOwnAutoSave) {
    draft!.updatedAt = stored!.updatedAt;
  } else if (draft && !isDraftNew && !isDraftDirty) {
    // Mudou por fora e não há edição pendente: recarrega (ou fecha, se foi excluída).
    draft = stored ? structuredClone(stored) : undefined;
    if (draft) redrawInjectionEditor();
    else renderEmptyInjectionEditor();
  }
  renderInjectionSection();
}

export async function initInjectionsView(viewOptions: InjectionsViewOptions): Promise<void> {
  options = viewOptions;
  injections = await getInjections();
  isUserScriptsPermissionGranted = await hasOptionalPermission('userScripts');
  isUserScriptsAvailable = isUserScriptsApiAvailable();
  watchOptionalPermissionChanges(({ permission }) => {
    if (permission === 'userScripts') void refreshUserScriptsAvailability();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.injections in changes) void refreshInjectionsFromStorage();
  });
  window.addEventListener('focus', () => void refreshUserScriptsAvailability());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshUserScriptsAvailability();
  });
  window.addEventListener('beforeunload', (e) => {
    if (isDraftDirty) e.preventDefault();
  });
  // Paleta de comandos: nova injeção e abrir uma pelo nome (o editor fica na tela Regras).
  registerCommandProvider('injections', () => [
    {
      id: 'injections.new', category: 'rules', icon: 'code', iconTone: 'outgoing', title: t('commandPalette.newInjection'),
      keywords: ['injection', 'javascript', 'css', 'js', 'script', 'injetar'],
      run: async () => {
        showPanelView('rules');
        await startNewInjection();
      },
    },
    ...injections.map((injection) => ({
      id: `injection.open:${injection.id}`, category: 'rules', icon: 'code' as const,
      title: t('commandPalette.openInjection', { name: injection.name }), detail: injection.match.url,
      keywords: ['injection', injection.kind],
      run: async () => {
        showPanelView('rules');
        await selectInjection(injection.id);
      },
    })),
  ]);
}
