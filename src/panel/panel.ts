import { createElement, downloadJsonFile, formatTime, getElementById, showToast, showToastWithAction, truncateText } from '../shared/dom';
import {
  focusElementByKey, getFocusedElementKey, makeElementKeyboardClickable, moveFocusBetweenItems, watchIconOnlyButtonLabels,
} from '../shared/dom';
import { applySavedPaletteAndWatchChanges } from '../shared/appearance';
import { createMadeByCredit, redrawMadeByCredit } from '../shared/brand';
import { createIcon, insertIconsFromDataAttributes } from '../shared/icons';
import { loadSavedLanguage, t, translateStaticElements, watchLanguageChanges, type TranslationKey } from '../shared/i18n';
import { getRuleValidationErrors } from '../shared/rule-validation';
import {
  STORAGE_KEYS,
  clearHitLog,
  createEmptyRule,
  createGroup,
  createRuleId,
  getActiveEnvironment,
  getEnvironments,
  getGroups,
  getInjections,
  getTrafficAssertions,
  getHitLog,
  getListenState,
  getEditorDraft,
  getRules,
  getRuleTrash,
  getRuleUsage,
  getSettings,
  moveRuleToTrash,
  removeEditorDraft,
  removeExpiredRulesFromTrash,
  restoreRuleFromTrash,
  saveEditorDraft,
  removeGroup,
  saveRule,
  updateGroups,
  updateEnvironments,
  updateInjections,
  updateTrafficAssertions,
  updateGraphqlSchemas,
  updateRules,
  saveSettings,
  updateApiCollections,
} from '../shared/storage';
import { convertImportedDataToRule } from '../shared/rule-validation';
import { convertImportedDataToTrafficAssertion } from '../shared/traffic-assertions';
import { convertHarToRules, isHarFile } from '../shared/har-import';
import { createRuleBehaviorBadges } from '../shared/rule-badges';
import type { BodyAction, Environment, HitChange, HitLogEntry, ListenState, Rule, RuleGroup, RuntimeMessage } from '../shared/types';
import { diffLines, HIT_BODY_LIMIT } from '../shared/hit-change';
import { stringifyWithSortedKeys } from '../shared/stable-json';
import { buildHitLogExport } from '../shared/hit-log-export';
import { applyGroupStateToRules } from '../shared/page-rules';
import { convertImportedDataToGraphqlSchemas } from '../shared/graphql-mock';
import { attachGraphqlSchemasToRules, getGraphqlSchemaIdsUsedByRule } from '../shared/graphql-schema-rules';
import { getCachedGraphqlSchemas, startGraphqlSchemasSync } from './graphql-schema-editor';
import { isRuleListFilter, isRuleMatchingListFilter, isRuleMatchingSearch, type RuleListFilter } from '../shared/panel-lists';
import { normalizeDomainPattern } from '../shared/domain-scope';
import { getRuleHazards, type RuleHazard } from '../shared/rule-hazards';
import { maskRuleCurl, maskSensitiveText } from '../shared/sensitive-data';
import { openGroupVariablesDialog } from './group-variables-dialog';
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { initListenView, redrawListenView, refreshListenControls, showExchangeInInspector } from './listen-view';
import { initSessionsView, redrawSessionsView, setSessionsViewVisible } from './sessions-view';
import { initTrafficSearchView, redrawTrafficSearchView } from './traffic-search-view';
import { initListenBugReportButton } from './bug-report-button';
import { initPersonasView, redrawPersonasView, selectPersonasTab, setPersonasViewVisible } from './personas-view';
import { initFeatureFlagsPanel, redrawFeatureFlagsPanel } from './feature-flags-panel';
import {
  createMaskedDataNotice, getMaskedToastSuffix, initPrivacyMask, isSensitiveDataMaskEnabled, toggleSensitiveDataMask, watchSensitiveDataMaskChanges,
} from './privacy-mask';
import { renderHelpView } from './help-view';
import { initTimeTravelView, redrawTimeTravelView, selectTimeTravelTab } from './time-travel-view';
import { initProxyView, redrawProxyView } from './proxy-view';
import { initPageTestsView, redrawPageTestsView, selectPageTestsTab } from './page-tests-view';
import { initQuickFixes } from './quick-fix-commands';
import { CHAOS_KIND_LABEL_KEYS, initChaosView, redrawChaosView } from './chaos-view';
import { openAutoDisableMenu, watchAutoDisableNotices } from './auto-disable-menu';
import { createAutoDisableBadge } from '../shared/auto-disable-badge';
import { getChaosKindFromRuleId } from '../shared/chaos-roll';
import { initPaneResizers, initRailToggle } from './panel-layout';
import { initSettingsView, renderSettingsView } from './settings-view';
import { initEnvironmentSelector, renderEnvironmentSelector } from './environment-selector';
import { ENVIRONMENTS_SECTION_ID } from './environments-settings';
import { convertImportedDataToEnvironments } from '../shared/environments';
import { type OpenTabOption, renderRuleEditor } from './rule-editor';
import { initBreakpointView, redrawBreakpointView, setBreakpointViewVisible } from './breakpoint-view';
import { flushCollectionsAutoSave, initCollectionsView, redrawCollectionsView } from './collections-view';
import { initRecordingsView, redrawRecordingsView } from './recordings-view';
import { openImportReportDialog } from './import-report-dialog';
import { convertExternalImport, isXmlImportText, type ExternalImportFormat, type ExternalImportResult } from '../shared/importers';
import { convertOpenApiOperations, getOpenApiDocumentInfo, getOpenApiGroupName, isOpenApiDocument, parseYaml } from '../shared/importers';
import { openOpenApiImportDialog } from './openapi-import-dialog';
import { convertImportedDataToApiCollections, isApiCollectionsExport } from '../shared/api-collections';
import {
  closeInjectionEditor, initInjectionsView, isInjectionEditorOpen, redrawInjectionEditor, renderInjectionSection, saveInjectionDraftNow,
} from './injections-view';
import { convertImportedDataToInjection } from '../shared/injection-validation';
import type { RuleVersion } from '../shared/rule-history';
import { getLocalDayKey, type RuleUsage, type RuleUsageCount } from '../shared/rule-usage';
import { openRuleHistoryDialog, openRuleTrashDialog } from './rule-history-dialog';
import { createRuleUsageBadge } from './rule-usage-badge';
import { getCachedOptionalPermission, getOptionalPermissionStates, isRuleUsingScript, requestOptionalPermission } from '../shared/optional-permissions';
import { getScenarioUrlSuggestion } from '../shared/scenario-templates';
import { isScenarioGalleryPending, openScenarioGallery } from './scenario-gallery';
import { showWelcomeIfNotDismissed, type WelcomeActions } from './welcome-dialog';
import { initReleaseNotesBanner, renderReleaseNotesBanner } from './release-notes-banner';
import { initCommandPalette, openCommandPalette } from './command-palette';
import { setPanelViewNavigator } from './command-registry';
import { flushLibraryAutosave, initResponseLibraryView } from './response-library-view';
import { convertImportedDataToLibraryEntries, getLibraryEntryIdsUsedByRule, getResponseLibrary, updateResponseLibrary } from '../shared/response-library';
import { getRoutinesForExport, initRoutinesView, redrawRoutinesView, setRoutinesViewVisible } from './routines-view';
import { convertImportedDataToTestRoutine, remapRoutineImportedIds, updateTestRoutines } from '../shared/test-routines';
import { registerPanelCommands } from './panel-commands';
import { initCurlPasteShortcut, openCurlImportDialog } from './curl-import-dialog';
import { registerToolCommands } from './tool-commands';
import { trimCrudAndRateLimit } from '../shared/crud-rate-limit-validation';
import { renderRateLimitLogBadge } from './rate-limit-editor';
import { getDevtoolsInspectedTabId, initDevtoolsMode, isDevtoolsMode, isRuleShownInDevtools, renderDevtoolsRulesHelp } from './devtools-mode';
import { openGroupTestCodeExport, registerExportShareCommands, shareGroupByLink } from './export-share-actions';
import { openPendingSharedScenarioImport } from './scenario-share-dialog';

/** Formato do arquivo exportado (o identificador antigo continua, para importar exportações anteriores). */
const EXPORT_FORMAT = 'webhutt-rules';
const EXPORT_VERSION = 2;
const NO_GROUP_KEY = '';

type PanelView = 'rules' | 'listen' | 'log' | 'settings' | 'help' | 'collections' | 'sessions' | 'pauses' | 'personas' | 'timeTravel' | 'proxy' | 'recordings' | 'library' | 'routines' | 'pageTests' | 'chaos';

/** Colunas da tabela do log (guarda a chave, não o texto: o idioma pode mudar com o painel aberto). */
const LOG_COLUMN_KEYS: TranslationKey[] = [
  'log.time', 'log.rule', 'log.endpoint', 'log.status', 'log.tab', 'log.engine', 'log.action',
];

let rules: Rule[] = [];
let groups: RuleGroup[] = [];
let openTabs: OpenTabOption[] = [];
let selectedRuleId: string | undefined;
let draft: Rule | undefined;
let isDraftNew = false;
let isDraftDirty = false;
/** Ambiente ativo, para a prévia do editor trocar {{env.*}} como os motores. */
let activeEnvironment: Environment | undefined;
/** Quantas vezes cada regra agiu (número na lista e filtro "Nunca agiram"). */
let ruleUsage: RuleUsage = {};
/** Regras na lixeira (o atalho "Lixeira" no fim da lista só aparece com alguma). */
let trashedRuleCount = 0;

const editorContainer = () => getElementById('editor-container');

/** Espera entre a última tecla e a gravação do rascunho no storage.session. */
const DRAFT_SAVE_DELAY_MS = 400;
let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;

/** Espera entre a última alteração e o salvamento automático da regra. */
const AUTO_SAVE_DELAY_MS = 900;
let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
/** Regra gravada pelo salvamento automático, para o storage.onChanged não redesenhar o editor (e tirar o foco). */
let autoSavedRuleSignature: string | undefined;

/** A regra em edição mudou: marca como alterada, guarda o rascunho e agenda o salvamento automático. */
function markDraftDirty(): void {
  isDraftDirty = true;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    if (draft && isDraftDirty) void saveEditorDraft({ rule: cloneRule(draft), isNew: isDraftNew, savedAt: Date.now() });
  }, DRAFT_SAVE_DELAY_MS);
  scheduleDraftAutoSave();
}

/** Mesma regra, ignorando a hora de atualização (que o saveRule troca) e a ordem das chaves. */
function getRuleSignature(rule: Rule): string {
  return stringifyWithSortedKeys({ ...rule, updatedAt: 0 });
}

function setAutoSaveStatus(text: string, tone: 'ok' | 'warn' | 'muted'): void {
  const status = document.getElementById('autosave-status');
  if (!status) return;
  status.textContent = text;
  status.title = text; // o texto pode sair cortado no cabeçalho
  status.className = `small autosave-status ${tone === 'ok' ? 'status-ok' : tone === 'warn' ? 'status-warn' : 'muted'}`;
}

/**
 * O foco está num campo em que salvar no meio da digitação seria perigoso: o padrão da URL (um
 * padrão pela metade intercepta o que não devia) ou qualquer campo de uma regra nova (ela só
 * vira regra quando o usuário termina o campo).
 */
function isAutoSaveWaitingForBlur(): boolean {
  const focused = document.activeElement as HTMLElement | null;
  if (!focused || !editorContainer().contains(focused) || !focused.matches('input, textarea')) return false;
  return isDraftNew || !!focused.closest('.pm-intercept');
}

function scheduleDraftAutoSave(): void {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => void saveDraftAutomatically(), AUTO_SAVE_DELAY_MS);
}

/** Salva a regra em edição sem toast, se ela estiver válida. Não troca o objeto `draft` (o editor segue ligado a ele). */
async function saveDraftAutomatically(): Promise<void> {
  if (!draft || !isDraftDirty) return;
  if (isAutoSaveWaitingForBlur()) {
    setAutoSaveStatus(t('editor.autoSaveOnBlur'), 'muted');
    editorContainer().addEventListener('focusout', () => scheduleDraftAutoSave(), { once: true });
    return;
  }
  const rule = trimEmptyEntries(draft);
  const errors = getRuleValidationErrors(rule);
  if (errors.length > 0) {
    setAutoSaveStatus(t('editor.autoSaveBlocked', { error: errors[0] }), 'warn');
    return;
  }
  const savedDraft = draft;
  const wasNew = isDraftNew;
  autoSavedRuleSignature = getRuleSignature(rule);
  await saveRule(rule);
  if (draft !== savedDraft) return; // abriu outra regra enquanto salvava
  isDraftNew = false;
  selectedRuleId = rule.id;
  // Continuou digitando durante a gravação: o próximo salvamento automático leva o resto.
  if (getRuleSignature(trimEmptyEntries(draft)) === autoSavedRuleSignature) markDraftClean();
  if (wasNew) {
    history.replaceState(null, '', `?rule=${rule.id}`);
    renderEditor(); // regra nova virou regra salva: os botões mudam (Duplicar, Excluir)
    renderRuleList();
  }
  setAutoSaveStatus(t('editor.autoSaved', { time: formatTime(Date.now()) }), 'ok');
}

/** Sem alterações pendentes (salvou, descartou ou abriu outra regra): esquece o rascunho guardado. */
function markDraftClean(): void {
  isDraftDirty = false;
  clearTimeout(draftSaveTimer);
  void removeEditorDraft();
}

function cloneRule(rule: Rule): Rule {
  return structuredClone(rule);
}

async function getOpenTabs(): Promise<OpenTabOption[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => tab.id !== undefined && /^(https?|file):/i.test(tab.url ?? ''))
    .map((tab) => ({ id: tab.id!, title: tab.title ?? '', url: tab.url ?? '' }));
}

/** Regra com alteração pendente: salva se válida, senão pergunta. false = o usuário quis continuar nela. */
async function confirmDiscardChanges(): Promise<boolean> {
  if (!isDraftDirty || !draft) return true;
  // Alteração válida ainda não salva (dentro da espera do salvamento automático): salva e segue.
  const rule = trimEmptyEntries(draft);
  if (getRuleValidationErrors(rule).length === 0) {
    clearTimeout(autoSaveTimer);
    autoSavedRuleSignature = getRuleSignature(rule);
    void saveRule(rule);
    markDraftClean();
    return true;
  }
  return showConfirmDialog({
    title: t('dialog.discardTitle'), message: t('panel.confirmDiscard'), confirmLabel: t('dialog.discard'), tone: 'danger',
  });
}

