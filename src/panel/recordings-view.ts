/**
 * Aba "Gravações" do painel: capturas da Escuta salvas com nome ("Salvar gravação" na Escuta), o
 * replay offline (grupo de regras de mock que devolve cada resposta gravada) e a comparação de duas
 * gravações (só numa, status, tempo, formato do JSON e headers). Banco: src/shared/recording-db.ts;
 * regras do replay: src/shared/replay.ts; comparação: src/shared/capture-compare.ts.
 */
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { getCapturedExchangeBodiesByIds } from '../shared/capture-db';
import {
  buildCompareMarkdown, compareCaptures, describeCompareRowDetails, isCompareRowVisible,
  type CaptureCompareResult, type CompareChange, type CompareFilter, type CompareMarkdownLabels, type CompareRow, type CompareRowKind, type CompareSide,
} from '../shared/capture-compare';
import { createElement, formatTime, getElementById, moveFocusBetweenItems, showToast, showToastWithAction } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  getRecordingEntries, getRecordings, removeRecording, renameRecording, saveRecording, type RecordingEntry, type SavedRecording,
} from '../shared/recording-db';
import {
  REPLAY_RESPONSE_SIZE_LIMIT, REPLAY_TOTAL_SIZE_LIMIT, buildReplayRules, getSuggestedReplayEngine, hasRequestBodies, type ReplayReport,
} from '../shared/replay';
import { maskSensitiveText } from '../shared/sensitive-data';
import { createGroup, updateGroups, updateRules } from '../shared/storage';
import type { CapturedExchange, JsonShapeDiff, RuleEngine } from '../shared/types';
import { registerCommandProvider, showPanelView } from './command-registry';
import { getVisibleListenExchanges } from './listen-view';
import { createPaneResizer } from './pane-resizer';
import { getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';

const VIEW_ID = 'recordings-view';
/** Bodies lidos por vez ao salvar (uma transação por lote). */
const BODY_READ_BATCH = 200;

const KIND_LABEL_KEYS: Record<CompareRowKind, TranslationKey> = {
  onlyA: 'recordings.kindOnlyA', onlyB: 'recordings.kindOnlyB', changed: 'recordings.kindChanged', same: 'recordings.kindSame',
};
const CHANGE_LABEL_KEYS: Record<CompareChange, TranslationKey> = {
  status: 'recordings.changeStatus', duration: 'recordings.changeDuration', shape: 'recordings.changeShape', headers: 'recordings.changeHeaders',
};
const DIFF_KIND_LABEL_KEYS: Record<JsonShapeDiff['kind'], TranslationKey> = {
  missing: 'contract.diffMissing', added: 'contract.diffAdded', typeChanged: 'contract.diffTypeChanged', unexpectedNull: 'contract.diffUnexpectedNull',
};
function getDiffKindLabels(): Record<JsonShapeDiff['kind'], string> {
  return {
    missing: t(DIFF_KIND_LABEL_KEYS.missing), added: t(DIFF_KIND_LABEL_KEYS.added),
    typeChanged: t(DIFF_KIND_LABEL_KEYS.typeChanged), unexpectedNull: t(DIFF_KIND_LABEL_KEYS.unexpectedNull),
  };
}
const COMPARE_FILTERS: CompareFilter[] = ['differences', 'all', 'onlyA', 'onlyB', 'changed', 'same'];

interface ReplayResult {
  groupId: string;
  groupName: string;
  ruleCount: number;
  report: ReplayReport;
  isEnabled: boolean;
}

interface CompareState {
  otherId: string;
  nameA: string;
  nameB: string;
  result: CaptureCompareResult;
  filter: CompareFilter;
  search: string;
}

let recordings: SavedRecording[] = [];
let selectedId: string | undefined;
let panelMode: 'none' | 'replay' | 'compare' = 'none';
let replayResult: ReplayResult | undefined;
let compareState: CompareState | undefined;
let compareOtherId: string | undefined;

function getContainer(): HTMLElement | null {
  return document.getElementById(VIEW_ID);
}

function getSelectedRecording(): SavedRecording | undefined {
  return recordings.find((recording) => recording.id === selectedId);
}

function formatBodySize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatDateTime(timestamp: number): string {
  return `${new Date(timestamp).toLocaleDateString()} ${formatTime(timestamp)}`;
}

// ───────────────────────────── salvar a partir da Escuta ─────────────────────────────

async function readEntriesWithBodies(exchanges: CapturedExchange[]): Promise<RecordingEntry[]> {
  const entries: RecordingEntry[] = [];
  for (let start = 0; start < exchanges.length; start += BODY_READ_BATCH) {
    const batch = exchanges.slice(start, start + BODY_READ_BATCH);
    const bodiesById = await getCapturedExchangeBodiesByIds(batch.map((exchange) => exchange.id));
    for (const exchange of batch) entries.push({ exchange, bodies: bodiesById.get(exchange.id) });
  }
  return entries;
}

/** "Salvar gravação" da Escuta: pergunta o nome e salva o que o filtro mostra agora. */
export async function saveListenRecordingWithPrompt(): Promise<void> {
  const exchanges = getVisibleListenExchanges();
  if (exchanges.length === 0) {
    showToast(t('recordings.saveEmpty'), 'error');
    return;
  }
  const name = await showPromptDialog({
    title: t('recordings.saveTitle'),
    label: t('recordings.saveLabel', { count: exchanges.length }),
    defaultValue: t('recordings.defaultName', { date: formatDateTime(Date.now()) }),
    confirmLabel: t('recordings.saveConfirm'),
  });
  if (!name?.trim()) return;
  const recording = await saveRecording(name.trim(), await readEntriesWithBodies(exchanges));
  recordings = [recording, ...recordings.filter((item) => item.id !== recording.id)];
  selectedId = recording.id;
  panelMode = 'none';
  renderRecordingList();
  void renderRecordingDetail();
  showToastWithAction(t('recordings.saved', { name: recording.name, count: recording.exchangeCount }), {
    label: t('recordings.openView'), onClick: () => showPanelView('recordings'),
  });
}

// ───────────────────────────── lista ─────────────────────────────

function selectRecording(recordingId: string): void {
  if (selectedId !== recordingId) {
    panelMode = 'none';
    replayResult = undefined;
    compareState = undefined;
    compareOtherId = undefined;
  }
  selectedId = recordingId;
  renderRecordingList();
  void renderRecordingDetail();
}

function renderRecordingList(): void {
  const list = document.getElementById('recordings-list');
  if (!list) return;
  if (recordings.length === 0) {
    list.replaceChildren(createElement('div', { class: 'empty small' }, t('recordings.empty')));
    return;
  }
  const focusedId = (document.activeElement as HTMLElement | null)?.dataset?.recordingId;
  list.replaceChildren(...recordings.map((recording) => {
    const isSelected = recording.id === selectedId;
    return createElement('button', {
      type: 'button', class: `recordings-item ${isSelected ? 'is-selected' : ''}`, 'data-recording-id': recording.id,
      'aria-current': isSelected ? 'true' : undefined,
      onclick: () => selectRecording(recording.id),
      onkeydown: (e: Event) => moveFocusBetweenItems(list, '.recordings-item', e as KeyboardEvent),
    },
      createElement('span', { class: 'recordings-item-name' }, recording.name),
      createElement('span', { class: 'recordings-item-meta' },
        t('recordings.itemMeta', { count: recording.exchangeCount, date: formatDateTime(recording.createdAt) })),
    );
  }));
  if (focusedId) list.querySelector<HTMLElement>(`[data-recording-id="${CSS.escape(focusedId)}"]`)?.focus();
}

// ───────────────────────────── replay ─────────────────────────────

function renderReplayReport(result: ReplayResult): HTMLElement {
  const { report } = result;
  const skipped: string[] = [];
  if (report.skippedEngineCount) skipped.push(t('replay.skippedEngine', { count: report.skippedEngineCount }));
  if (report.skippedBinaryCount) skipped.push(t('replay.skippedBinary', { count: report.skippedBinaryCount }));
  if (report.skippedNoResponseCount) skipped.push(t('replay.skippedNoResponse', { count: report.skippedNoResponseCount }));
  if (report.skippedStreamCount) skipped.push(t('replay.skippedStream', { count: report.skippedStreamCount }));
  if (report.skippedRuleLimitCount) skipped.push(t('replay.skippedRuleLimit', { count: report.skippedRuleLimitCount }));
  const warnings: string[] = [];
  if (report.skippedLargeCount) {
    warnings.push(t('replay.warnLarge', {
      count: report.skippedLargeCount, each: formatBodySize(REPLAY_RESPONSE_SIZE_LIMIT), total: formatBodySize(REPLAY_TOTAL_SIZE_LIMIT),
    }));
  }
  if (report.truncatedCount) warnings.push(t('replay.warnTruncated', { count: report.truncatedCount }));
  if (report.timestampResponseCount) warnings.push(t('replay.warnTimestamps', { count: report.timestampResponseCount }));
  const toggleButton = createElement('button', {
    type: 'button', class: `btn ${result.isEnabled ? '' : 'btn-primary'}`, 'data-action': 'toggle-replay',
    onclick: async () => {
      const next = !result.isEnabled;
      await updateGroups((groups) => groups.map((group) => (group.id === result.groupId ? { ...group, enabled: next } : group)));
      result.isEnabled = next;
      showToast(t(next ? 'replay.enabledToast' : 'replay.disabledToast', { name: result.groupName }));
      void renderRecordingDetail();
    },
  }, createIcon(result.isEnabled ? 'square' : 'play', { tone: result.isEnabled ? 'guard' : 'outgoing' }),
  ` ${t(result.isEnabled ? 'replay.disable' : 'replay.enable')}`);
  return createElement('section', { class: 'card recordings-card', 'data-field': 'replay-report', 'aria-live': 'polite' },
    createElement('p', { class: 'status-ok', 'data-field': 'replay-summary' }, t('replay.created', {
      rules: result.ruleCount, requests: report.replayedCount, sequences: report.sequenceRuleCount, name: result.groupName,
    })),
    createElement('p', { class: 'help' }, result.isEnabled ? t('replay.isOn') : t('replay.isOff')),
    skipped.length ? createElement('p', { class: 'help', 'data-field': 'replay-skipped' }, `${t('replay.skippedTitle')} ${skipped.join(' · ')}`) : null,
    warnings.length
      ? createElement('ul', { class: 'recordings-warnings status-warn', 'data-field': 'replay-warnings' }, ...warnings.map((text) => createElement('li', {}, text)))
      : null,
    createElement('div', { class: 'row' },
      toggleButton,
      createElement('button', { type: 'button', class: 'btn', onclick: () => showPanelView('rules') }, createIcon('clipboard'), ` ${t('replay.showRules')}`),
    ),
  );
}

async function createReplay(recording: SavedRecording, form: {
  name: string; engine: RuleEngine; isStrict: boolean; isBodyMatched: boolean; isMasked: boolean;
}): Promise<void> {
  const entries = await getRecordingEntries(recording.id);
  const group = { ...createGroup(form.name), enabled: false };
  const { rules, report } = buildReplayRules(entries, {
    groupId: group.id, engine: form.engine, isStrict: form.isStrict, isBodyMatched: form.isBodyMatched, isMasked: form.isMasked,
    getRuleName: (method, url) => {
      try {
        const parsed = new URL(url);
        return `${method} ${parsed.pathname}${parsed.search}`;
      } catch {
        return `${method} ${url}`;
      }
    },
    getStrictRuleName: (origin) => t('replay.strictRuleName', { origin }),
  });
  if (report.requestRuleCount === 0) {
    showToast(t('replay.empty'), 'error');
    return;
  }
  await updateGroups((groups) => [...groups, group]);
  await updateRules((current) => [...current, ...rules]);
  replayResult = { groupId: group.id, groupName: group.name, ruleCount: rules.length, report, isEnabled: false };
  showToast(t('replay.createdToast', { name: group.name, rules: rules.length }) + (form.isMasked ? getMaskedToastSuffix() : ''));
  void renderRecordingDetail();
}

async function renderReplayForm(recording: SavedRecording): Promise<HTMLElement> {
  const entries = await getRecordingEntries(recording.id);
  const suggestedEngine = getSuggestedReplayEngine(entries);
  const nameInput = createElement('input', { type: 'text', 'data-field': 'replay-name', value: t('replay.defaultGroupName', { name: recording.name }) });
  const engineSelect = createElement('select', { 'data-field': 'replay-engine' },
    createElement('option', { value: 'page', selected: suggestedEngine === 'page' }, t('replay.enginePage')),
    createElement('option', { value: 'cdp', selected: suggestedEngine === 'cdp' }, t('replay.engineCdp')),
  );
  const radioName = `replay-unrecorded-${recording.id}`;
  const strictRadio = createElement('input', { type: 'radio', name: radioName, value: 'strict', checked: true, 'data-field': 'replay-strict' });
  const passRadio = createElement('input', { type: 'radio', name: radioName, value: 'pass', 'data-field': 'replay-pass' });
  const bodyCheckbox = createElement('input', { type: 'checkbox', checked: hasRequestBodies(entries), 'data-field': 'replay-body' });
  const maskCheckbox = createElement('input', { type: 'checkbox', checked: isSensitiveDataMaskEnabled(), 'data-field': 'replay-mask' });
  const createButton = createElement('button', {
    type: 'button', class: 'btn btn-primary', 'data-action': 'create-replay',
    onclick: async () => {
      if (!nameInput.value.trim()) {
        nameInput.focus();
        showToast(t('replay.nameRequired'), 'error');
        return;
      }
      createButton.disabled = true;
      try {
        await createReplay(recording, {
          name: nameInput.value.trim(), engine: engineSelect.value as RuleEngine, isStrict: strictRadio.checked,
          isBodyMatched: bodyCheckbox.checked, isMasked: maskCheckbox.checked,
        });
      } finally {
        createButton.disabled = false;
      }
    },
  }, createIcon('play', { tone: 'outgoing' }), ` ${t('replay.create')}`);
  const isLarge = recording.totalBodySize > REPLAY_TOTAL_SIZE_LIMIT;
  return createElement('section', { class: 'card recordings-card stack', 'data-field': 'replay-form', 'aria-labelledby': 'replay-form-title' },
    createElement('h3', { id: 'replay-form-title' }, t('replay.title')),
    createElement('p', { class: 'help' }, t('replay.intro')),
    isLarge ? createElement('p', { class: 'status-warn small' }, t('replay.warnRecordingLarge', {
      size: formatBodySize(recording.totalBodySize), total: formatBodySize(REPLAY_TOTAL_SIZE_LIMIT),
    })) : null,
    createElement('label', { class: 'field' }, t('replay.groupName'), nameInput),
    createElement('label', { class: 'field' }, t('replay.engine'), engineSelect, createElement('span', { class: 'help' }, t('replay.engineHelp'))),
    createElement('fieldset', { class: 'recordings-fieldset' },
      createElement('legend', {}, t('replay.unrecordedLegend')),
      createElement('label', { class: 'row' }, strictRadio, t('replay.strict')),
      createElement('label', { class: 'row' }, passRadio, t('replay.passThrough')),
    ),
    createElement('label', { class: 'row' }, bodyCheckbox, t('replay.matchBody')),
    createElement('label', { class: 'row' }, maskCheckbox, t('replay.mask')),
    createElement('p', { class: 'help' }, t('replay.timestampsNote')),
    createElement('div', { class: 'row' }, createButton),
  );
}

// ───────────────────────────── comparar ─────────────────────────────

function getMarkdownLabels(summary: string): CompareMarkdownLabels {
  return {
    title: t('recordings.compareTitle'),
    summary,
    kindLabels: { onlyA: t('recordings.kindOnlyA'), onlyB: t('recordings.kindOnlyB'), changed: t('recordings.kindChanged'), same: t('recordings.kindSame') },
    changeLabels: {
      status: t('recordings.changeStatus'), duration: t('recordings.changeDuration'), shape: t('recordings.changeShape'), headers: t('recordings.changeHeaders'),
    },
    diffKindLabels: getDiffKindLabels(),
    request: t('recordings.columnRequest'),
    change: t('recordings.columnChange'),
    details: t('recordings.columnDetails'),
    rootPath: t('contract.rootPath'),
    none: t('recordings.compareNoRows'),
  };
}

function getCompareSummary(state: CompareState): string {
  return t('recordings.compareSummary', {
    nameA: state.nameA, nameB: state.nameB, onlyA: state.result.counts.onlyA, onlyB: state.result.counts.onlyB,
    changed: state.result.counts.changed, same: state.result.counts.same,
  });
}

function getVisibleCompareRows(state: CompareState): CompareRow[] {
  return state.result.rows.filter((row) => isCompareRowVisible(row, state.filter, state.search));
}

function buildVisibleCompareMarkdown(state: CompareState): string {
  const markdown = buildCompareMarkdown(getVisibleCompareRows(state), state.nameA, state.nameB, getMarkdownLabels(getCompareSummary(state)));
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(markdown) : markdown;
}

function downloadMarkdownFile(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'text/markdown' });
  const link = createElement('a', { href: URL.createObjectURL(blob), download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function formatCompareSide(side: CompareSide | undefined): string {
  if (!side) return '—';
  const statuses = side.statuses.map((status) => (status === 0 ? '✕' : String(status))).join('/');
  return `${statuses}${side.medianDurationMs !== undefined ? ` · ${side.medianDurationMs} ms` : ''} · ${side.count}×`;
}

function getFilterCount(state: CompareState, filter: CompareFilter): number {
  const { counts } = state.result;
  if (filter === 'all') return state.result.rows.length;
  if (filter === 'differences') return counts.onlyA + counts.onlyB + counts.changed;
  return counts[filter];
}

function getFilterLabel(filter: CompareFilter): string {
  if (filter === 'differences') return t('recordings.filterDifferences');
  if (filter === 'all') return t('recordings.filterAll');
  return t(KIND_LABEL_KEYS[filter]);
}

function renderCompareRow(row: CompareRow): HTMLElement {
  const isMasked = isSensitiveDataMaskEnabled();
  const details = describeCompareRowDetails(row, {
    rootPath: t('contract.rootPath'),
    diffKindLabels: getDiffKindLabels(),
  });
  const changeText = row.kind === 'changed'
    ? row.changes.map((change) => (change === 'duration' && row.durationChange
      ? t(row.durationChange === 'slower' ? 'recordings.changeSlower' : 'recordings.changeFaster')
      : t(CHANGE_LABEL_KEYS[change]))).join(', ')
    : t(KIND_LABEL_KEYS[row.kind]);
  return createElement('tr', { class: `is-${row.kind}`, 'data-compare-key': row.key, 'data-compare-kind': row.kind, 'data-compare-changes': row.changes.join(',') },
    createElement('th', { scope: 'row', class: 'mono recordings-compare-key' }, isMasked ? maskSensitiveText(row.key) : row.key),
    createElement('td', {}, createElement('span', { class: `badge recordings-kind-badge is-${row.kind}` }, changeText)),
    createElement('td', { class: 'mono' }, formatCompareSide(row.a)),
    createElement('td', { class: 'mono' }, formatCompareSide(row.b)),
    createElement('td', {}, details.length
      ? createElement('details', { class: 'recordings-compare-details' },
          createElement('summary', {}, t('recordings.detailsCount', { count: details.length })),
          createElement('ul', {}, ...details.map((text) => createElement('li', { class: 'mono' }, isMasked ? maskSensitiveText(text) : text))))
      : '—'),
  );
}

function renderCompareResult(state: CompareState): HTMLElement {
  const searchInput = createElement('input', {
    type: 'search', value: state.search, placeholder: t('recordings.compareSearch'), 'aria-label': t('recordings.compareSearch'), 'data-field': 'compare-search',
    oninput: (e: Event) => {
      state.search = (e.target as HTMLInputElement).value;
      redrawCompareTable();
    },
  });
  const tableHolder = createElement('div', { class: 'recordings-compare-table-holder' });
  const filterButtons = COMPARE_FILTERS.map((filter) => createElement('button', {
    type: 'button', class: `listen-chip ${filter === state.filter ? 'is-active' : ''}`, 'aria-pressed': String(filter === state.filter),
    'data-compare-filter': filter,
    onclick: () => {
      state.filter = filter;
      filterButtons.forEach((button) => {
        const isActive = button.dataset.compareFilter === filter;
        button.classList.toggle('is-active', isActive);
        button.setAttribute('aria-pressed', String(isActive));
      });
      redrawCompareTable();
    },
  }, `${getFilterLabel(filter)} (${getFilterCount(state, filter)})`));

  function redrawCompareTable(): void {
    const visible = getVisibleCompareRows(state);
    tableHolder.replaceChildren(visible.length === 0
      ? createElement('p', { class: 'empty small' }, t('recordings.compareNoRows'))
      : createElement('table', { class: 'recordings-compare-table', 'data-row-count': String(visible.length) },
          createElement('caption', {}, t('recordings.compareTitle')),
          createElement('thead', {},
            createElement('tr', {},
              createElement('th', { scope: 'col' }, t('recordings.columnRequest')),
              createElement('th', { scope: 'col' }, t('recordings.columnChange')),
              createElement('th', { scope: 'col' }, `A · ${state.nameA}`),
              createElement('th', { scope: 'col' }, `B · ${state.nameB}`),
              createElement('th', { scope: 'col' }, t('recordings.columnDetails')),
            ),
          ),
          createElement('tbody', {}, ...visible.map(renderCompareRow)),
        ));
  }
  redrawCompareTable();
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return createElement('section', { class: 'card recordings-card stack', 'data-field': 'compare-result', 'aria-labelledby': 'compare-result-title' },
    createElement('h3', { id: 'compare-result-title' }, t('recordings.compareTitle')),
    createElement('p', { class: 'help', 'data-field': 'compare-summary' }, getCompareSummary(state)),
    createElement('div', { class: 'row wrap recordings-compare-tools' },
      createElement('div', { class: 'listen-chips', role: 'group', 'aria-label': t('recordings.compareFilters') }, ...filterButtons),
      createElement('div', { class: 'grow' }),
      searchInput,
      createElement('button', {
        type: 'button', class: 'btn', 'data-action': 'copy-compare-markdown',
        onclick: async () => {
          await navigator.clipboard.writeText(buildVisibleCompareMarkdown(state));
          showToast(t('recordings.markdownCopied') + (isSensitiveDataMaskEnabled() ? getMaskedToastSuffix() : ''));
        },
      }, createIcon('copy'), ` ${t('recordings.copyMarkdown')}`),
      createElement('button', {
        type: 'button', class: 'btn', 'data-action': 'download-compare-markdown',
        onclick: () => downloadMarkdownFile(buildVisibleCompareMarkdown(state), `webhuttbr-comparacao-${stamp}.md`),
      }, createIcon('download', { tone: 'outgoing' }), ` ${t('recordings.downloadMarkdown')}`),
    ),
    tableHolder,
  );
}

async function runCompare(recording: SavedRecording, otherId: string): Promise<void> {
  const other = recordings.find((item) => item.id === otherId);
  if (!other) return;
  const [entriesA, entriesB] = await Promise.all([getRecordingEntries(recording.id), getRecordingEntries(other.id)]);
  compareState = {
    otherId, nameA: recording.name, nameB: other.name, result: compareCaptures(entriesA, entriesB), filter: 'differences', search: '',
  };
  void renderRecordingDetail();
}

function renderCompareForm(recording: SavedRecording): HTMLElement {
  const others = recordings.filter((item) => item.id !== recording.id);
  if (others.length === 0) {
    return createElement('section', { class: 'card recordings-card', 'data-field': 'compare-form' },
      createElement('p', { class: 'help' }, t('recordings.compareNeedsTwo')));
  }
  compareOtherId = compareOtherId && others.some((item) => item.id === compareOtherId) ? compareOtherId : others[0].id;
  const otherSelect = createElement('select', {
    'data-field': 'compare-other',
    onchange: (e: Event) => { compareOtherId = (e.target as HTMLSelectElement).value; },
  }, ...others.map((item) => createElement('option', { value: item.id, selected: item.id === compareOtherId },
    `${item.name} (${formatDateTime(item.createdAt)})`)));
  return createElement('section', { class: 'card recordings-card stack', 'data-field': 'compare-form' },
    createElement('p', { class: 'help' }, t('recordings.compareIntro')),
    createElement('div', { class: 'row wrap' },
      createElement('label', { class: 'field grow' }, t('recordings.compareWith', { name: recording.name }), otherSelect),
      createElement('button', {
        type: 'button', class: 'btn btn-primary', 'data-action': 'run-compare',
        onclick: () => void runCompare(recording, otherSelect.value),
      }, createIcon('git-compare', { tone: 'incoming' }), ` ${t('recordings.compareRun')}`),
    ),
  );
}

// ───────────────────────────── detalhe ─────────────────────────────

async function renameSelectedRecording(recording: SavedRecording): Promise<void> {
  const name = await showPromptDialog({
    title: t('recordings.renameTitle'), label: t('recordings.saveLabelShort'), defaultValue: recording.name, confirmLabel: t('recordings.renameConfirm'),
  });
  if (!name?.trim()) return;
  await renameRecording(recording.id, name.trim());
  recording.name = name.trim();
  renderRecordingList();
  void renderRecordingDetail();
}

async function removeSelectedRecording(recording: SavedRecording): Promise<void> {
  if (!await showConfirmDialog({
    title: t('recordings.removeTitle'), message: t('recordings.removeMessage', { name: recording.name }), confirmLabel: t('dialog.erase'), tone: 'danger',
  })) return;
  await removeRecording(recording.id);
  recordings = recordings.filter((item) => item.id !== recording.id);
  selectedId = recordings[0]?.id;
  panelMode = 'none';
  compareState = undefined;
  replayResult = undefined;
  renderRecordingList();
  void renderRecordingDetail();
}

function setPanelMode(mode: typeof panelMode): void {
  panelMode = panelMode === mode ? 'none' : mode;
  void renderRecordingDetail().then(() => {
    // Abriu um formulário: o foco vai para o 1º campo dele; fechou: fica no botão que abriu.
    const firstField = panelMode === 'replay' ? '[data-field="replay-name"]' : '[data-field="compare-other"]';
    const target = panelMode === 'none' ? `[data-action="open-${mode}"]` : firstField;
    getContainer()?.querySelector<HTMLElement>(target)?.focus();
  });
}

let detailGeneration = 0;

async function renderRecordingDetail(): Promise<void> {
  const container = document.getElementById('recordings-detail');
  if (!container) return;
  const generation = ++detailGeneration;
  const recording = getSelectedRecording();
  if (!recording) {
    container.replaceChildren(createElement('div', { class: 'empty' },
      createElement('p', {}, t('recordings.emptyDetail')),
      createElement('p', { class: 'small' }, t('recordings.emptyDetailTip')),
    ));
    return;
  }
  const modeButton = (mode: 'replay' | 'compare', icon: 'play' | 'git-compare', labelKey: TranslationKey) => createElement('button', {
    type: 'button', class: `btn ${panelMode === mode ? 'btn-primary' : ''}`, 'data-action': `open-${mode}`, 'aria-expanded': String(panelMode === mode),
    onclick: () => setPanelMode(mode),
  }, createIcon(icon, { tone: 'outgoing' }), ` ${t(labelKey)}`);

  const sections: (HTMLElement | null)[] = [
    createElement('section', { class: 'recordings-head stack' },
      createElement('div', { class: 'row wrap' },
        createElement('h2', { class: 'grow', 'data-field': 'recording-name' }, recording.name),
        createElement('button', { type: 'button', class: 'btn', 'data-action': 'rename-recording', onclick: () => void renameSelectedRecording(recording) },
          createIcon('pencil'), ` ${t('recordings.rename')}`),
        createElement('button', { type: 'button', class: 'btn', 'data-action': 'remove-recording', onclick: () => void removeSelectedRecording(recording) },
          createIcon('trash', { tone: 'guard' }), ` ${t('recordings.remove')}`),
      ),
      createElement('p', { class: 'help' }, t('recordings.detailMeta', {
        count: recording.exchangeCount, date: formatDateTime(recording.createdAt), size: formatBodySize(recording.totalBodySize),
      })),
      recording.origins.length ? createElement('p', { class: 'mono small muted' }, recording.origins.join(' · ')) : null,
      createElement('div', { class: 'row wrap' },
        modeButton('replay', 'play', 'replay.open'),
        modeButton('compare', 'git-compare', 'recordings.compareOpen'),
      ),
    ),
  ];
  if (panelMode === 'replay') {
    sections.push(await renderReplayForm(recording));
    if (replayResult) sections.push(renderReplayReport(replayResult));
  } else if (panelMode === 'compare') {
    sections.push(renderCompareForm(recording));
    if (compareState) sections.push(renderCompareResult(compareState));
  }
  if (generation !== detailGeneration) return;
  const scrollTop = container.scrollTop;
  container.replaceChildren(...sections.filter((section): section is HTMLElement => section !== null));
  container.scrollTop = scrollTop;
}

// ───────────────────────────── início ─────────────────────────────

function renderRecordingsHeader(): void {
  document.getElementById('recordings-head')?.replaceChildren(
    createElement('div', { class: 'grow' },
      createElement('h2', {}, t('recordings.title')),
      createElement('p', { class: 'log-subtitle' }, t('recordings.subtitle')),
    ),
  );
}

export async function refreshRecordings(): Promise<void> {
  recordings = await getRecordings().catch(() => []);
  if (selectedId && !recordings.some((recording) => recording.id === selectedId)) selectedId = undefined;
  selectedId ??= recordings[0]?.id;
  renderRecordingList();
  await renderRecordingDetail();
}

/** Redesenha no idioma atual. */
export function redrawRecordingsView(): void {
  renderRecordingsHeader();
  renderRecordingList();
  void renderRecordingDetail();
}

export async function initRecordingsView(): Promise<void> {
  const view = document.getElementById(VIEW_ID);
  if (!view) return;
  const sidebar = createElement('aside', { class: 'recordings-sidebar' },
    createElement('div', { class: 'log-head recordings-sidebar-head', id: 'recordings-head' }),
    createElement('div', { id: 'recordings-list', class: 'recordings-list' }),
  );
  const layout = createElement('div', { class: 'recordings-layout' },
    sidebar,
    createElement('section', { id: 'recordings-detail', class: 'recordings-detail' }),
  );
  sidebar.append(createPaneResizer({
    paneId: 'recordingsList', container: layout, getPane: () => sidebar, cssVariable: '--recordings-list-width', edge: 'end',
    labelKey: 'paneResizer.recordings',
  }));
  view.replaceChildren(layout);
  renderRecordingsHeader();
  getElementById('listen-save-recording').addEventListener('click', () => void saveListenRecordingWithPrompt());
  // Outra janela do painel pode ter salvo ou excluído gravações: relê ao abrir a aba.
  document.querySelector('.app-rail .rail-item[data-view="recordings"]')?.addEventListener('click', () => void refreshRecordings());
  registerCommandProvider('recordings', () => [
    {
      id: 'recordings.saveFromListen', category: 'listen', icon: 'archive', iconTone: 'outgoing', title: t('commandPalette.saveRecording'),
      keywords: ['recording', 'gravação', 'salvar', 'replay', 'offline'],
      run: () => saveListenRecordingWithPrompt(),
    },
    {
      id: 'recordings.open', category: 'listen', icon: 'git-compare', iconTone: 'incoming', title: t('commandPalette.openRecordings'),
      keywords: ['recordings', 'compare', 'comparar', 'replay', 'diff'],
      run: () => showPanelView('recordings'),
    },
  ]);
  await refreshRecordings();
}
