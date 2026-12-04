import { createElement, formatTime, getElementById, showToast, truncateText } from '../shared/dom';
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
  getGroups,
  getHitLog,
  getRules,
  getSettings,
  removeGroup,
  removeRule,
  saveRule,
  updateGroups,
  updateRules,
  saveSettings,
} from '../shared/storage';
import { convertImportedDataToRule } from '../shared/rule-validation';
import { convertHarToRules, isHarFile } from '../shared/har-import';
import { createRuleBehaviorBadges } from '../shared/rule-badges';
import type { Rule, RuleGroup, RuntimeMessage } from '../shared/types';
import { initListenView, redrawListenView, refreshListenControls } from './listen-view';
import { renderHelpView } from './help-view';
import { initSidebarResizer } from './sidebar-resizer';
import { initSettingsView, renderSettingsView } from './settings-view';
import { type OpenTabOption, renderRuleEditor } from './rule-editor';

/** Formato do arquivo exportado (o identificador antigo continua, para importar exportações anteriores). */
const EXPORT_FORMAT = 'webhutt-rules';
const EXPORT_VERSION = 2;
const NO_GROUP_KEY = '';

type PanelView = 'rules' | 'listen' | 'log' | 'settings' | 'help';

/** Colunas da tabela do log (guarda a chave, não o texto: o idioma pode mudar com o painel aberto). */
const LOG_COLUMN_KEYS: TranslationKey[] = [
  'log.time', 'log.tab', 'log.rule', 'log.engine', 'log.method', 'log.status', 'log.url',
];

let rules: Rule[] = [];
let groups: RuleGroup[] = [];
let openTabs: OpenTabOption[] = [];
let selectedRuleId: string | undefined;
let draft: Rule | undefined;
let isDraftNew = false;
let isDraftDirty = false;

const editorContainer = () => getElementById('editor-container');

function cloneRule(rule: Rule): Rule {
  return structuredClone(rule);
}

async function getOpenTabs(): Promise<OpenTabOption[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) => tab.id !== undefined && /^(https?|file):/i.test(tab.url ?? ''))
    .map((tab) => ({ id: tab.id!, title: tab.title ?? '', url: tab.url ?? '' }));
}

function confirmDiscardChanges(): boolean {
  return !isDraftDirty || confirm(t('panel.confirmDiscard'));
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
  const name = prompt(t('panel.promptGroupName'))?.trim();
  if (name) await createGroupWithName(name);
}

async function updateGroup(groupId: string, changes: Partial<RuleGroup>): Promise<void> {
  groups = await updateGroups((current) => current.map((g) => (g.id === groupId ? { ...g, ...changes } : g)));
}

async function renameGroup(group: RuleGroup): Promise<void> {
  const name = prompt(t('panel.promptRenameGroup'), group.name)?.trim();
  if (name && name !== group.name) await updateGroup(group.id, { name });
}