/** Grupo da regra (vazio se não tem grupo ou se o grupo foi excluído). */
function getRuleGroupKey(rule: Rule): string {
  return rule.groupId && groups.some((g) => g.id === rule.groupId) ? rule.groupId : NO_GROUP_KEY;
}

// ───────────────────────────── grupos ─────────────────────────────

async function createGroupWithName(name: string): Promise<RuleGroup> {
  const group = createGroup(name);
  groups = await updateGroups((current) => [...current, group]);
  return group;
}

async function promptNewGroup(): Promise<void> {
  const name = await showPromptDialog({
    title: t('dialog.newGroupTitle'), label: t('panel.promptGroupName'), confirmLabel: t('dialog.createGroup'),
  });
  if (name) await createGroupWithName(name);
}

async function updateGroup(groupId: string, changes: Partial<RuleGroup>): Promise<void> {
  groups = await updateGroups((current) => current.map((g) => (g.id === groupId ? { ...g, ...changes } : g)));
}

async function renameGroup(group: RuleGroup): Promise<void> {
  const name = await showPromptDialog({
    title: t('dialog.renameGroupTitle'), label: t('panel.promptRenameGroup'), defaultValue: group.name, confirmLabel: t('dialog.rename'),
  });
  if (name && name !== group.name) await updateGroup(group.id, { name });
}

async function deleteGroup(group: RuleGroup): Promise<void> {
  const count = rules.filter((r) => r.groupId === group.id).length;
  const message = count
    ? t('panel.confirmDeleteGroupWithRules', { name: group.name, count })
    : t('panel.confirmDeleteGroup', { name: group.name });
  if (!await showConfirmDialog({ title: t('dialog.deleteGroupTitle'), message, confirmLabel: t('dialog.delete'), tone: 'danger' })) return;
  await removeGroup(group.id);
  if (draft?.groupId === group.id) draft.groupId = undefined;
}

/** Move um grupo para cima/baixo na lista (só visual; a prioridade é a ordem das regras). */
async function moveGroup(groupId: string, direction: -1 | 1): Promise<void> {
  groups = await updateGroups((current) => {
    const index = current.findIndex((g) => g.id === groupId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= current.length) return current;
    const reordered = [...current];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    return reordered;
  });
}

// ───────────────────────────── lista ─────────────────────────────

function renderScopeBadge(rule: Rule): HTMLElement {
  if (rule.scope.type === 'global') return createElement('span', { class: 'badge badge-global' }, t('badge.global'));
  if (rule.scope.type === 'domain') {
    const pattern = rule.scope.pattern;
    return createElement('span', { class: 'badge badge-domain mono', title: t('badge.domainTitle', { pattern }) }, pattern);
  }
  const scope = rule.scope;
  const isOpen = openTabs.some((tab) => tab.id === scope.tabId);
  return isOpen
    ? createElement('span', { class: 'badge badge-tab', title: scope.tabTitle ?? '' }, t('badge.tabNumber', { tabId: scope.tabId }))
    : createElement('span', { class: 'badge badge-orphan', title: scope.tabTitle ?? '' }, t('badge.tabClosed'));
}

/** Sobe/desce a regra em relação à vizinha do mesmo grupo (troca as posições na lista global). */
async function moveRule(ruleId: string, direction: -1 | 1): Promise<void> {
  await updateRules((current) => {
    const rule = current.find((r) => r.id === ruleId);
    if (!rule) return current;
    const sameGroup = current.filter((r) => getRuleGroupKey(r) === getRuleGroupKey(rule));
    const neighbor = sameGroup[sameGroup.indexOf(rule) + direction];
    if (!neighbor) return current;
    const reordered = [...current];
    const a = reordered.indexOf(rule);
    const b = reordered.indexOf(neighbor);
    [reordered[a], reordered[b]] = [reordered[b], reordered[a]];
    return reordered;
  });
}

async function toggleRuleFromList(ruleId: string, enabled: boolean): Promise<void> {
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule) return;
  await saveRule({ ...rule, enabled });
  if (draft?.id === ruleId && !isDraftDirty) draft.enabled = enabled;
}

// ───────────────────────────── arrastar regra para um grupo ─────────────────────────────

/** Tipo próprio no dataTransfer: só regras desta lista são aceitas como drop. */
const RULE_DRAG_TYPE = 'application/x-webhuttbr-rule';
/** Atributo dos elementos que aceitam a regra: o id do grupo, ou '' para "Sem grupo". */
const DROP_GROUP_ATTRIBUTE = 'data-drop-group';

/** Move a regra para o grupo (ou tira de grupo, com undefined) sem mudar a prioridade dela. */
async function moveRuleToGroup(ruleId: string, groupId: string | undefined): Promise<void> {
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule || getRuleGroupKey(rule) === (groupId ?? NO_GROUP_KEY)) return;
  // A regra aberta no editor recebe o grupo novo também: senão, salvar a edição desfaria a mudança.
  if (draft?.id === ruleId) draft.groupId = groupId;
  const target = groups.find((g) => g.id === groupId);
  if (target?.collapsed) await updateGroup(target.id, { collapsed: false });
  await updateRules((current) => current.map((r) => (r.id === ruleId ? { ...r, groupId, updatedAt: Date.now() } : r)));
  showToast(target ? t('panel.ruleMovedToGroup', { rule: rule.name, group: target.name }) : t('panel.ruleMovedOutOfGroup', { rule: rule.name }));
}

function clearDropHighlights(): void {
  document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
}

/** Destaca todas as partes do grupo de destino (cabeçalho, regras, área vazia). */
function highlightDropGroup(groupKey: string): void {
  document.querySelectorAll<HTMLElement>(`[${DROP_GROUP_ATTRIBUTE}]`).forEach((el) => {
    el.classList.toggle('drop-target', el.getAttribute(DROP_GROUP_ATTRIBUTE) === groupKey);
  });
}

/** Faz o elemento aceitar uma regra arrastada, movendo-a para o grupo indicado. */
function addRuleDropTarget<T extends HTMLElement>(element: T, groupKey: string): T {
  element.setAttribute(DROP_GROUP_ATTRIBUTE, groupKey);
  element.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes(RULE_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    highlightDropGroup(groupKey);
  });
  element.addEventListener('drop', (e) => {
    const ruleId = e.dataTransfer?.getData(RULE_DRAG_TYPE);
    clearDropHighlights();
    if (!ruleId) return;
    e.preventDefault();
    void moveRuleToGroup(ruleId, groupKey === NO_GROUP_KEY ? undefined : groupKey);
  });
  return element;
}

function makeRuleRowDraggable(row: HTMLElement, rule: Rule): void {
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData(RULE_DRAG_TYPE, rule.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
    document.body.classList.add('is-dragging-rule');
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    document.body.classList.remove('is-dragging-rule');
    clearDropHighlights();
  });
}

/** "GET,POST https://..." com cada método na cor dele (GET verde, POST âmbar...). */
function renderRuleMethodAndUrl(rule: Rule): HTMLElement {
  const methods = rule.match.methods.length ? rule.match.methods : ['*'];
  const methodSpans = methods.flatMap((method, index) => [
    index > 0 ? ',' : '',
    createElement('span', { class: `rule-method ${method === '*' ? 'method-options' : `method-${method.toLowerCase()}`}` }, method),
  ]);
  return createElement('div', { class: 'rule-url', title: rule.match.url }, ...methodSpans, ` ${truncateText(rule.match.url, 90)}`);
}

function renderRuleRow(rule: Rule, group: RuleGroup | undefined): HTMLElement {
  // Grupo desligado desliga a regra nos motores: o switch mostra o estado efetivo (desligado) e
  // fica travado até ligar o grupo, para a lista não parecer que a regra ainda está valendo.
  const isPausedByGroup = !!group && !group.enabled;
  const classes = [
    'rule-row',
    rule.id === selectedRuleId ? 'selected' : '',
    rule.enabled ? '' : 'disabled',
    group ? 'in-group' : '',
    group && !group.enabled ? 'group-off' : '',
  ].join(' ');
  const row = createElement('div', {
    class: classes, onclick: () => void selectRule(rule.id),
    'data-focus-key': `rule:${rule.id}`, 'aria-current': rule.id === selectedRuleId ? 'true' : undefined,
  },
    createElement('label', { class: 'switch switch-sm', onclick: (e: Event) => e.stopPropagation() },
      createElement('input', {
        type: 'checkbox', checked: rule.enabled && !isPausedByGroup, disabled: isPausedByGroup,
        title: isPausedByGroup ? t('panel.rulePausedByGroupTitle', { group: group.name }) : '',
        'aria-label': t('panel.ruleToggleAria', { name: rule.name }), 'data-focus-key': `rule-switch:${rule.id}`,
        onchange: (e: Event) => void toggleRuleFromList(rule.id, (e.target as HTMLInputElement).checked),
      }),
      createElement('span'),
    ),
    createElement('div', { class: 'rule-body' },
      createElement('div', { class: 'rule-title' }, rule.name),
      renderRuleMethodAndUrl(rule),
      createElement('div', { class: 'rule-badges' },
        renderScopeBadge(rule),
        rule.delayMs > 0 ? createElement('span', { class: 'badge badge-delay-ms' }, `${rule.delayMs}ms`) : null,
        isPausedByGroup && rule.enabled
          ? createElement('span', { class: 'badge badge-paused', title: t('panel.rulePausedByGroupTitle', { group: group.name }) }, t('panel.rulePausedByGroup'))
          : null,
        ...createRuleBehaviorBadges(rule),
        createRuleUsageBadge(ruleUsage[rule.id]),
        createAutoDisableBadge({ kind: 'rule', id: rule.id }),
      ),
    ),
    // Prioridade: aparece no hover da regra (ou no foco pelo teclado).
    createElement('div', { class: 'order-buttons', onclick: (e: Event) => e.stopPropagation() },
      createElement('button', { title: t('panel.priorityUp'), 'aria-label': t('panel.priorityUp'), 'data-focus-key': `rule-up:${rule.id}`, onclick: () => void moveRule(rule.id, -1) }, createIcon('chevron-up', { size: 11 })),
      createElement('button', { title: t('panel.priorityDown'), 'aria-label': t('panel.priorityDown'), 'data-focus-key': `rule-down:${rule.id}`, onclick: () => void moveRule(rule.id, 1) }, createIcon('chevron-down', { size: 11 })),
    ),
  );
  makeRuleRowDraggable(row, rule);
  return makeElementKeyboardClickable(row);
}

/**
 * Linha já desenhada de cada regra. A busca, o filtro e a seleção redesenham a lista inteira; com
 * 500 regras, recriar todas as linhas a cada tecla pesava. A linha é refeita quando a regra muda
 * (o storage devolve objetos novos), quando o grupo, a seleção ou as abas abertas mudam.
 */
const ruleRowCache = new WeakMap<Rule, {
  row: HTMLElement; group: RuleGroup | undefined; isSelected: boolean; tabs: OpenTabOption[];
  /** Contagem de uso (objeto novo a cada lote gravado) e o dia: na virada, "hoje" vira total. */
  usage: RuleUsageCount | undefined; usageDay: string;
}>();

function getRuleRow(rule: Rule, group: RuleGroup | undefined): HTMLElement {
  const isSelected = rule.id === selectedRuleId;
  const usage = ruleUsage[rule.id];
  const usageDay = getLocalDayKey(Date.now());
  const cached = ruleRowCache.get(rule);
  if (cached && cached.group === group && cached.isSelected === isSelected && cached.tabs === openTabs
    && cached.usage === usage && cached.usageDay === usageDay) return cached.row;
  const row = renderRuleRow(rule, group);
  ruleRowCache.set(rule, { row, group, isSelected, tabs: openTabs, usage, usageDay });
  return row;
}

// ───────────────────────────── menu "⋯" do grupo ─────────────────────────────

/** Grupo com o menu "⋯" aberto (sobrevive ao redesenho da lista). */
let openGroupMenuId: string | undefined;

/**
 * Elemento da lista que recebe o foco no próximo redesenho (`data-focus-key`): o 1º item do menu
 * ao abrir, o botão "⋯" ao fechar pelo teclado. Sem valor, o foco atual é mantido.
 */
let pendingRuleListFocusKey: string | undefined;

/** Fecha o menu "⋯" aberto (clique fora ou Esc). Com o foco no menu, ele volta para o botão "⋯". */
function closeGroupMenu(): void {
  if (openGroupMenuId === undefined) return;
  if (document.activeElement?.closest('.group-menu')) pendingRuleListFocusKey = `group-menu:${openGroupMenuId}`;
  openGroupMenuId = undefined;
  renderRuleList();
}

function openGroupVariablesEditor(group: RuleGroup): void {
  openGroupVariablesDialog(group, (variables) => void updateGroup(group.id, { variables: variables.length ? variables : undefined }));
}