async function deleteGroup(group: RuleGroup): Promise<void> {
  const count = rules.filter((r) => r.groupId === group.id).length;
  const message = count
    ? t('panel.confirmDeleteGroupWithRules', { name: group.name, count })
    : t('panel.confirmDeleteGroup', { name: group.name });
  if (!confirm(message)) return;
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

function renderRuleRow(rule: Rule, group: RuleGroup | undefined): HTMLElement {
  const classes = [
    'rule-row',
    rule.id === selectedRuleId ? 'selected' : '',
    rule.enabled ? '' : 'disabled',
    group ? 'in-group' : '',
    group && !group.enabled ? 'group-off' : '',
  ].join(' ');
  const row = createElement('div', { class: classes, onclick: () => selectRule(rule.id) },
    createElement('div', { class: 'order-buttons', onclick: (e: Event) => e.stopPropagation() },
      createElement('button', { title: t('panel.priorityUp'), onclick: () => void moveRule(rule.id, -1) }, createIcon('chevron-up', { size: 11 })),
      createElement('button', { title: t('panel.priorityDown'), onclick: () => void moveRule(rule.id, 1) }, createIcon('chevron-down', { size: 11 })),
    ),
    createElement('label', { class: 'switch', onclick: (e: Event) => e.stopPropagation() },
      createElement('input', {
        type: 'checkbox', checked: rule.enabled,
        onchange: (e: Event) => void toggleRuleFromList(rule.id, (e.target as HTMLInputElement).checked),
      }),
      createElement('span'),
    ),
    createElement('div', { class: 'grow' },
      createElement('div', { class: 'rule-title' }, rule.name),
      createElement('div', { class: 'rule-url muted small mono' },
        `${rule.match.methods.join(',') || '*'} ${truncateText(rule.match.url, 60)}`),
      createElement('div', { class: 'row wrap', style: 'gap: 4px; margin-top: 3px' },
        renderScopeBadge(rule),
        ...createRuleBehaviorBadges(rule),
      ),
    ),
  );
  makeRuleRowDraggable(row, rule);
  return row;
}

function renderGroupHeader(group: RuleGroup, groupRules: Rule[]): HTMLElement {
  const activeCount = groupRules.filter((r) => r.enabled).length;
  const stop = (e: Event) => e.stopPropagation();
  return createElement('div', {
    class: `group-header ${group.enabled ? '' : 'disabled'}`,
    onclick: () => void updateGroup(group.id, { collapsed: !group.collapsed }),
    title: t('panel.groupToggleCollapse'),
  },
    createElement('button', { class: 'caret' }, createIcon(group.collapsed ? 'chevron-right' : 'chevron-down')),
    createElement('label', { class: 'switch', onclick: stop, title: t('panel.groupToggleEnabled') },
      createElement('input', {
        type: 'checkbox', checked: group.enabled,
        onchange: (e: Event) => void updateGroup(group.id, { enabled: (e.target as HTMLInputElement).checked }),
      }),
      createElement('span'),
    ),
    createElement('span', { class: 'group-name grow' }, createIcon('folder', { tone: group.enabled ? 'ref' : 'shelf' }), ` ${group.name}`),
    createElement('span', { class: 'muted small', title: t('panel.groupActiveCount') }, `${activeCount}/${groupRules.length}`),
    createElement('button', { class: 'icon-button', title: t('panel.groupNewRule'), onclick: (e: Event) => {
      stop(e);
      startNewRule({ groupId: group.id });
    } }, createIcon('plus', { tone: 'outgoing' })),
    createElement('button', { class: 'icon-button', title: t('panel.groupMoveUp'), onclick: (e: Event) => { stop(e); void moveGroup(group.id, -1); } }, createIcon('chevron-up')),
    createElement('button', { class: 'icon-button', title: t('panel.groupMoveDown'), onclick: (e: Event) => { stop(e); void moveGroup(group.id, 1); } }, createIcon('chevron-down')),
    createElement('button', { class: 'icon-button', title: t('panel.groupRename'), onclick: (e: Event) => { stop(e); void renameGroup(group); } }, createIcon('pencil')),
    createElement('button', { class: 'icon-button', title: t('panel.groupDelete'), onclick: (e: Event) => { stop(e); void deleteGroup(group); } }, createIcon('trash', { tone: 'guard' })),
  );
}

function renderRuleList(): void {
  const list = getElementById('rule-list');
  const search = getElementById<HTMLInputElement>('rule-search').value.trim().toLowerCase();
  const scopeFilter = getElementById<HTMLSelectElement>('scope-filter').value;
  const isFiltering = !!search || scopeFilter !== 'all';

  const visible = rules.filter((rule) =>
    (scopeFilter === 'all' || rule.scope.type === scopeFilter) &&
    (!search || rule.name.toLowerCase().includes(search) || rule.match.url.toLowerCase().includes(search)),
  );

  list.replaceChildren();
  if (rules.length === 0 && groups.length === 0) {
    list.append(createElement('div', { class: 'empty' }, t('panel.noRulesYet')));
    return;
  }

  for (const group of groups) {
    const groupRules = visible.filter((r) => getRuleGroupKey(r) === group.id);
    if (isFiltering && groupRules.length === 0) continue;
    list.append(addRuleDropTarget(renderGroupHeader(group, rules.filter((r) => getRuleGroupKey(r) === group.id)), group.id));
    // Filtrando, mostra o conteúdo mesmo com o grupo recolhido (senão o resultado some).
    if (group.collapsed && !isFiltering) continue;
    if (groupRules.length === 0) {
      list.append(addRuleDropTarget(createElement('div', { class: 'muted small group-empty' },
        t('panel.groupEmpty')), group.id));
    }
    groupRules.forEach((rule) => list.append(addRuleDropTarget(renderRuleRow(rule, group), group.id)));
  }

  const ungrouped = visible.filter((r) => getRuleGroupKey(r) === NO_GROUP_KEY);
  // Com grupos, "Sem grupo" aparece sempre: é onde se solta a regra para tirá-la do grupo.
  if (groups.length > 0 && (ungrouped.length > 0 || !isFiltering)) {
    list.append(addRuleDropTarget(createElement('div', { class: 'group-header' },
      createElement('span', { class: 'group-name grow muted' }, t('panel.noGroup')),
      createElement('span', { class: 'muted small' }, String(ungrouped.length)),
    ), NO_GROUP_KEY));
    if (ungrouped.length === 0) {
      list.append(addRuleDropTarget(createElement('div', { class: 'muted small group-empty drag-only-hint' },
        t('panel.dropToUngroup')), NO_GROUP_KEY));
    }
  }
  ungrouped.forEach((rule) => list.append(addRuleDropTarget(renderRuleRow(rule, undefined), NO_GROUP_KEY)));

  if (isFiltering && visible.length === 0) {
    list.append(createElement('div', { class: 'empty' }, t('panel.noRulesInFilter')));
  }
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
    onDraftChanged: () => { isDraftDirty = true; },
    onSave: () => void saveDraft(),
    onDelete: () => void deleteDraft(),
    onDuplicate: () => duplicateDraft(),
  });
}