/** Ações extras do grupo (ordem, renomear, variáveis, exportar, excluir), fora do cabeçalho. */
function renderGroupMenu(group: RuleGroup): HTMLElement {
  const runMenuAction = (action: () => void) => (e: Event) => {
    e.stopPropagation();
    openGroupMenuId = undefined;
    pendingRuleListFocusKey = `group-menu:${group.id}`;
    renderRuleList();
    action();
  };
  const variablesCount = group.variables?.length ?? 0;
  return createElement('div', {
    class: 'group-menu', role: 'menu', 'aria-label': t('panel.groupMoreActions'),
    onclick: (e: Event) => e.stopPropagation(),
    // Setas ↑/↓ andam pelos itens do menu; Esc fecha (listener do documento em initPanel).
    onkeydown: (e: Event) => moveFocusBetweenItems(e.currentTarget as HTMLElement, '[role="menuitem"]', e as KeyboardEvent),
  },
    createElement('button', {
      role: 'menuitem', 'data-focus-key': `group-menu-item:${group.id}`, onclick: runMenuAction(() => void moveGroup(group.id, -1)),
    }, createIcon('chevron-up'), t('panel.groupMoveUp')),
    createElement('button', { role: 'menuitem', onclick: runMenuAction(() => void moveGroup(group.id, 1)) }, createIcon('chevron-down'), t('panel.groupMoveDown')),
    createElement('button', { role: 'menuitem', onclick: runMenuAction(() => void renameGroup(group)) }, createIcon('pencil'), t('panel.groupRename')),
    createElement('button', {
      role: 'menuitem',
      title: variablesCount ? t('panel.groupVariablesCount', { count: variablesCount }) : t('panel.groupVariables'),
      onclick: runMenuAction(() => openGroupVariablesEditor(group)),
    }, createIcon('braces', { tone: 'ref' }), variablesCount ? `${t('panel.groupMenuVariables')} (${variablesCount})` : t('panel.groupMenuVariables')),
    createElement('button', {
      role: 'menuitem', 'data-action': 'group-auto-disable', title: t('autoDisable.buttonTitle'),
      onclick: runMenuAction(() => {
        const anchor = document.querySelector<HTMLElement>(`[data-focus-key="group-menu:${CSS.escape(group.id)}"]`);
        if (anchor) openAutoDisableMenu(anchor, { kind: 'group', id: group.id });
      }),
    }, createIcon('timer'), t('autoDisable.button')),
    createElement('button', { role: 'menuitem', title: t('panel.groupExport'), onclick: runMenuAction(() => void exportRules(group.id)) },
      createIcon('upload', { tone: 'outgoing' }), t('panel.groupMenuExport')),
    createElement('button', { role: 'menuitem', 'data-action': 'group-test-code', onclick: runMenuAction(() => openGroupTestCodeExport(group, rules)) },
      createIcon('code', { tone: 'outgoing' }), t('testCode.groupMenu')),
    createElement('button', { role: 'menuitem', 'data-action': 'group-share-link', onclick: runMenuAction(() => shareGroupByLink(group, rules)) },
      createIcon('share', { tone: 'outgoing' }), t('share.groupMenu')),
    createElement('hr'),
    createElement('button', { role: 'menuitem', class: 'is-danger', onclick: runMenuAction(() => void deleteGroup(group)) }, createIcon('trash'), t('panel.groupDelete')),
  );
}

function renderGroupHeader(group: RuleGroup, groupRules: Rule[]): HTMLElement {
  const activeCount = groupRules.filter((r) => r.enabled).length;
  const stop = (e: Event) => e.stopPropagation();
  const isMenuOpen = openGroupMenuId === group.id;
  const variablesCount = group.variables?.length ?? 0;
  const folderIcon = createIcon('folder', { tone: group.enabled ? 'ref' : 'shelf' });
  folderIcon.classList.add('group-folder');
  return createElement('div', {
    class: `group-header ${group.enabled ? '' : 'disabled'} ${isMenuOpen ? 'menu-open' : ''}`,
    onclick: () => void updateGroup(group.id, { collapsed: !group.collapsed }),
    title: t('panel.groupToggleCollapse'),
  },
    createElement('button', {
      class: 'caret', 'aria-label': t('panel.groupToggleCollapseNamed', { group: group.name }),
      'aria-expanded': String(!group.collapsed), 'data-focus-key': `group-caret:${group.id}`,
    },
      createIcon(group.collapsed ? 'chevron-right' : 'chevron-down', { size: 12 })),
    createElement('label', { class: 'switch', onclick: stop, title: t('panel.groupToggleEnabled') },
      createElement('input', {
        type: 'checkbox', checked: group.enabled,
        'aria-label': t('panel.groupToggleEnabled'), 'data-focus-key': `group-switch:${group.id}`,
        onchange: (e: Event) => void updateGroup(group.id, { enabled: (e.target as HTMLInputElement).checked }),
      }),
      createElement('span'),
    ),
    createElement('span', { class: 'group-name grow' }, folderIcon, createElement('span', { class: 'group-name-text' }, group.name),
      createAutoDisableBadge({ kind: 'group', id: group.id })),
    // Com variáveis definidas, o "{}" fica à vista (atalho para o diálogo).
    variablesCount > 0 && createElement('button', {
      class: 'icon-button has-value', title: t('panel.groupVariablesCount', { count: variablesCount }),
      onclick: (e: Event) => {
        stop(e);
        openGroupVariablesEditor(group);
      },
    }, createIcon('braces', { size: 12 })),
    createElement('span', { class: 'group-count', title: t('panel.groupActiveCount') }, `${activeCount}/${groupRules.length}`),
    createElement('button', {
      class: 'group-add', title: t('panel.groupNewRule'), 'aria-label': t('panel.groupNewRule'),
      onclick: (e: Event) => {
        stop(e);
        void startNewRule({ groupId: group.id });
      },
    }, '+'),
    createElement('button', {
      class: 'icon-button group-menu-button', title: t('panel.groupMoreActions'), 'aria-label': t('panel.groupMoreActions'),
      'aria-haspopup': 'menu', 'aria-expanded': String(isMenuOpen), 'data-focus-key': `group-menu:${group.id}`,
      onclick: (e: Event) => {
        stop(e);
        openGroupMenuId = isMenuOpen ? undefined : group.id;
        // Aberto, o foco vai para o 1º item (setas andam pelo menu); fechado, fica no "⋯".
        pendingRuleListFocusKey = isMenuOpen ? `group-menu:${group.id}` : `group-menu-item:${group.id}`;
        renderRuleList();
      },
    }, createIcon('ellipsis')),
    isMenuOpen && renderGroupMenu(group),
  );
}

function renderRuleList(): void {
  const list = getElementById('rule-list');
  const search = getElementById<HTMLInputElement>('rule-search').value.trim();
  const listFilter = getRuleListFilter();
  const isFiltering = !!search || listFilter !== 'all';

  // O filtro olha a regra como os motores a veem ("Só ativas" = regra e grupo ligados).
  const effectiveRules = applyGroupStateToRules(rules, groups);
  const visible = rules.filter((rule, index) =>
    isRuleMatchingListFilter(effectiveRules[index], listFilter, ruleUsage) && isRuleMatchingSearch(rule, search) && isRuleShownInDevtools(rule),
  );

  // O redesenho troca os elementos: o foco (teclado) volta para o equivalente na lista nova.
  const focusKey = pendingRuleListFocusKey ?? getFocusedElementKey(list);
  pendingRuleListFocusKey = undefined;
  list.replaceChildren();
  if (rules.length === 0 && groups.length === 0) {
    list.append(
      createElement('div', { class: 'empty' }, t('panel.noRulesYet'),
        createElement('div', { class: 'scenario-empty-cta' },
          createElement('button', { class: 'btn btn-primary', type: 'button', id: 'empty-open-scenarios', onclick: () => void openScenarioGalleryForTab() },
            createIcon('layout-template'), t('welcome.startWithScenario')))),
      renderInjectionSection(),
      renderRuleTrashLink(),
    );
    focusElementByKey(list, focusKey);
    return;
  }

  for (const group of groups) {
    const groupRules = visible.filter((r) => getRuleGroupKey(r) === group.id);
    if (isFiltering && groupRules.length === 0) continue;
    // Filtrando, mostra o conteúdo mesmo com o grupo recolhido (senão o resultado some).
    const isCollapsed = group.collapsed && !isFiltering;
    const header = renderGroupHeader(group, rules.filter((r) => getRuleGroupKey(r) === group.id));
    // O cartão inteiro recebe a regra arrastada; o cabeçalho só acende junto.
    header.setAttribute(DROP_GROUP_ATTRIBUTE, group.id);
    const card = createElement('div', { class: `group-card ${isCollapsed ? 'is-collapsed' : ''}` }, header);
    if (!isCollapsed) {
      card.append(createElement('div', { class: 'group-rules' },
        groupRules.length === 0 && createElement('div', { class: 'group-empty' }, t('panel.groupEmpty')),
        ...groupRules.map((rule) => getRuleRow(rule, group)),
      ));
    }
    list.append(addRuleDropTarget(card, group.id));
  }

  const ungrouped = visible.filter((r) => getRuleGroupKey(r) === NO_GROUP_KEY);
  // Com grupos, "Sem grupo" aparece sempre: é onde se solta a regra para tirá-la do grupo.
  const isUngroupedHeaderShown = groups.length > 0 && (ungrouped.length > 0 || !isFiltering);
  if (isUngroupedHeaderShown || ungrouped.length > 0) {
    const section = createElement('div', { class: 'ungrouped-section' });
    if (isUngroupedHeaderShown) {
      const header = createElement('div', { class: 'group-header group-header-ungrouped' },
        createElement('span', { class: 'group-name-text' }, t('panel.noGroup')),
        createElement('span', { class: 'group-count' }, String(ungrouped.length)),
      );
      header.setAttribute(DROP_GROUP_ATTRIBUTE, NO_GROUP_KEY);
      section.append(header);
      if (ungrouped.length === 0) {
        section.append(createElement('div', { class: 'group-empty drag-only-hint' }, t('panel.dropToUngroup')));
      }
    }
    section.append(...ungrouped.map((rule) => getRuleRow(rule, undefined)));
    list.append(addRuleDropTarget(section, NO_GROUP_KEY));
  }

  if (isFiltering && visible.length === 0) {
    list.append(createElement('div', { class: 'empty' }, t('panel.noRulesInFilter')));
  }
  // Injeções de JS/CSS: seção própria no fim da lista (injections-view.ts).
  list.append(renderInjectionSection(), renderRuleTrashLink());
  focusElementByKey(list, focusKey);
}

// ───────────────────────────── lixeira e histórico ─────────────────────────────

/** "Lixeira (N)" no fim da lista; some com a lixeira vazia. */
function renderRuleTrashLink(): HTMLElement | '' {
  if (trashedRuleCount === 0) return '';
  return createElement('button', {
    type: 'button', class: 'rule-trash-link', id: 'open-rule-trash',
    onclick: () => void openRuleTrashDialog((rule) => void getRules().then((list) => {
      rules = list;
      void selectRule(rule.id);
    })),
  }, createIcon('trash', { size: 12 }), t('trash.openList', { count: trashedRuleCount }));
}

async function refreshRuleTrashCount(): Promise<void> {
  trashedRuleCount = (await getRuleTrash()).length;
  renderRuleList();
}

async function refreshRuleUsage(): Promise<void> {
  ruleUsage = await getRuleUsage();
  renderRuleList();
}

/** Abre o histórico da regra aberta (salva antes uma alteração pendente válida). */
async function showDraftHistory(): Promise<void> {
  if (!draft || isDraftNew) return;
  if (isDraftDirty) {
    const rule = trimEmptyEntries(draft);
    if (getRuleValidationErrors(rule).length > 0) {
      const isDiscardConfirmed = await showConfirmDialog({
        title: t('dialog.discardTitle'), message: t('panel.confirmDiscard'), confirmLabel: t('dialog.discard'), tone: 'danger',
      });
      if (!isDiscardConfirmed) return;
    } else {
      // Espera gravar: a versão de antes desta alteração já aparece no histórico.
      clearTimeout(autoSaveTimer);
      autoSavedRuleSignature = getRuleSignature(rule);
      await saveRule(rule);
      markDraftClean();
    }
  }
  const ruleId = draft.id;
  // Alteração inválida descartada: compara com a regra salva, não com o rascunho.
  const current = isDraftDirty ? (await getRules()).find((rule) => rule.id === ruleId) : trimEmptyEntries(draft);
  if (current) await openRuleHistoryDialog(current, (version) => void restoreRuleVersion(version));
}

/** Volta a regra para a versão escolhida (a atual vai para o histórico, então dá para desfazer). */
async function restoreRuleVersion(version: RuleVersion): Promise<void> {
  if (!draft || draft.id !== version.rule.id) return;
  const restored = cloneRule(version.rule);
  clearTimeout(autoSaveTimer);
  await saveRule(restored, { isHistoryVersionForced: true });
  draft = restored;
  isDraftNew = false;
  markDraftClean();
  renderEditor();
  showToast(t('history.restored'));
}

// ───────────────────────────── aviso de regras arriscadas ─────────────────────────────

/** Liga/desliga geral (o aviso só aparece com a extensão ligada). */
let isExtensionEnabled = true;
/** Riscos que o usuário ocultou (só em memória): o aviso volta quando a lista mudar. */
let dismissedHazardsKey: string | undefined;
/** Quantos nomes de regra o aviso mostra antes do "+N". */
const MAX_HAZARD_NAMES = 4;

function getHazardsKey(hazards: RuleHazard[]): string {
  return hazards.map((h) => `${h.ruleId}:${h.kind}:${h.delayMs ?? ''}:${h.throttleKbps ?? ''}`).join('|');
}

function getCurrentRuleHazards(): RuleHazard[] {
  return isExtensionEnabled ? getRuleHazards(applyGroupStateToRules(rules, groups)) : [];
}

/** "2 regras com atraso alto, 1 com falha de rede". */
function getHazardSummaryText(hazards: RuleHazard[]): string {
  const delayCount = hazards.filter((h) => h.kind === 'highDelay').length;
  const failCount = hazards.filter((h) => h.kind === 'networkFailure').length;
  const parts: string[] = [];
  if (delayCount) parts.push(delayCount === 1 ? t('panel.hazardDelayOne') : t('panel.hazardDelayMany', { count: delayCount }));
  if (failCount && delayCount) parts.push(failCount === 1 ? t('panel.hazardFailOne') : t('panel.hazardFailMany', { count: failCount }));
  if (failCount && !delayCount) parts.push(failCount === 1 ? t('panel.hazardFailOnlyOne') : t('panel.hazardFailOnlyMany', { count: failCount }));
  const slowCount = hazards.filter((h) => h.kind === 'lowBandwidth').length;
  if (slowCount) parts.push(slowCount === 1 ? t('panel.hazardSlowOne') : t('panel.hazardSlowMany', { count: slowCount }));
  return parts.join(', ');
}

/** Redesenha a faixa de aviso (some sem riscos, com a extensão desligada ou se o usuário ocultou). */
function renderRuleHazardBanner(): void {
  const banner = getElementById('hazard-banner');
  const hazards = getCurrentRuleHazards();
  const key = getHazardsKey(hazards);
  if (hazards.length === 0 || key === dismissedHazardsKey) {
    banner.classList.add('hidden');
    banner.replaceChildren();
    return;
  }
  // Uma entrada por regra (a mesma regra pode ter atraso alto e falha de rede).
  const hazardsByRule = new Map<string, RuleHazard[]>();
  hazards.forEach((h) => hazardsByRule.set(h.ruleId, [...(hazardsByRule.get(h.ruleId) ?? []), h]));
  const ruleEntries = [...hazardsByRule.values()];
  const ruleLinks = ruleEntries.slice(0, MAX_HAZARD_NAMES).map((ruleHazards) => {
    const title = ruleHazards.map((h) => (h.kind === 'highDelay'
      ? t('panel.hazardDelayTitle', { delay: h.delayMs ?? 0 })
      : h.kind === 'lowBandwidth' ? t('panel.hazardSlowTitle', { kbps: h.throttleKbps ?? 0 }) : t('panel.hazardFailTitle'))).join(' · ');
    return createElement('button', {
      class: 'hazard-rule', type: 'button', title,
      onclick: async () => {
        if (await selectRule(ruleHazards[0].ruleId)) switchView('rules');
      },
    }, truncateText(ruleHazards[0].ruleName, 28));
  });
  const hiddenCount = ruleEntries.length - ruleLinks.length;
  banner.replaceChildren(
    createIcon('warning', { size: 14 }),
    createElement('span', { class: 'hazard-summary' }, `${getHazardSummaryText(hazards)}:`),
    createElement('span', { class: 'hazard-rules' },
      ...ruleLinks,
      hiddenCount > 0 && createElement('span', {}, t('panel.hazardMore', { count: hiddenCount })),
    ),
    createElement('button', {
      class: 'btn hazard-dismiss', type: 'button', title: t('panel.hazardDismissTitle'),
      onclick: () => {
        dismissedHazardsKey = key;
        renderRuleHazardBanner();
      },
    }, t('panel.hazardDismiss')),
  );
  banner.classList.remove('hidden');
}

// ───────────────────────────── barra lateral (áreas) e contadores ─────────────────────────────

/** Item da barra lateral de ícones que abre a área `view`. */
function getRailItem(view: PanelView): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`.app-rail .rail-item[data-view="${view}"]`);
}

/** Nome da área (tooltip do item da barra lateral sem contador). */
const VIEW_LABEL_KEYS: Record<PanelView, TranslationKey> = {
  rules: 'tab.rules', listen: 'tab.listen', collections: 'tab.collections', sessions: 'tab.sessions',
  log: 'tab.log', pauses: 'tab.pauses', settings: 'tab.settings', help: 'tab.help', personas: 'tab.personas', timeTravel: 'tab.timeTravel',
  proxy: 'tab.proxy',
  recordings: 'tab.recordings',
  library: 'tab.library',
  routines: 'tab.routines',
  pageTests: 'tab.pageTests',
  chaos: 'tab.chaos',
};

/** Pílula com o total no item da barra lateral (some com 0). Vai em data-count: o CSS desenha. */
function setViewTabCount(view: PanelView, count: number, titleKey: TranslationKey): void {
  const button = getRailItem(view);
  if (!button) return;
  if (count > 0) {
    button.dataset.count = count > 999 ? '999+' : String(count);
    button.title = t(titleKey, { count });
  } else {
    delete button.dataset.count;
    button.title = t(VIEW_LABEL_KEYS[view]);
  }
}

let listenExchangeCount = 0;
let listenAssertionFailureCount = 0;

function setListenTabCount(count: number): void {
  listenExchangeCount = count;
  setViewTabCount('listen', count, 'panel.tabCountListen');
  setListenTabAssertionFailures(listenAssertionFailureCount);
}

/** ✕N vermelho no item Escuta: requisições com asserção falhando (o CSS desenha). */
function setListenTabAssertionFailures(count: number): void {
  listenAssertionFailureCount = count;
  const button = getRailItem('listen');
  if (!button) return;
  if (count > 0 && listenExchangeCount > 0) {
    button.dataset.failures = count > 999 ? '999+' : String(count);
    button.title = t('panel.tabCountListenFailures', { count: listenExchangeCount, failures: count });
  } else {
    delete button.dataset.failures;
  }
}

/** Ponto verde pulsando no item Escuta enquanto a gravação está ligada (o CSS troca o ícone). */
function setListenTabRecording(isRecording: boolean): void {
  getRailItem('listen')?.classList.toggle('is-recording', isRecording);
}

/** Entradas no log desta sessão (contador do Log e "respostas alteradas" da barra de status). */
let hitLogCount = 0;

async function refreshLogTabCount(): Promise<void> {
  hitLogCount = (await getHitLog()).length;
  setViewTabCount('log', hitLogCount, 'panel.tabCountLog');
  renderStatusBar();
}

// ───────────────────────────── barra de status (rodapé) ─────────────────────────────

/** Requisições pausadas agora por breakpoint (vem do breakpoint-view.ts). */
let pausedRequestCount = 0;
/** Abas com viagem no tempo ligada (vem do time-travel-view.ts); 0 = o item nem aparece. */
let timeTravelTabCount = 0;
/** Proxy ativo (nome do perfil ou "por regras", vem do proxy-view.ts); undefined = o item nem aparece. */
let activeProxyLabel: string | undefined;
/** Modo caos ligado (vem do chaos-view.ts): chamadas alteradas desde que ligou; undefined = desligado. */
let chaosStatus: { total: number } | undefined;

/**
 * Rodapé: regras ativas, regras no motor CDP, pausas e respostas alteradas nesta sessão. Os itens
 * de pausas e respostas abrem a área correspondente. O crédito e a versão ficam à direita (#made-by).
 */
function renderStatusBar(): void {
  const container = document.getElementById('status-bar-items');
  if (!container) return;
  const activeRules = isExtensionEnabled ? applyGroupStateToRules(rules, groups).filter((rule) => rule.enabled) : [];
  const cdpRuleCount = activeRules.filter((rule) => rule.engine === 'cdp').length;
  const item = (className: string, ...children: Array<Node | string>) =>
    createElement('span', { class: `status-bar-item ${className}` }, ...children);
  const linkItem = (className: string, view: PanelView, text: string) => createElement('button', {
    type: 'button', class: `status-bar-item status-bar-link ${className}`, onclick: () => switchView(view),
  }, text);
  container.replaceChildren(
    isExtensionEnabled
      ? item('status-bar-active', createElement('span', { class: 'status-bar-dot', 'aria-hidden': 'true' }),
        t('statusBar.activeRules', { count: activeRules.length }))
      : item('status-bar-off', createElement('span', { class: 'status-bar-dot', 'aria-hidden': 'true' }), t('panel.extensionOff')),
    item('status-bar-cdp', cdpRuleCount > 0 ? t('statusBar.cdpRules', { count: cdpRuleCount }) : t('statusBar.cdpOff')),
    pausedRequestCount > 0 ? linkItem('status-bar-paused', 'pauses', t('statusBar.paused', { count: pausedRequestCount })) : '',
    linkItem('status-bar-hits', 'log', t('statusBar.changedResponses', { count: hitLogCount })),
    timeTravelTabCount > 0 ? linkItem('status-bar-time-travel', 'timeTravel', t('timeTravel.statusActive', { count: timeTravelTabCount })) : '',
    activeProxyLabel ? linkItem('status-bar-proxy', 'proxy', t('proxy.statusActive', { name: activeProxyLabel })) : '',
    chaosStatus ? linkItem('status-bar-chaos', 'chaos', t('chaos.statusBar', { count: chaosStatus.total })) : '',
  );
}

// ───────────────────────────── editor ─────────────────────────────

function renderEmptyEditor(): void {
  editorContainer().replaceChildren(
    createElement('div', { class: 'empty' },
      createElement('p', {}, t('panel.emptyEditor')),
      createElement('p', { class: 'small' },
        t('panel.emptyEditorTip')),
    ),
  );
}

function renderEditor(): void {
  if (!draft && isInjectionEditorOpen()) {
    redrawInjectionEditor();
    return;
  }
  if (!draft) {
    renderEmptyEditor();
    return;
  }
  renderRuleEditor(editorContainer(), {
    draft,
    isNew: isDraftNew,
    openTabs,
    groups,
    onCreateGroup: createGroupWithName,
    onDraftChanged: markDraftDirty,
    onSave: () => void saveDraft(),
    onDelete: () => void deleteDraft(),
    onDuplicate: () => void duplicateDraft(),
    onShowHistory: () => void showDraftHistory(),
    attachRuntimeVariables: (rule) => attachGraphqlSchemasToRules(applyGroupStateToRules([rule], groups, activeEnvironment), getCachedGraphqlSchemas())[0],
    priority: isDraftNew ? undefined : rules.findIndex((rule) => rule.id === draft!.id) + 1 || undefined,
  });
}

/** Abre a regra no editor. Retorna false se o usuário não quis descartar a edição atual. */
async function selectRule(ruleId: string): Promise<boolean> {
  if (ruleId === selectedRuleId) return true;
  if (!await confirmDiscardChanges() || !await closeInjectionEditor()) return false;
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule) return false;
  selectedRuleId = ruleId;
  draft = cloneRule(rule);
  isDraftNew = false;
  markDraftClean();
  history.replaceState(null, '', `?rule=${ruleId}`);
  renderRuleList();
  renderEditor();
  return true;
}

/** Abre o editor com uma regra nova. Retorna false se o usuário não quis descartar a edição atual. */
async function startNewRule(partial: Partial<Rule> = {}): Promise<boolean> {
  if (!await confirmDiscardChanges() || !await closeInjectionEditor()) return false;
  draft = createEmptyRule({ name: t('rule.defaultName'), ...partial });
  selectedRuleId = undefined;
  isDraftNew = true;
  markDraftClean();
  history.replaceState(null, '', location.pathname);
  renderRuleList();
  renderEditor();
  return true;
}

function removeBlankJsonOperations(body: BodyAction): void {
  if (body.type === 'jsonPatch') body.operations = body.operations.filter((op) => op.path.trim());
}

/** Mock de GraphQL: tira os valores fixos sem caminho (e a lista, se ficar vazia). */
function removeBlankGraphqlOverrides(body: BodyAction): void {
  if (body.type !== 'graphqlSchema' || !body.overrides) return;
  body.overrides = body.overrides.filter((o) => o.path.trim()).map((o) => ({ path: o.path.trim(), value: o.value }));
  if (!body.overrides.length) delete body.overrides;
}

/** Tira linhas em branco e campos que não valem no modo escolhido antes de salvar. */
function trimEmptyEntries(rule: Rule): Rule {
  const cleaned = cloneRule(rule);
  cleaned.name = cleaned.name.trim();
  cleaned.match.url = cleaned.match.url.trim();
  if (cleaned.scope.type === 'domain') cleaned.scope = { type: 'domain', pattern: normalizeDomainPattern(cleaned.scope.pattern) };
  cleaned.response.headers = cleaned.response.headers
    .map((h) => ({ name: h.name.trim(), value: h.value }))
    .filter((h) => h.name);
  removeBlankJsonOperations(cleaned.response.body);
  removeBlankGraphqlOverrides(cleaned.response.body);
  for (const key of ['requestHeaders', 'queryParams'] as const) {
    const conditions = cleaned.match[key]?.map((c) => ({ name: c.name.trim(), value: c.value })).filter((c) => c.name);
    if (conditions?.length) cleaned.match[key] = conditions;
    else delete cleaned.match[key];
  }
  const setCookies = cleaned.response.setCookies?.map((c) => ({ ...c, name: c.name.trim() })).filter((c) => c.name);
  if (setCookies?.length) cleaned.response.setCookies = setCookies;
  else delete cleaned.response.setCookies;
  if (cleaned.request) {
    const cookies = cleaned.request.cookies?.filter((op) => op.name.trim());
    if (cookies?.length) cleaned.request.cookies = cookies;
    else delete cleaned.request.cookies;
    if (cleaned.request.userAgent?.trim()) cleaned.request.userAgent = cleaned.request.userAgent.trim();
    else delete cleaned.request.userAgent;
  }
  if (cleaned.mode !== 'modify' || !cleaned.response.whenStatus?.trim()) delete cleaned.response.whenStatus;
  else cleaned.response.whenStatus = cleaned.response.whenStatus.trim();
  if (cleaned.sequence?.steps.length) {
    cleaned.sequence.steps.forEach((step) => {
      removeBlankJsonOperations(step.body);
      removeBlankGraphqlOverrides(step.body);
    });
  }
  else delete cleaned.sequence;
  if ((cleaned.mode !== 'modify' && cleaned.mode !== 'mock') || !cleaned.response.throttleKbps) delete cleaned.response.throttleKbps;
  if (!cleaned.breakpoint?.onRequest && !cleaned.breakpoint?.onResponse) delete cleaned.breakpoint;
  if (cleaned.mode !== 'stream') {
    delete cleaned.stream;
  } else {
    // WebSocket/SSE não tem sequência; nome de evento só existe no SSE.
    delete cleaned.sequence;
    const stream = cleaned.stream;
    if (stream) {
      stream.messages = stream.messages.map(({ event, ...message }) =>
        (stream.protocol === 'sse' && event?.trim() ? { ...message, event: event.trim() } : message));
      if (stream.loop) delete stream.closeAfter;
      if (stream.incoming) removeBlankJsonOperations(stream.incoming);
      if (stream.incoming?.type === 'none') delete stream.incoming;
    }
  }
  delete cleaned.groupVariables;
  delete cleaned.environmentVariables;
  delete cleaned.graphqlSchemas;
  trimCrudAndRateLimit(cleaned);
  return cleaned;
}

async function saveDraft(): Promise<void> {
  if (!draft) return;
  // Código JS sem a permissão opcional: o clique em Salvar é o gesto para pedi-la (antes de qualquer
  // await). A regra salva de qualquer jeito; sem a permissão, só o código não roda.
  if (isRuleUsingScript(draft) && getCachedOptionalPermission('offscreen') === false) void requestOptionalPermission('offscreen');
  const rule = trimEmptyEntries(draft);
  const errors = getRuleValidationErrors(rule);
  if (errors.length > 0) {
    showToast(errors.join(' '), 'error');
    return;
  }
  clearTimeout(autoSaveTimer);
  await saveRule(rule);
  draft = rule;
  selectedRuleId = rule.id;
  isDraftNew = false;
  markDraftClean();
  history.replaceState(null, '', `?rule=${rule.id}`);
  const group = groups.find((g) => g.id === rule.groupId);
  showToast(group && !group.enabled ? t('panel.ruleSavedGroupOff', { group: group.name }) : t('panel.ruleSaved'));
  renderEditor();
}