/** Abre a regra no editor. Retorna false se o usuário não quis descartar a edição atual. */
function selectRule(ruleId: string): boolean {
  if (ruleId === selectedRuleId) return true;
  if (!confirmDiscardChanges()) return false;
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule) return false;
  selectedRuleId = ruleId;
  draft = cloneRule(rule);
  isDraftNew = false;
  isDraftDirty = false;
  history.replaceState(null, '', `?rule=${ruleId}`);
  renderRuleList();
  renderEditor();
  return true;
}

/** Abre o editor com uma regra nova. Retorna false se o usuário não quis descartar a edição atual. */
function startNewRule(partial: Partial<Rule> = {}): boolean {
  if (!confirmDiscardChanges()) return false;
  draft = createEmptyRule({ name: t('rule.defaultName'), ...partial });
  selectedRuleId = undefined;
  isDraftNew = true;
  isDraftDirty = false;
  history.replaceState(null, '', location.pathname);
  renderRuleList();
  renderEditor();
  return true;
}

function trimEmptyEntries(rule: Rule): Rule {
  const cleaned = cloneRule(rule);
  cleaned.name = cleaned.name.trim();
  cleaned.match.url = cleaned.match.url.trim();
  cleaned.response.headers = cleaned.response.headers
    .map((h) => ({ name: h.name.trim(), value: h.value }))
    .filter((h) => h.name);
  if (cleaned.response.body.type === 'jsonPatch') {
    cleaned.response.body.operations = cleaned.response.body.operations.filter((op) => op.path.trim());
  }
  return cleaned;
}