/** Exclui a regra aberta: vai para a lixeira (7 dias), com "Desfazer" no toast. */
async function deleteDraft(): Promise<void> {
  if (!draft) return;
  const { id, name } = draft;
  clearTimeout(autoSaveTimer);
  await moveRuleToTrash(id);
  draft = undefined;
  selectedRuleId = undefined;
  markDraftClean();
  history.replaceState(null, '', location.pathname);
  renderEditor();
  showToastWithAction(t('trash.deletedToast', { name }), {
    label: t('trash.undo'),
    onClick: () => void (async () => {
      if (!(await restoreRuleFromTrash(id))) return;
      rules = await getRules();
      await selectRule(id);
    })(),
  });
}

/** Uma injeção vai ocupar o editor: fecha a regra aberta (salva ou pergunta). false = ficou na regra. */
async function closeRuleEditor(): Promise<boolean> {
  if (!await confirmDiscardChanges()) return false;
  clearTimeout(autoSaveTimer);
  draft = undefined;
  selectedRuleId = undefined;
  isDraftNew = false;
  markDraftClean();
  renderRuleList();
  return true;
}

async function duplicateDraft(): Promise<void> {
  if (!draft || !await confirmDiscardChanges() || !draft) return;
  const copy = cloneRule(draft);
  isDraftDirty = false;
  if (!await startNewRule({ ...copy, id: createRuleId(), name: t('panel.copyName', { name: copy.name }), createdAt: Date.now() })) return;
  markDraftDirty();
}

// ───────────────────────────── log ─────────────────────────────

/** Entradas do log abertas (comparação visível), pela hora + regra. */
const expandedLogEntries = new Set<string>();

function getLogEntryKey(hit: HitLogEntry): string {
  return `${hit.at}|${hit.ruleId}|${hit.url}`;
}

function formatJsonForDiff(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** Texto do Log como aparece na tela: mascarado com a Máscara LGPD ligada. */
function getDisplayedLogText(text: string): string {
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(text) : text;
}

/** A máscara trocaria algo nesta entrada (URL, redirecionamento ou bodies)? */
function isHitMasked(hit: HitLogEntry): boolean {
  if (!isSensitiveDataMaskEnabled()) return false;
  return [hit.url, hit.change?.redirectedTo, hit.change?.originalBody, hit.change?.finalBody]
    .some((text) => text !== undefined && maskSensitiveText(text) !== text);
}

/**
 * Antes × depois de uma entrada: status, redirecionamento e os bodies linha a linha. O diff é
 * feito no original e cada linha é mascarada depois (mascarar antes quebraria o JSON formatado).
 */
function renderHitChange(change: HitChange, finalStatus: number): HTMLElement {
  const parts: HTMLElement[] = [];
  if (change.scriptError) {
    parts.push(createElement('div', { class: 'status-error small log-script-error' }, t('log.scriptError', { error: change.scriptError })));
  }
  if (change.originalStatus !== undefined && change.originalStatus !== finalStatus) {
    parts.push(createElement('div', { class: 'small' }, t('log.statusChanged', { from: change.originalStatus, to: finalStatus })));
  }
  if (change.redirectedTo) {
    parts.push(createElement('div', { class: 'small mono', style: 'word-break: break-all' }, t('log.redirectedTo', { url: getDisplayedLogText(change.redirectedTo) })));
  }
  if (change.finalBody !== undefined) {
    const lines = change.originalBody === undefined
      ? formatJsonForDiff(change.finalBody).split('\n').map((text) => ({ kind: 'added' as const, text }))
      : diffLines(formatJsonForDiff(change.originalBody), formatJsonForDiff(change.finalBody));
    const hasChanges = lines.some((line) => line.kind !== 'same');
    parts.push(
      createElement('div', { class: 'muted small' }, change.originalBody === undefined ? t('log.mockBody') : hasChanges ? t('log.bodyDiff') : t('log.bodyUnchanged')),
      createElement('pre', { class: 'code diff' },
        ...lines.map((line) => createElement('div', { class: `diff-${line.kind}` },
          `${line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}${getDisplayedLogText(line.text)}`))),
    );
  } else if (change.originalStatus !== undefined) {
    parts.push(createElement('div', { class: 'muted small' }, t('log.bodyNotChanged')));
  }
  if (change.isTruncated) parts.push(createElement('div', { class: 'status-warn small' }, t('log.bodyTruncated', { limit: HIT_BODY_LIMIT })));
  if (parts.length === 0) parts.push(createElement('div', { class: 'muted small' }, t('log.noDetails')));
  return createElement('div', { class: 'stack log-change' }, ...parts);
}

/** Abre/fecha o antes × depois de uma entrada do log. */
function toggleLogEntryChange(key: string): void {
  if (expandedLogEntries.has(key)) expandedLogEntries.delete(key);
  else expandedLogEntries.add(key);
  void renderLog();
}

/** Status final, com o original antes quando a regra trocou ("200 → 503"). */
function renderLogStatusCell(hit: HitLogEntry): HTMLElement {
  const statusClass = hit.status === 0 || hit.status >= 500 ? 'status-error' : hit.status >= 400 ? 'status-warn' : 'status-ok';
  return createElement('td', { class: `log-status ${statusClass}` },
    hit.change?.originalStatus !== undefined && hit.change.originalStatus !== hit.status
      ? `${hit.change.originalStatus} → ${hit.status}`
      : String(hit.status),
    renderRateLimitLogBadge(hit));
}

async function renderLog(): Promise<void> {
  const container = getElementById('log-table');
  const hits = (await getHitLog()).slice().reverse();
  if (hits.length === 0) {
    container.replaceChildren(createElement('div', { class: 'log-card' }, createElement('div', { class: 'empty' }, t('panel.logEmpty'))));
    return;
  }
  const rows = hits.flatMap((hit) => {
    const key = getLogEntryKey(hit);
    const isExpanded = expandedLogEntries.has(key);
    const row = createElement('tr', {
      class: `log-row ${hit.change ? 'has-change' : ''} ${isExpanded ? 'selected' : ''}`,
      title: hit.change ? t('log.expandTitle') : '',
      onclick: () => {
        if (hit.change) toggleLogEntryChange(key);
      },
    },
      createElement('td', { class: 'log-time' },
        hit.change ? createIcon(isExpanded ? 'chevron-down' : 'chevron-right', { size: 11 }) : createElement('span', { class: 'log-caret-space' }),
        ` ${formatTime(hit.at)}`),
      getChaosKindFromRuleId(hit.ruleId) ? createElement('td', { class: 'log-rule' },
        createElement('span', { class: 'badge badge-chaos' }, t('chaos.logBadge')),
        ` ${t(CHAOS_KIND_LABEL_KEYS[getChaosKindFromRuleId(hit.ruleId)!])}`,
      ) : createElement('td', { class: 'log-rule' },
        createElement('a', { href: `?rule=${hit.ruleId}`, onclick: (e: Event) => {
          e.preventDefault();
          e.stopPropagation();
          switchView('rules');
          void selectRule(hit.ruleId);
        } }, hit.ruleName),
      ),
      createElement('td', { class: 'log-endpoint' },
        createElement('span', { class: `rule-method method-${hit.method.toLowerCase()}` }, hit.method),
        ` ${getDisplayedLogText(hit.url)}`),
      renderLogStatusCell(hit),
      createElement('td', { class: 'log-tab' }, `#${hit.tabId}`),
      createElement('td', { class: 'log-engine' }, createElement('span', { class: `badge ${hit.engine === 'cdp' ? 'badge-cdp' : ''}` }, hit.engine)),
      createElement('td', { class: 'log-action-cell' },
        hit.change && createElement('button', {
          class: 'log-action', type: 'button',
          onclick: (e: Event) => {
            e.stopPropagation();
            toggleLogEntryChange(key);
          },
        }, t(isExpanded ? 'log.hideDiff' : 'log.inspectDiff')),
      ),
    );
    if (!isExpanded || !hit.change) return [row];
    return [row, createElement('tr', { class: 'log-detail' },
      createElement('td', { colspan: LOG_COLUMN_KEYS.length }, renderHitChange(hit.change, hit.status)))];
  });
  container.replaceChildren(
    ...(hits.some(isHitMasked) ? [createElement('div', { class: 'masked-notice-bar' }, createMaskedDataNotice())] : []),
    createElement('div', { class: 'log-card' }, createElement('div', { class: 'log-card-scroll' },
      createElement('table', { class: 'log' },
        createElement('thead', {}, createElement('tr', {},
          ...LOG_COLUMN_KEYS.map((key) => createElement('th', {}, t(key))),
        )),
        createElement('tbody', {}, ...rows),
      ),
    )),
  );
}

/** Baixa as entradas do log da sessão (formato webhuttbr-hit-log). */
async function exportHitLog(): Promise<void> {
  const entries = await getHitLog();
  if (entries.length === 0) {
    showToast(t('log.exportEmpty'), 'error');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  downloadJsonFile(buildHitLogExport(entries), `webhuttbr-log-${stamp}.json`);
  showToast(t('log.exportDone', { count: entries.length }));
}

function switchView(view: PanelView): void {
  // Barra lateral: a área aberta fica marcada (aria-current) e é a única no Tab (as setas andam pelas outras).
  document.querySelectorAll<HTMLButtonElement>('.app-rail .rail-item').forEach((b) => {
    const isCurrent = b.dataset.view === view;
    b.classList.toggle('active', isCurrent);
    if (isCurrent) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
    b.tabIndex = isCurrent ? 0 : -1;
  });
  getElementById('rules-view').classList.toggle('hidden', view !== 'rules');
  getElementById('listen-view').classList.toggle('hidden', view !== 'listen');
  getElementById('log-view').classList.toggle('hidden', view !== 'log');
  getElementById('settings-view').classList.toggle('hidden', view !== 'settings');
  getElementById('help-view').classList.toggle('hidden', view !== 'help');
  getElementById('pauses-view').classList.toggle('hidden', view !== 'pauses');
  setBreakpointViewVisible(view === 'pauses');
  getElementById('sessions-view').classList.toggle('hidden', view !== 'sessions');
  setSessionsViewVisible(view === 'sessions');
  getElementById('personas-view').classList.toggle('hidden', view !== 'personas');
  setPersonasViewVisible(view === 'personas');
  getElementById('collections-view').classList.toggle('hidden', view !== 'collections');
  if (view !== 'collections') flushCollectionsAutoSave();
  getElementById('time-travel-view').classList.toggle('hidden', view !== 'timeTravel');
  getElementById('proxy-view').classList.toggle('hidden', view !== 'proxy');
  getElementById('recordings-view').classList.toggle('hidden', view !== 'recordings');
  getElementById('library-view').classList.toggle('hidden', view !== 'library');
  if (view !== 'library') flushLibraryAutosave();
  getElementById('routines-view').classList.toggle('hidden', view !== 'routines');
  setRoutinesViewVisible(view === 'routines');
  getElementById('page-tests-view').classList.toggle('hidden', view !== 'pageTests');
  getElementById('chaos-view').classList.toggle('hidden', view !== 'chaos');
  if (view === 'log') void renderLog();
  const params = new URLSearchParams(location.search);
  if (view === 'rules') params.delete('view');
  else params.set('view', view);
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
}

// ───────────────────────────── exportar / importar ─────────────────────────────

/** Nome de arquivo sem caracteres que os sistemas recusam. */
function toFileNamePart(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'grupo';
}

/**
 * Todas as regras, grupos e ambientes (sem o ativo), ou só um grupo e as regras dele (mesmo
 * formato: importa igual). A exportação de um grupo não leva ambientes: importá-la várias
 * vezes duplicaria os ambientes de quem recebe.
 */
async function exportRules(groupId?: string): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  const group = groupId ? groups.find((g) => g.id === groupId) : undefined;
  const exportedGroups = group ? [group] : groups;
  const groupRules = group ? rules.filter((r) => r.groupId === group.id) : rules;
  // Máscara LGPD: só o cURL guardado (credenciais de outro site) sai mascarado; a regra em si não muda.
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  const exportedRules = isMaskEnabled ? groupRules.map(maskRuleCurl) : groupRules;
  const environments = group ? undefined : await getEnvironments();
  const allInjections = await getInjections();
  const injections = group ? allInjections.filter((injection) => injection.groupId === group.id) : allInjections;
  // Asserções da escuta não têm grupo: vão só na exportação geral (como os ambientes).
  const assertions = group ? undefined : await getTrafficAssertions();
  // Roteiros de teste (QA) também só na exportação geral; o histórico de execuções fica.
  const testRoutines = group ? undefined : await getRoutinesForExport();
  // Schemas do mock de GraphQL: só os que as regras exportadas usam.
  const usedSchemaIds = new Set(groupRules.flatMap(getGraphqlSchemaIdsUsedByRule));
  const graphqlSchemas = getCachedGraphqlSchemas().filter((schema) => usedSchemaIds.has(schema.id));
  // Biblioteca de respostas: a geral leva toda; a de um grupo, só as usadas por referência.
  const usedLibraryIds = new Set(groupRules.flatMap(getLibraryEntryIdsUsedByRule));
  const responseLibrary = (await getResponseLibrary()).filter((entry) => !group || usedLibraryIds.has(entry.id));
  const data = {
    format: EXPORT_FORMAT, version: EXPORT_VERSION, exportedAt: new Date().toISOString(), groups: exportedGroups, rules: exportedRules,
    ...(environments?.length ? { environments } : {}),
    ...(injections.length ? { injections } : {}),
    ...(assertions?.length ? { assertions } : {}),
    ...(graphqlSchemas.length ? { graphqlSchemas } : {}),
    ...(responseLibrary.length ? { responseLibrary } : {}),
    ...(testRoutines?.length ? { testRoutines } : {}),
  };
  downloadJsonFile(data, group ? `webhuttbr-grupo-${toFileNamePart(group.name)}-${date}.json` : `webhuttbr-regras-${date}.json`);
  const maskedSuffix = isMaskEnabled && exportedRules.some((rule) => rule.curl) ? getMaskedToastSuffix() : '';
  if (group) showToast(t('panel.groupExported', { group: group.name, count: exportedRules.length }) + maskedSuffix);
  else if (maskedSuffix) showToast(t('privacy.rulesExportedMasked'));
}

/**
 * Importa adicionando ao fim, com ids novos (grupos incluídos). Regras de aba chegam
 * desvinculadas: o id da aba não vale em outra sessão/navegador.
 */
async function importRulesFromFile(file: File): Promise<void> {
  try {
    const text = await file.text();
    // Charles exporta XML: reconhece antes do JSON.parse, que falharia.
    if (isXmlImportText(text)) {
      const result = convertExternalImport(text, undefined, { getGroupName: (app) => t('panel.importGroupName', { app, file: file.name }) });
      if (!result) throw new Error(t('panel.importNotExport'));
      await importExternalResult(result);
      return;
    }
    const data = parseJsonOrYamlText(text, file.name) as {
      format?: string; rules?: unknown; groups?: RuleGroup[]; environments?: unknown; injections?: unknown; graphqlSchemas?: unknown;
      assertions?: unknown; responseLibrary?: unknown; testRoutines?: unknown;
    };
    if (isHarFile(data)) {
      await importHarFile(data, file.name);
      return;
    }
    if (isApiCollectionsExport(data)) {
      await importApiCollectionsExport(data);
      return;
    }
    if (isOpenApiDocument(data)) {
      await importOpenApiDocument(data);
      return;
    }
    if (data.format !== EXPORT_FORMAT) {
      const result = convertExternalImport(text, data, { getGroupName: (app) => t('panel.importGroupName', { app, file: file.name }) });
      if (result) {
        await importExternalResult(result);
        return;
      }
    }
    if (data.format !== EXPORT_FORMAT || !Array.isArray(data.rules)) {
      throw new Error(t('panel.importNotExport'));
    }
    const dataRules: unknown[] = data.rules;
    const groupIdMap = new Map<string, string>();
    const validGroups = (Array.isArray(data.groups) ? data.groups : [])
      .filter((g) => typeof g?.id === 'string' && typeof g?.name === 'string');
    const importedGroups = validGroups.map((group) => {
      const variables = Array.isArray(group.variables)
        ? group.variables.filter((v) => typeof v?.name === 'string' && typeof v?.value === 'string' && v.name.trim())
          .map((v) => ({ name: v.name.trim(), value: v.value }))
        : [];
      const newGroup: RuleGroup = {
        ...createGroup(group.name), enabled: group.enabled !== false, collapsed: group.collapsed === true,
        ...(variables.length ? { variables } : {}),
      };
      groupIdMap.set(group.id, newGroup.id);
      return newGroup;
    });
    // Cada regra é conferida campo a campo: uma regra malformada quebraria o fetch dos sites.
    const importedRules: Rule[] = [];
    for (const data of dataRules) {
      const rule = convertImportedDataToRule(data);
      if (rule) importedRules.push({ ...rule, groupId: rule.groupId ? groupIdMap.get(rule.groupId) : undefined });
    }
    // Injeções (JS/CSS) também conferidas campo a campo; entram com ids novos e o grupo remapeado.
    const dataInjections: unknown[] = Array.isArray(data.injections) ? data.injections : [];
    const importedInjections = dataInjections.flatMap((item) => {
      const injection = convertImportedDataToInjection(item);
      if (!injection) return [];
      const groupId = injection.groupId ? groupIdMap.get(injection.groupId) : undefined;
      const { groupId: _originalGroupId, ...rest } = injection;
      return [groupId ? { ...rest, groupId } : rest];
    });
    // Asserções da escuta: conferidas campo a campo, entram no fim com ids novos.
    const dataAssertions: unknown[] = Array.isArray(data.assertions) ? data.assertions : [];
    const assertionIdMap = new Map<string, string>();
    const importedAssertions = dataAssertions.flatMap((item) => {
      const assertion = convertImportedDataToTrafficAssertion(item);
      const originalId = (item as { id?: unknown } | null)?.id;
      if (assertion && typeof originalId === 'string') assertionIdMap.set(originalId, assertion.id);
      return assertion ?? [];
    });
    // Roteiros de teste: conferidos campo a campo, apontando para os grupos/asserções com ids novos.
    const dataTestRoutines: unknown[] = Array.isArray(data.testRoutines) ? data.testRoutines : [];
    const importedTestRoutines = dataTestRoutines.flatMap((item) => {
      const routine = convertImportedDataToTestRoutine(item);
      return routine ? [remapRoutineImportedIds(routine, { groupIds: groupIdMap, assertionIds: assertionIdMap })] : [];
    });
    const skippedCount = dataRules.length - importedRules.length + dataInjections.length - importedInjections.length
      + dataAssertions.length - importedAssertions.length + dataTestRoutines.length - importedTestRoutines.length;
    // Ambientes são ADICIONADOS (ids novos); o ativo de quem importa não muda.
    const importedEnvironments = convertImportedDataToEnvironments(data.environments);
    await updateGroups((current) => [...current, ...importedGroups]);
    await updateRules((current) => [...current, ...importedRules]);
    if (importedEnvironments.length) await updateEnvironments((current) => [...current, ...importedEnvironments]);
    if (importedInjections.length) await updateInjections((current) => [...current, ...importedInjections]);
    if (importedAssertions.length) await updateTrafficAssertions((current) => [...current, ...importedAssertions]);
    if (importedTestRoutines.length) await updateTestRoutines((current) => [...current, ...importedTestRoutines]);
    // Schemas do mock de GraphQL mantêm o id (as regras apontam para ele); o que já existe fica.
    const importedGraphqlSchemas = convertImportedDataToGraphqlSchemas(data.graphqlSchemas);
    if (importedGraphqlSchemas.length) {
      await updateGraphqlSchemas((current) => {
        const existingIds = new Set(current.map((schema) => schema.id));
        const added = importedGraphqlSchemas.filter((schema) => !existingIds.has(schema.id));
        return added.length ? [...current, ...added] : current;
      });
    }
    // Biblioteca de respostas: mantém o id (as regras apontam para ele); a entrada que já existe fica.
    const importedLibrary = convertImportedDataToLibraryEntries(data.responseLibrary);
    if (importedLibrary.length) {
      await updateResponseLibrary((current) => {
        const existingIds = new Set(current.map((entry) => entry.id));
        return [...current, ...importedLibrary.filter((entry) => !existingIds.has(entry.id))];
      });
    }
    showToast(
      t('panel.importDone', { rules: importedRules.length, groups: importedGroups.length })
        + (importedEnvironments.length ? ` ${t('panel.importEnvironments', { count: importedEnvironments.length })}` : '')
        + (importedInjections.length ? ` ${t('injection.importDone', { count: importedInjections.length })}` : '')
        + (importedAssertions.length ? ` ${t('assertions.importDone', { count: importedAssertions.length })}` : '')
        + (importedTestRoutines.length ? ` ${t('routines.importDone', { count: importedTestRoutines.length })}` : '')
        + (skippedCount > 0 ? ` ${t('panel.importSkipped', { count: skippedCount })}` : ''),
      skippedCount > 0 ? 'error' : 'ok',
    );
  } catch (error) {
    showToast(t('panel.importFailed', { error: (error as Error).message }), 'error');
  }
}

/**
 * JSON; se não for, YAML (contrato OpenAPI/Swagger em .yaml/.yml). O erro mostrado é o do YAML
 * só quando o arquivo é .yaml/.yml; nos outros, o do JSON (como antes).
 */
function parseJsonOrYamlText(text: string, fileName: string): unknown {
  try {
    return JSON.parse(text);
  } catch (jsonError) {
    const isYamlFile = /\.ya?ml$/i.test(fileName);
    let data: unknown;
    try {
      data = parseYaml(text);
    } catch (yamlError) {
      throw isYamlFile ? yamlError : jsonError;
    }
    // Texto solto também é YAML válido (um texto); só serve se virou objeto.
    if (typeof data !== 'object' || data === null) throw isYamlFile ? new Error(t('panel.importNotExport')) : jsonError;
    return data;
  }
}

/**
 * Contrato OpenAPI/Swagger: o usuário escolhe as operações e o host numa janela; cada operação
 * escolhida vira um mock num grupo novo DESLIGADO, como o HAR.
 */
async function importOpenApiDocument(data: unknown): Promise<void> {
  const info = getOpenApiDocumentInfo(data);
  if (info.operations.length === 0) {
    showToast(t('openapi.noOperations'), 'error');
    return;
  }
  const choice = await openOpenApiImportDialog(info);
  if (!choice || choice.operationKeys.length === 0) return;
  await importExternalResult(convertOpenApiOperations(data, { ...choice, groupName: getOpenApiGroupName(info) }));
}

/**
 * HAR do DevTools: cada chamada fetch/XHR vira um mock, num grupo novo e DESLIGADO. Um HAR
 * costuma ter dezenas de chamadas de vários domínios; ligar o grupo é uma decisão do usuário.
 */
async function importHarFile(data: unknown, fileName: string): Promise<void> {
  const group = { ...createGroup(t('panel.harGroupName', { file: fileName })), enabled: false };
  const { rules: harRules, skippedCount } = convertHarToRules(data, group.id);
  if (harRules.length === 0) {
    showToast(t('panel.harImportEmpty'), 'error');
    return;
  }
  await updateGroups((current) => [...current, group]);
  await updateRules((current) => [...current, ...harRules]);
  showToast(t('panel.harImportDone', { rules: harRules.length, skipped: skippedCount }));
}

/** Nome do app de origem no toast e no relatório (nome próprio: não traduz). */
const EXTERNAL_APP_NAMES: Record<ExternalImportFormat, string> = {
  requestly: 'Requestly', modheader: 'ModHeader', charles: 'Charles', postman: 'Postman', openapi: 'OpenAPI',
  insomnia: 'Insomnia',
};

/**
 * Regras de outro app (Requestly, ModHeader, Charles, Postman): entram em grupos novos DESLIGADOS,
 * como o HAR. O que não deu para mapear vai no toast (contagem) e no relatório (lista).
 */
async function importExternalResult(result: ExternalImportResult): Promise<void> {
  const appName = EXTERNAL_APP_NAMES[result.format];
  const requestCount = result.collections.reduce((total, collection) => total + collection.requests.length, 0);
  if (result.rules.length === 0 && requestCount === 0) {
    showToast(t('panel.externalImportEmpty', { app: appName, skipped: result.skipped.length }), 'error');
    if (result.skipped.length) openImportReportDialog(appName, t('panel.externalImportEmpty', { app: appName, skipped: result.skipped.length }), result.skipped);
    return;
  }
  if (result.groups.length) await updateGroups((current) => [...current, ...result.groups]);
  if (result.rules.length) await updateRules((current) => [...current, ...result.rules]);
  if (result.collections.length) await updateApiCollections((current) => [...current, ...result.collections]);
  const summary = t('panel.externalImportDone', { app: appName, rules: result.rules.length, groups: result.groups.length })
    + (requestCount ? ` ${t('panel.externalImportCollections', { count: requestCount })}` : '')
    + (result.skipped.length ? ` ${t('panel.externalImportSkipped', { count: result.skipped.length })}` : '');
  showToast(summary, result.skipped.length ? 'error' : 'ok');
  if (result.skipped.length) openImportReportDialog(appName, summary, result.skipped);
}

/** Arquivo exportado pela aba Coleções, escolhido no Importar do topo: entra como coleção. */
async function importApiCollectionsExport(data: unknown): Promise<void> {
  const { collections, skippedCount } = convertImportedDataToApiCollections(data);
  if (collections.length === 0) throw new Error(t('collections.importEmpty'));
  await updateApiCollections((current) => [...current, ...collections]);
  const requestCount = collections.reduce((total, collection) => total + collection.requests.length, 0);
  showToast(t('collections.imported', { collections: collections.length, requests: requestCount })
    + (skippedCount ? ` ${t('collections.importSkipped', { count: skippedCount })}` : ''), skippedCount ? 'error' : 'ok');
}

// ───────────────────────────── inicialização ─────────────────────────────

async function renderGlobalToggle(): Promise<void> {
  const settings = await getSettings();
  getElementById<HTMLInputElement>('global-toggle').checked = settings.enabled;
  getElementById('global-label').textContent = settings.enabled ? t('panel.extensionOn') : t('panel.extensionOff');
  isExtensionEnabled = settings.enabled;
  renderRuleHazardBanner();
  renderStatusBar();
}

async function refreshRulesFromStorage(): Promise<void> {
  [rules, groups] = await Promise.all([getRules(), getGroups()]);
  const stored = draft ? rules.find((r) => r.id === draft!.id) : undefined;
  // Foi o próprio salvamento automático: o editor já mostra isso; redesenhar tiraria o foco do campo.
  const isOwnAutoSave = !!stored && autoSavedRuleSignature !== undefined && getRuleSignature(stored) === autoSavedRuleSignature;
  if (isOwnAutoSave) {
    draft!.updatedAt = stored!.updatedAt;
  } else {
    // Regra aberta mudou por fora (popup, outra aba do painel) e não há edição pendente: recarrega.
    if (draft && !isDraftNew && !isDraftDirty) draft = stored ? cloneRule(stored) : undefined;
    // Redesenha o editor também quando só os grupos mudaram (opções do seletor).
    if (!isDraftDirty || isDraftNew) renderEditor();
  }
  renderRuleList();
  renderRuleHazardBanner();
  renderStatusBar();
  refreshListenControls();
}

/**
 * Mostra o destino pedido (?rule=, ?newForTab=, ?new=, ?view=). Usado na abertura do painel
 * e quando o popup reaproveita um painel já aberto.
 */
async function showPanelTarget(params: URLSearchParams, options: { isInitialLoad: boolean }): Promise<void> {
  const ruleId = params.get('rule');
  const newForTab = params.get('newForTab');
  const view = params.get('view');
  // Link de cenário compartilhado (site → service worker): mostra o que vem e pergunta, por cima da aba Regras.
  if (params.has('sharedImport')) {
    switchView('rules');
    history.replaceState(null, '', location.pathname);
    if (options.isInitialLoad) renderEmptyEditor();
    void openPendingSharedScenarioImport();
    return;
  }
  // Boas-vindas (instalação) e galeria de cenários (popup) abrem por cima da aba Regras.
  if (params.has('welcome') || params.has('scenarios')) {
    switchView('rules');
    history.replaceState(null, '', location.pathname);
    if (options.isInitialLoad) renderEmptyEditor();
    if (params.has('welcome')) void showWelcomeIfNotDismissed(WELCOME_ACTIONS);
    else void openScenarioGalleryForTab(params.get('scenarioTab'));
    return;
  }
  if (view === 'listen' || view === 'log' || view === 'settings' || view === 'help' || view === 'collections' || view === 'sessions'
    || view === 'pauses' || view === 'personas' || view === 'timeTravel' || view === 'proxy' || view === 'recordings' || view === 'library' || view === 'routines' || view === 'pageTests' || view === 'chaos') {
    switchView(view);
    if (options.isInitialLoad) renderEmptyEditor();
    // Notificação de asserção: abre a Escuta já na requisição que falhou.
    const exchangeId = params.get('exchange');
    if (view === 'listen' && exchangeId) void showExchangeInInspector(exchangeId);
    // Atalhos do popup (Personas, Viagem no tempo): já abrem na aba de onde o usuário veio.
    const targetTabId = Number(params.get('tab'));
    if (params.has('tab') && Number.isInteger(targetTabId)) {
      if (view === 'timeTravel') void selectTimeTravelTab(targetTabId);
      else if (view === 'personas') void selectPersonasTab(targetTabId);
      else if (view === 'pageTests') void selectPageTestsTab(targetTabId);
    }
    return;
  }
  // Troca para a aba Regras só se o usuário não cancelou o descarte da edição atual.
  let isShown = false;
  if (ruleId && rules.some((r) => r.id === ruleId)) {
    isShown = await selectRule(ruleId);
  } else if (newForTab) {
    const tab = openTabs.find((openTab) => String(openTab.id) === newForTab);
    isShown = await startNewRule(tab ? { scope: { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url } } : {});
  } else if (params.get('new')) {
    isShown = await startNewRule();
  } else if (options.isInitialLoad) {
    renderEmptyEditor();
  }
  if (isShown) switchView('rules');
}

// ───────────────────────────── cenários prontos e boas-vindas ─────────────────────────────

/** Página da aba para a sugestão de URL: a aba pedida (popup) ou a última aba http(s) usada. */
async function getScenarioSuggestedUrl(tabId: string | null | undefined): Promise<string> {
  const tabs = (await chrome.tabs.query({})).filter((tab) => /^https?:/i.test(tab.url ?? ''));
  const requested = tabs.find((tab) => String(tab.id) === tabId);
  const recent = [...tabs].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  return getScenarioUrlSuggestion((requested ?? recent)?.url);
}

/** Abre a galeria; o cenário criado abre a primeira regra no editor. */
async function openScenarioGalleryForTab(tabId?: string | null): Promise<void> {
  if (isScenarioGalleryPending()) return;
  await openScenarioGallery({
    suggestedUrl: await getScenarioSuggestedUrl(tabId),
    onScenarioCreated: (firstRuleId) => void (async () => {
      [rules, groups] = await Promise.all([getRules(), getGroups()]);
      if (await selectRule(firstRuleId)) switchView('rules');
      renderRuleList();
      showToast(t('scenarios.created'));
    })(),
  });
}

/** Grupo criado por um atalho (Corrigir CORS, Bloquear rastreadores, Imagens atrasadas): abre a 1ª regra. */
function showQuickFixRules(firstRuleId: string): void {
  void (async () => {
    [rules, groups] = await Promise.all([getRules(), getGroups()]);
    if (await selectRule(firstRuleId)) switchView('rules');
    renderRuleList();
  })();
}

const WELCOME_ACTIONS: WelcomeActions = {
  onOpenScenarios: () => void openScenarioGalleryForTab(),
  onRecordTraffic: () => switchView('listen'),
  onOpenHelp: () => switchView('help'),
};

/**
 * Idioma trocado (aqui nas Configurações ou em outra aba): redesenha tudo no idioma novo.
 * O rascunho do editor é preservado (o editor desenha a partir de `draft`).
 */
function redrawPanelInCurrentLanguage(): void {
  translateStaticElements();
  renderDevtoolsRulesHelp();
  redrawMadeByCredit();
  void renderGlobalToggle();
  void renderEnvironmentSelector();
  void renderReleaseNotesBanner();
  renderPrivacyToggle();
  renderRuleFilterChips();
  renderRuleList();
  renderEditor();
  setListenTabCount(listenExchangeCount);
  void refreshLogTabCount();
  if (!getElementById('log-view').classList.contains('hidden')) void renderLog();
  redrawListenView();
  redrawTrafficSearchView();
  redrawSessionsView();
  redrawCollectionsView();
  redrawPersonasView();
  redrawFeatureFlagsPanel();
  void renderSettingsView();
  renderHelpView();
  redrawBreakpointView();
  redrawTimeTravelView();
  void redrawProxyView();
  redrawRecordingsView();
  redrawRoutinesView();
  redrawPageTestsView();
  redrawChaosView();
}

/** Botão-escudo "LGPD" do cabeçalho: verde com a máscara ligada; o título explica o estado. */
function renderPrivacyToggle(): void {
  const button = getElementById('privacy-toggle');
  const isEnabled = isSensitiveDataMaskEnabled();
  button.classList.toggle('is-on', isEnabled);
  button.setAttribute('aria-pressed', String(isEnabled));
  button.title = t(isEnabled ? 'privacy.toggleOnTitle' : 'privacy.toggleOffTitle');
}

/** Liga/desliga a máscara (botão do cabeçalho e Alt+L) e avisa o novo estado. */
async function toggleSensitiveDataMaskFromPanel(): Promise<void> {
  await toggleSensitiveDataMask();
  showToast(t(isSensitiveDataMaskEnabled() ? 'privacy.enabledToast' : 'privacy.disabledToast'));
}

/** Máscara ligada/desligada (aqui, nas Configurações ou no popup): redesenha o que ela afeta. */
function redrawSensitiveDataViews(): void {
  renderPrivacyToggle();
  redrawListenView();
  redrawSessionsView();
  if (!getElementById('log-view').classList.contains('hidden')) void renderLog();
}

/** Popup pediu para mostrar algo neste painel (já aberto). */
function listenForPanelTargetMessages(ownTabId: number | undefined): void {
  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type !== 'showPanelTarget' || message.targetTabId !== ownTabId) return;
    // Responde já: o service worker só foca esta aba depois da resposta. A pergunta de
    // "descartar alterações" (janela da própria página) pode ficar aberta esperando o usuário.
    sendResponse(true);
    void (async () => {
      // A aba citada em "nova regra só nesta aba" pode ter sido aberta depois do painel.
      openTabs = await getOpenTabs();
      await showPanelTarget(new URLSearchParams(message.query), { isInitialLoad: false });
    })();
    return false;
  });
}