async function saveDraft(): Promise<void> {
  if (!draft) return;
  const rule = trimEmptyEntries(draft);
  const errors = getRuleValidationErrors(rule);
  if (errors.length > 0) {
    showToast(errors.join(' '), 'error');
    return;
  }
  await saveRule(rule);
  draft = rule;
  selectedRuleId = rule.id;
  isDraftNew = false;
  isDraftDirty = false;
  history.replaceState(null, '', `?rule=${rule.id}`);
  const group = groups.find((g) => g.id === rule.groupId);
  showToast(group && !group.enabled ? t('panel.ruleSavedGroupOff', { group: group.name }) : t('panel.ruleSaved'));
  renderEditor();
}

async function deleteDraft(): Promise<void> {
  if (!draft || !confirm(t('panel.confirmDeleteRule', { name: draft.name }))) return;
  await removeRule(draft.id);
  draft = undefined;
  selectedRuleId = undefined;
  isDraftDirty = false;
  history.replaceState(null, '', location.pathname);
  renderEditor();
}

function duplicateDraft(): void {
  if (!draft || !confirmDiscardChanges()) return;
  const copy = cloneRule(draft);
  isDraftDirty = false;
  startNewRule({ ...copy, id: createRuleId(), name: t('panel.copyName', { name: copy.name }), createdAt: Date.now() });
  isDraftDirty = true;
}

// ───────────────────────────── log ─────────────────────────────

async function renderLog(): Promise<void> {
  const container = getElementById('log-table');
  const hits = (await getHitLog()).slice().reverse();
  if (hits.length === 0) {
    container.replaceChildren(createElement('div', { class: 'empty' }, t('panel.logEmpty')));
    return;
  }
  const rows = hits.map((hit) =>
    createElement('tr', {},
      createElement('td', {}, formatTime(hit.at)),
      createElement('td', {}, `#${hit.tabId}`),
      createElement('td', {},
        createElement('a', { href: `?rule=${hit.ruleId}`, onclick: (e: Event) => {
          e.preventDefault();
          switchView('rules');
          selectRule(hit.ruleId);
        } }, hit.ruleName),
      ),
      createElement('td', {}, createElement('span', { class: `badge ${hit.engine === 'cdp' ? 'badge-cdp' : ''}` }, hit.engine)),
      createElement('td', { class: 'mono' }, hit.method),
      createElement('td', { class: 'mono' }, String(hit.status)),
      createElement('td', { class: 'url' }, hit.url),
    ),
  );
  container.replaceChildren(
    createElement('table', { class: 'log' },
      createElement('thead', {}, createElement('tr', {},
        ...LOG_COLUMN_KEYS.map((key) => createElement('th', {}, t(key))),
      )),
      createElement('tbody', {}, ...rows),
    ),
  );
}