/**
 * Teclado: setas ↑/↓ (e Home/End) na barra lateral de áreas, com o foco num item só por vez
 * (Enter/Espaço abrem), ↑/↓ entre as regras e os grupos da lista, nome acessível nos botões só com
 * ícone. Enter/Espaço nas linhas: `makeElementKeyboardClickable`.
 */
function initKeyboardNavigation(): void {
  const rail = document.querySelector<HTMLElement>('.app-rail');
  rail?.addEventListener('keydown', (e) => {
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    const items = [...rail.querySelectorAll<HTMLButtonElement>('.rail-item')].filter((item) => !item.classList.contains('hidden'));
    const index = items.indexOf(e.target as HTMLButtonElement);
    if (index === -1) return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
    items.forEach((item, i) => { item.tabIndex = i === nextIndex ? 0 : -1; });
    items[nextIndex].focus();
  });
  // Saiu da barra sem abrir nada: o Tab volta a parar na área aberta.
  rail?.addEventListener('focusout', (e) => {
    if (rail.contains(e.relatedTarget as Node | null)) return;
    rail.querySelectorAll<HTMLButtonElement>('.rail-item').forEach((item) => {
      item.tabIndex = item.getAttribute('aria-current') === 'page' ? 0 : -1;
    });
  });
  const ruleList = getElementById('rule-list');
  ruleList.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).closest('.group-menu')) return; // o menu tem as setas dele
    moveFocusBetweenItems(ruleList, '.rule-row, .group-header .caret', e);
  });
  watchIconOnlyButtonLabels();
}

// ───────────────────────────── filtro da lista (chips) ─────────────────────────────

/** Rótulo curto de cada filtro nos chips (o título leva a descrição completa). Os 4 primeiros ficam sempre à mostra. */
const RULE_FILTER_CHIPS: Array<{ value: RuleListFilter; labelKey: TranslationKey; titleKey: TranslationKey; isPrimary?: boolean }> = [
  { value: 'all', labelKey: 'panel.filterChipAll', titleKey: 'panel.filterAll', isPrimary: true },
  { value: 'active', labelKey: 'panel.filterChipActive', titleKey: 'panel.filterActive', isPrimary: true },
  { value: 'tab', labelKey: 'panel.filterChipTab', titleKey: 'panel.filterTab', isPrimary: true },
  { value: 'mockOrFail', labelKey: 'panel.filterChipMockOrFail', titleKey: 'panel.filterMockOrFail', isPrimary: true },
  { value: 'global', labelKey: 'panel.filterChipGlobal', titleKey: 'panel.filterGlobal' },
  { value: 'domain', labelKey: 'panel.filterChipDomain', titleKey: 'panel.filterDomain' },
  { value: 'delayed', labelKey: 'panel.filterChipDelayed', titleKey: 'panel.filterDelayed' },
  { value: 'neverHit', labelKey: 'panel.filterChipNeverHit', titleKey: 'panel.filterNeverHit' },
];

/** "Mais filtros" aberto: os chips além dos 4 principais aparecem (também quando um deles está escolhido). */
let areMoreRuleFiltersShown = false;

/** Filtro escolhido; fica também em data-value do contêiner (injections-view.ts lê de lá). */
function getRuleListFilter(): RuleListFilter {
  const value = document.getElementById('rule-filter-chips')?.dataset.value ?? 'all';
  return isRuleListFilter(value) ? value : 'all';
}

function setRuleListFilter(filter: RuleListFilter, { isFocusMoved = false } = {}): void {
  getElementById('rule-filter-chips').dataset.value = filter;
  renderRuleFilterChips();
  if (isFocusMoved) document.querySelector<HTMLElement>(`#rule-filter-chips [data-filter="${filter}"]`)?.focus();
  renderRuleList();
}

function isSecondaryRuleFilterChosen(): boolean {
  const current = getRuleListFilter();
  return RULE_FILTER_CHIPS.some((chip) => chip.value === current && !chip.isPrimary);
}

function getVisibleRuleFilterChips(): typeof RULE_FILTER_CHIPS {
  const isAllShown = areMoreRuleFiltersShown || isSecondaryRuleFilterChosen();
  return RULE_FILTER_CHIPS.filter((chip) => chip.isPrimary || isAllShown);
}

/** Chips do filtro: um grupo de rádio (só o escolhido entra no Tab; setas trocam) + o botão "+N filtros"/"Menos". */
function renderRuleFilterChips(): void {
  const container = getElementById('rule-filter-chips');
  const current = getRuleListFilter();
  container.dataset.value = current;
  const visible = getVisibleRuleFilterChips();
  container.replaceChildren(...visible.map((chip) => createElement('button', {
    type: 'button', class: `rule-filter-chip ${chip.value === current ? 'active' : ''}`, role: 'radio',
    'aria-checked': String(chip.value === current), tabindex: chip.value === current ? '0' : '-1',
    'data-filter': chip.value, title: t(chip.titleKey),
    onclick: () => setRuleListFilter(chip.value),
  }, t(chip.labelKey))));
  const isExpanded = visible.length === RULE_FILTER_CHIPS.length;
  const toggle = getElementById('rule-filter-more');
  toggle.textContent = isExpanded ? t('panel.filterLess') : t('panel.filterMore', { count: RULE_FILTER_CHIPS.length - visible.length });
  toggle.setAttribute('aria-expanded', String(isExpanded));
  // Com um filtro extra escolhido os chips extras não podem sumir (o escolhido sumiria junto).
  toggle.classList.toggle('hidden', isSecondaryRuleFilterChosen());
}

function initRuleFilterChips(): void {
  const container = getElementById('rule-filter-chips');
  getElementById('rule-filter-more').addEventListener('click', () => {
    areMoreRuleFiltersShown = !areMoreRuleFiltersShown;
    renderRuleFilterChips();
  });
  renderRuleFilterChips();
  container.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const visible = getVisibleRuleFilterChips();
    const index = visible.findIndex((chip) => chip.value === getRuleListFilter());
    const next = visible[(index + step + visible.length) % visible.length];
    setRuleListFilter(next.value, { isFocusMoved: true });
  });
}

async function initPanel(): Promise<void> {
  void applySavedPaletteAndWatchChanges();
  try {
    await loadSavedLanguage();
  } finally {
    translateStaticElements(); // também revela a página (sem ela, ficaria escondida)
  }
  insertIconsFromDataAttributes();
  // Aba "WebHuttBr" do DevTools: compacta e presa à aba inspecionada (sem efeito no painel comum).
  initDevtoolsMode({ onInspectedPageChanged: () => renderRuleList() });
  // Crédito "com ♥ de Starley - Mestre Jedi" + café + versão, à direita da barra de status.
  getElementById('made-by').replaceWith(createMadeByCredit());
  initRuleFilterChips();
  // Junto, o cache das permissões opcionais: o editor desenha os avisos sem esperar.
  [rules, groups, openTabs, activeEnvironment] = await Promise.all([
    getRules(), getGroups(), getOpenTabs(), getActiveEnvironment(), getOptionalPermissionStates(),
  ]);
  // Schemas do mock de GraphQL: o editor escolhe entre eles; mudou no storage, redesenha.
  await startGraphqlSchemasSync(() => renderEditor());
  await initPrivacyMask();
  renderPrivacyToggle();
  getElementById('privacy-toggle').addEventListener('click', () => void toggleSensitiveDataMaskFromPanel());
  watchSensitiveDataMaskChanges(redrawSensitiveDataViews);

  getElementById('new-rule').addEventListener('click', () => void startNewRule());
  getElementById('new-group').addEventListener('click', () => void promptNewGroup());
  getElementById('open-scenarios').addEventListener('click', () => void openScenarioGalleryForTab());
  initReleaseNotesBanner();
  // A busca fica no topo: digitar em outra área leva para Regras, onde o resultado aparece.
  getElementById('rule-search').addEventListener('input', () => {
    if (getElementById('rules-view').classList.contains('hidden')) switchView('rules');
    renderRuleList();
  });
  getElementById('clear-log').addEventListener('click', async () => {
    await clearHitLog();
    void renderLog();
  });
  getElementById('export-log').addEventListener('click', () => void exportHitLog());
  getElementById('export-rules').addEventListener('click', () => void exportRules());
  getElementById('import-rules').addEventListener('click', () => getElementById('import-file').click());
  getElementById<HTMLInputElement>('import-file').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.files?.[0]) void importRulesFromFile(input.files[0]);
    input.value = '';
  });
  getElementById<HTMLInputElement>('global-toggle').addEventListener('change', async (e) => {
    await saveSettings({ ...(await getSettings()), enabled: (e.target as HTMLInputElement).checked });
  });
  document.querySelectorAll<HTMLButtonElement>('.app-rail .rail-item').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view as PanelView));
  });
  initKeyboardNavigation();
  initCommandPaletteAndCurlImport();
  window.addEventListener('beforeunload', (e) => {
    if (isDraftDirty) e.preventDefault();
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes) void refreshRulesFromStorage();
    if (STORAGE_KEYS.settings in changes) void renderGlobalToggle();
    if (STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes) {
      void getActiveEnvironment().then((environment) => { activeEnvironment = environment; });
    }
    if (STORAGE_KEYS.listenState in changes) {
      setListenTabRecording(!!(changes[STORAGE_KEYS.listenState].newValue as ListenState | undefined)?.active);
    }
    if (STORAGE_KEYS.ruleUsage in changes) void refreshRuleUsage();
    if (STORAGE_KEYS.ruleTrash in changes) void refreshRuleTrashCount();
    if (STORAGE_KEYS.hitLog in changes) {
      void refreshLogTabCount();
      if (!getElementById('log-view').classList.contains('hidden')) void renderLog();
    }
  });

  // Abas abertas/fechadas mudam as opções de escopo e os selos "aba fechada".
  const refreshOpenTabs = async () => {
    openTabs = await getOpenTabs();
    renderRuleList();
    refreshListenControls();
  };
  chrome.tabs.onCreated.addListener(() => void refreshOpenTabs());
  chrome.tabs.onRemoved.addListener(() => void refreshOpenTabs());
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.title || info.url) void refreshOpenTabs();
  });

  void initPaneResizers();
  void initRailToggle();
  await initInjectionsView({
    getGroups: () => groups, getEditorContainer: editorContainer, closeRuleEditor, onCreateGroup: createGroupWithName,
  });
  initSettingsView(redrawPanelInCurrentLanguage);
  initEnvironmentSelector(() => {
    switchView('settings');
    document.getElementById(ENVIRONMENTS_SECTION_ID)?.scrollIntoView({ block: 'start' });
  });
  renderHelpView();
  await initListenView({
    getOpenTabs: () => openTabs,
    getGroups: () => groups,
    onCreateGroup: createGroupWithName,
    onCreateRule: (partial) => void openNewRuleFromPartial(partial, 'panel.ruleFromCapture'),
    onExchangeCountChanged: setListenTabCount,
    onAssertionFailureCountChanged: setListenTabAssertionFailures,
    fixedTabId: getDevtoolsInspectedTabId(),
  });
  initTrafficSearchView({ showListenView: () => switchView('listen') });
  initListenBugReportButton();
  // Sem await: a lista de pausas chega depois, sem atrasar a abertura do editor.
  void initBreakpointView({
    showPausesView: () => switchView('pauses'),
    onPauseCountChanged: (count) => { pausedRequestCount = count; renderStatusBar(); },
  });
  // Sem await: o layout da aba é montado na hora; só o estado da gravação chega depois.
  void initSessionsView();
  void initPersonasView(getElementById('personas-view'));
  void initRoutinesView();
  void initFeatureFlagsPanel();
  initTimeTravelView({ onActiveTabCountChanged: (count) => { timeTravelTabCount = count; renderStatusBar(); } });
  initProxyView({ onActiveProxyChanged: (label) => { activeProxyLabel = label; renderStatusBar(); } });
  void initResponseLibraryView();
  initPageTestsView({ onRulesCreated: showQuickFixRules, onActiveTabCountChanged: (count) => setViewTabCount('pageTests', count, 'pageTests.statusActive') });
  void initChaosView({ onStatusChanged: (status) => { chaosStatus = status; renderStatusBar(); } });
  watchAutoDisableNotices();
  await initCollectionsView({ onCreateRule: (partial) => void openNewRuleFromPartial(partial, 'collections.ruleFromRequest') });
  void initRecordingsView();
  void refreshLogTabCount();
  void getListenState().then((state) => setListenTabRecording(state.active));
  // Menu "⋯" do grupo: fecha com clique fora ou Esc.
  document.addEventListener('click', closeGroupMenu);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeGroupMenu();
  });

  // Só depois da escuta pronta: o redesenho usa o estado dela.
  watchLanguageChanges(redrawPanelInCurrentLanguage);
  await renderGlobalToggle();
  // Lido antes de restaurar o rascunho: a restauração reescreve a URL.
  const params = new URLSearchParams(location.search);
  // No DevTools o rascunho fica com o painel comum (os dois editariam a mesma edição).
  const isDraftRestored = !isDevtoolsMode() && await restoreEditorDraft({ keepCurrentView: params.has('view') });
  renderRuleList();
  // Com o rascunho de volta, só troca de regra se o destino pedir (e aí pergunta se descarta).
  if (!isDraftRestored || params.has('rule') || params.has('new') || params.has('newForTab') || params.has('view')
    || params.has('welcome') || params.has('scenarios')) {
    void showPanelTarget(params, { isInitialLoad: !isDraftRestored });
  }
  initKeyboardShortcuts();
  // O popup reaproveita o painel aberto numa aba; o do DevTools não é aba e não responde.
  if (!isDevtoolsMode()) listenForPanelTargetMessages((await chrome.tabs.getCurrent())?.id);
  // Por último e sem await: contagem de uso e lixeira chegam depois e redesenham a lista (esperar antes
  // atrasaria o storage.onChanged, e uma regra gravada nesse meio-tempo não apareceria).
  void refreshRuleUsage();
  // Lixeira: o que passou de 7 dias sai antes de contar.
  void removeExpiredRulesFromTrash().catch(() => undefined).then(refreshRuleTrashCount);
}

/** Abre o editor com uma regra nova vinda da Escuta ou de uma coleção (ainda não salva). */
async function openNewRuleFromPartial(partial: Partial<Rule>, toastKey: TranslationKey): Promise<void> {
  if (!await startNewRule(partial)) return;
  markDraftDirty();
  switchView('rules');
  showToast(t(toastKey));
}

/** Painel reaberto com uma edição não salva: volta com ela no editor. */
async function restoreEditorDraft({ keepCurrentView }: { keepCurrentView: boolean }): Promise<boolean> {
  const stored = await getEditorDraft();
  if (!stored) return false;
  const existsInList = rules.some((r) => r.id === stored.rule.id);
  draft = stored.rule;
  // A regra pode ter sido excluída enquanto o painel estava fechado: volta como regra nova.
  isDraftNew = stored.isNew || !existsInList;
  selectedRuleId = isDraftNew ? undefined : stored.rule.id;
  isDraftDirty = true;
  // Painel aberto noutra aba (Configurações, Escuta…): o rascunho espera no editor, sem trocar de aba.
  if (!keepCurrentView) {
    switchView('rules');
    history.replaceState(null, '', isDraftNew ? location.pathname : `?rule=${stored.rule.id}`);
  }
  renderEditor();
  showToast(t('panel.draftRestored', { name: stored.rule.name }));
  return true;
}

/** Campo de busca da área visível: Escuta e Coleções têm a sua; nas outras, a busca de regras do topo. */
function getVisibleSearchInput(): HTMLInputElement {
  if (!getElementById('listen-view').classList.contains('hidden')) return getElementById<HTMLInputElement>('listen-search');
  if (!getElementById('collections-view').classList.contains('hidden')) return getElementById<HTMLInputElement>('collection-search');
  return getElementById<HTMLInputElement>('rule-search');
}

/**
 * Ctrl/⌘+S salva a regra; Ctrl/⌘+Enter envia a requisição de teste; Ctrl/⌘+K foca a busca da aba
 * atual; Esc fecha a importação de cURL; Alt+L liga/desliga a Máscara LGPD. Os botões que os atalhos
 * acionam têm `data-shortcut`.
 */
function initKeyboardShortcuts(): void {
  document.addEventListener('keydown', (e) => {
    const isRulesViewVisible = !getElementById('rules-view').classList.contains('hidden');
    const isModifier = e.ctrlKey || e.metaKey;
    const clickShortcut = (name: string) => document.querySelector<HTMLButtonElement>(`[data-shortcut="${name}"]:not([disabled])`)?.click();
    if (isModifier && e.key.toLowerCase() === 's') {
      e.preventDefault(); // sem isso o navegador abre "Salvar página como"
      if (isRulesViewVisible && draft) void saveDraft();
      else if (isRulesViewVisible && isInjectionEditorOpen()) void saveInjectionDraftNow();
      return;
    }
    if (isModifier && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      const searchInput = getVisibleSearchInput();
      e.preventDefault(); // sem isso o Chrome leva o foco para a barra de endereço
      searchInput.focus();
      searchInput.select();
      return;
    }
    // Alt+L liga/desliga a Máscara LGPD em qualquer aba do painel. `code`: no macOS, Alt+L vira "¬".
    if (e.altKey && !isModifier && e.code === 'KeyL') {
      e.preventDefault();
      void toggleSensitiveDataMaskFromPanel();
      return;
    }
    if (!isRulesViewVisible) return;
    const target = e.target as HTMLElement | null;
    // A caixa de importação de cURL já usa Ctrl+Enter para importar.
    if (isModifier && e.key === 'Enter' && !target?.closest('.pm-import')) {
      e.preventDefault();
      clickShortcut('send');
    } else if (e.key === 'Escape') {
      clickShortcut('cancel-import');
    }
  });
}

// ───────────────────────────── paleta de comandos e cURL colado ─────────────────────────────

/** Mostra o grupo na lista (aberto) e leva o foco até ele; se a busca o esconde, limpa a busca. */
async function showGroupInRuleList(groupId: string): Promise<void> {
  switchView('rules');
  if (groups.find((g) => g.id === groupId)?.collapsed) await updateGroup(groupId, { collapsed: false });
  const focusKey = `group-caret:${groupId}`;
  pendingRuleListFocusKey = focusKey;
  renderRuleList();
  if (!focusElementByKey(getElementById('rule-list'), focusKey)) {
    getElementById<HTMLInputElement>('rule-search').value = '';
    getElementById<HTMLSelectElement>('scope-filter').value = 'all';
    pendingRuleListFocusKey = focusKey;
    renderRuleList();
  }
  document.activeElement?.scrollIntoView({ block: 'nearest' });
}

/** Registra os comandos do painel na paleta (Ctrl+Shift+P) e liga a janela "Colar cURL". */
function initCommandPaletteAndCurlImport(): void {
  const curlImportOptions = { onCreateRule: (partial: Partial<Rule>) => openNewRuleFromPartial(partial, 'curlImport.ruleCreated') };
  setPanelViewNavigator((view) => switchView(view as PanelView));
  registerPanelCommands({
    getRules: () => rules,
    getGroups: () => groups,
    hasOpenRule: () => !!draft,
    openRule: async (ruleId) => {
      if (await selectRule(ruleId)) switchView('rules');
    },
    startNewRule: async () => {
      if (await startNewRule()) switchView('rules');
    },
    saveOpenRule: async () => {
      switchView('rules');
      await saveDraft();
    },
    promptNewGroup: () => promptNewGroup(),
    setRuleEnabled: (ruleId, enabled) => toggleRuleFromList(ruleId, enabled),
    setGroupEnabled: (groupId, enabled) => updateGroup(groupId, { enabled }),
    showGroup: showGroupInRuleList,
    focusRuleSearch: () => {
      switchView('rules');
      const input = getElementById<HTMLInputElement>('rule-search');
      input.focus();
      input.select();
    },
    exportRules: () => exportRules(),
    openImportFile: () => getElementById('import-file').click(),
    openScenarios: () => openScenarioGalleryForTab(),
    openCurlImport: () => openCurlImportDialog(curlImportOptions),
    toggleSensitiveDataMask: toggleSensitiveDataMaskFromPanel,
    isSensitiveDataMaskEnabled,
    openEnvironmentSettings: () => {
      switchView('settings');
      document.getElementById(ENVIRONMENTS_SECTION_ID)?.scrollIntoView({ block: 'start' });
    },
    getTrashedRuleCount: () => trashedRuleCount,
    openRuleTrash: () => openRuleTrashDialog((rule) => void getRules().then(async (list) => {
      rules = list;
      if (await selectRule(rule.id)) switchView('rules');
    })),
    hasPausedRequests: () => !document.querySelector('.app-rail .rail-item[data-view="pauses"]')?.classList.contains('hidden'),
  });
  initCommandPalette();
  document.getElementById('open-command-palette')?.addEventListener('click', () => void openCommandPalette());
  document.getElementById('paste-curl')?.addEventListener('click', () => void openCurlImportDialog(curlImportOptions));
  initCurlPasteShortcut(curlImportOptions);
  registerToolCommands();
  registerExportShareCommands();
  initQuickFixes({ onRulesCreated: showQuickFixRules });
  // Busca do topo: começar com ">" vira modo de comando (abre a paleta com o resto do texto, como no VS Code).
  // Captura: roda antes do filtro de regras, que não chega a ver o ">".
  getElementById<HTMLInputElement>('rule-search').addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    if (!input.value.startsWith('>')) return;
    e.stopImmediatePropagation();
    const query = input.value.slice(1).trimStart();
    input.value = '';
    renderRuleList();
    void openCommandPalette(query);
  }, true);
}

void initPanel();