function switchView(view: PanelView): void {
  document.querySelectorAll<HTMLButtonElement>('.view-tabs .btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  getElementById('rules-view').classList.toggle('hidden', view !== 'rules');
  getElementById('listen-view').classList.toggle('hidden', view !== 'listen');
  getElementById('log-view').classList.toggle('hidden', view !== 'log');
  getElementById('settings-view').classList.toggle('hidden', view !== 'settings');
  getElementById('help-view').classList.toggle('hidden', view !== 'help');
  if (view === 'log') void renderLog();
  const params = new URLSearchParams(location.search);
  if (view === 'rules') params.delete('view');
  else params.set('view', view);
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
}

// ───────────────────────────── exportar / importar ─────────────────────────────

function exportRules(): void {
  const data = { format: EXPORT_FORMAT, version: EXPORT_VERSION, exportedAt: new Date().toISOString(), groups, rules };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const link = createElement('a', {
    href: URL.createObjectURL(blob),
    download: `webhuttbr-regras-${new Date().toISOString().slice(0, 10)}.json`,
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/**
 * Importa adicionando ao fim, com ids novos (grupos incluídos). Regras de aba chegam
 * desvinculadas: o id da aba não vale em outra sessão/navegador.
 */
async function importRulesFromFile(file: File): Promise<void> {
  try {
    const data = JSON.parse(await file.text()) as { format?: string; rules?: unknown; groups?: RuleGroup[] };
    if (isHarFile(data)) {
      await importHarFile(data, file.name);
      return;
    }
    if (data.format !== EXPORT_FORMAT || !Array.isArray(data.rules)) {
      throw new Error(t('panel.importNotExport'));
    }
    const dataRules: unknown[] = data.rules;
    const groupIdMap = new Map<string, string>();
    const validGroups = (Array.isArray(data.groups) ? data.groups : [])
      .filter((g) => typeof g?.id === 'string' && typeof g?.name === 'string');
    const importedGroups = validGroups.map((group) => {
      const newGroup = { ...createGroup(group.name), enabled: group.enabled, collapsed: group.collapsed };
      groupIdMap.set(group.id, newGroup.id);
      return newGroup;
    });
    // Cada regra é conferida campo a campo: uma regra malformada quebraria o fetch dos sites.
    const importedRules: Rule[] = [];
    for (const data of dataRules) {
      const rule = convertImportedDataToRule(data);
      if (rule) importedRules.push({ ...rule, groupId: rule.groupId ? groupIdMap.get(rule.groupId) : undefined });
    }
    const skippedCount = dataRules.length - importedRules.length;
    await updateGroups((current) => [...current, ...importedGroups]);
    await updateRules((current) => [...current, ...importedRules]);
    showToast(
      t('panel.importDone', { rules: importedRules.length, groups: importedGroups.length })
        + (skippedCount > 0 ? ` ${t('panel.importSkipped', { count: skippedCount })}` : ''),
      skippedCount > 0 ? 'error' : 'ok',
    );
  } catch (error) {
    showToast(t('panel.importFailed', { error: (error as Error).message }), 'error');
  }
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

// ───────────────────────────── inicialização ─────────────────────────────

async function renderGlobalToggle(): Promise<void> {
  const settings = await getSettings();
  getElementById<HTMLInputElement>('global-toggle').checked = settings.enabled;
  getElementById('global-label').textContent = settings.enabled ? t('panel.extensionOn') : t('panel.extensionOff');
}

async function refreshRulesFromStorage(): Promise<void> {
  [rules, groups] = await Promise.all([getRules(), getGroups()]);
  // Regra aberta mudou por fora (popup, outra aba do painel) e não há edição pendente: recarrega.
  if (draft && !isDraftNew && !isDraftDirty) {
    const stored = rules.find((r) => r.id === draft!.id);
    draft = stored ? cloneRule(stored) : undefined;
  }
  // Redesenha o editor também quando só os grupos mudaram (opções do seletor).
  if (!isDraftDirty || isDraftNew) renderEditor();
  renderRuleList();
  refreshListenControls();
}

/**
 * Mostra o destino pedido (?rule=, ?newForTab=, ?new=, ?view=). Usado na abertura do painel
 * e quando o popup reaproveita um painel já aberto.
 */
function showPanelTarget(params: URLSearchParams, options: { isInitialLoad: boolean }): void {
  const ruleId = params.get('rule');
  const newForTab = params.get('newForTab');
  const view = params.get('view');
  if (view === 'listen' || view === 'log' || view === 'settings' || view === 'help') {
    switchView(view);
    if (options.isInitialLoad) renderEmptyEditor();
    return;
  }
  // Troca para a aba Regras só se o usuário não cancelou o descarte da edição atual.
  let isShown = false;
  if (ruleId && rules.some((r) => r.id === ruleId)) {
    isShown = selectRule(ruleId);
  } else if (newForTab) {
    const tab = openTabs.find((openTab) => String(openTab.id) === newForTab);
    isShown = startNewRule(tab ? { scope: { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url } } : {});
  } else if (params.get('new')) {
    isShown = startNewRule();
  } else if (options.isInitialLoad) {
    renderEmptyEditor();
  }
  if (isShown) switchView('rules');
}

/**
 * Idioma trocado (aqui nas Configurações ou em outra aba): redesenha tudo no idioma novo.
 * O rascunho do editor é preservado (o editor desenha a partir de `draft`).
 */
function redrawPanelInCurrentLanguage(): void {
  translateStaticElements();
  redrawMadeByCredit();
  void renderGlobalToggle();
  renderRuleList();
  renderEditor();
  if (!getElementById('log-view').classList.contains('hidden')) void renderLog();
  redrawListenView();
  void renderSettingsView();
  renderHelpView();
}

/** Popup pediu para mostrar algo neste painel (já aberto). */
function listenForPanelTargetMessages(ownTabId: number | undefined): void {
  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type !== 'showPanelTarget' || message.targetTabId !== ownTabId) return;
    // Responde já: o service worker só foca esta aba depois da resposta, e um confirm()
    // de "descartar alterações" numa aba em segundo plano ficaria esperando para sempre.
    sendResponse(true);
    void (async () => {
      // A aba citada em "nova regra só nesta aba" pode ter sido aberta depois do painel.
      openTabs = await getOpenTabs();
      showPanelTarget(new URLSearchParams(message.query), { isInitialLoad: false });
    })();
    return false;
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
  getElementById('made-by').replaceWith(createMadeByCredit());
  [rules, groups, openTabs] = await Promise.all([getRules(), getGroups(), getOpenTabs()]);

  getElementById('new-rule').addEventListener('click', () => startNewRule());
  getElementById('new-group').addEventListener('click', () => void promptNewGroup());
  getElementById('rule-search').addEventListener('input', renderRuleList);
  getElementById('scope-filter').addEventListener('change', renderRuleList);
  getElementById('clear-log').addEventListener('click', async () => {
    await clearHitLog();
    void renderLog();
  });
  getElementById('export-rules').addEventListener('click', exportRules);
  getElementById('import-rules').addEventListener('click', () => getElementById('import-file').click());
  getElementById<HTMLInputElement>('import-file').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.files?.[0]) void importRulesFromFile(input.files[0]);
    input.value = '';
  });
  getElementById<HTMLInputElement>('global-toggle').addEventListener('change', async (e) => {
    await saveSettings({ ...(await getSettings()), enabled: (e.target as HTMLInputElement).checked });
  });
  document.querySelectorAll<HTMLButtonElement>('.view-tabs .btn').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view as PanelView));
  });
  window.addEventListener('beforeunload', (e) => {
    if (isDraftDirty) e.preventDefault();
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes) void refreshRulesFromStorage();
    if (STORAGE_KEYS.settings in changes) void renderGlobalToggle();
    if (STORAGE_KEYS.hitLog in changes && !getElementById('log-view').classList.contains('hidden')) void renderLog();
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

  void initSidebarResizer();
  initSettingsView(redrawPanelInCurrentLanguage);
  renderHelpView();
  await initListenView({
    getOpenTabs: () => openTabs,
    getGroups: () => groups,
    onCreateGroup: createGroupWithName,
    onCreateRule: (partial) => {
      if (!startNewRule(partial)) return;
      isDraftDirty = true; // regra nova vinda da escuta ainda não foi salva
      switchView('rules');
      showToast(t('panel.ruleFromCapture'));
    },
  });

  // Só depois da escuta pronta: o redesenho usa o estado dela.
  watchLanguageChanges(redrawPanelInCurrentLanguage);
  await renderGlobalToggle();
  renderRuleList();
  showPanelTarget(new URLSearchParams(location.search), { isInitialLoad: true });
  listenForPanelTargetMessages((await chrome.tabs.getCurrent())?.id);
}

void initPanel();
