/**
 * Seção "Asserções" da Escuta: lista e editor das verificações que rodam sobre o tráfego gravado
 * (status, tempo, header, campo JSON, texto no body). Salva sozinho a cada alteração. A avaliação
 * e os selos da lista ficam em listen-view.ts; as frases dos checks, em describeAssertionCheck.
 */
import { showConfirmDialog } from '../shared/app-dialog';
import { createElement, getElementById, showToast } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { URL_MATCH_TYPES } from '../shared/match';
import { stringifyWithSortedKeys } from '../shared/stable-json';
import {
  STORAGE_KEYS, getTrafficAssertions, removeTrafficAssertion, saveTrafficAssertion, updateTrafficAssertions,
} from '../shared/storage';
import {
  ASSERTION_CHECK_TYPES, JSON_VALUE_TYPES, createAssertionCheck, createEmptyTrafficAssertion, isAssertionCheckValid,
  mergeStoredContractSamples,
} from '../shared/traffic-assertions';
import type { AssertionCheck, AssertionCheckResult, JsonValueType, TrafficAssertion, UrlMatchType } from '../shared/types';
import { describeJsonShapeCheck, renderJsonShapeCheckFields } from './json-contract';
import { renderAssertionNotificationSettings, renderAssertionNotifyToggle, watchAssertionNotificationSettings } from './assertion-notify-settings';

export interface AssertionsPanelOptions {
  /** A lista mudou (salva aqui, importada ou em outra janela): a escuta reavalia o tráfego. */
  onAssertionsChanged: (assertions: TrafficAssertion[]) => void;
  /** Trocas gravadas que falham nesta asserção (contagem ao lado do nome). */
  getFailedExchangeCount: (assertionId: string) => number;
}

const SAVE_DELAY_MS = 400;

const CHECK_TYPE_LABELS: Record<AssertionCheck['type'], TranslationKey> = {
  status: 'assertions.checkStatus',
  duration: 'assertions.checkDuration',
  header: 'assertions.checkHeader',
  jsonField: 'assertions.checkJsonField',
  bodyContains: 'assertions.checkBodyContains',
  jsonShape: 'assertions.checkJsonShape',
};

const MATCH_TYPE_LABELS: Record<UrlMatchType, TranslationKey> = {
  contains: 'match.contains',
  startsWith: 'match.startsWith',
  equals: 'match.equals',
  wildcard: 'match.wildcard',
  regex: 'match.regex',
};

let options: AssertionsPanelOptions;
let assertions: TrafficAssertion[] = [];
let selectedAssertionId: string | undefined;
/** Cópia em edição da asserção selecionada (o salvamento automático grava esta). */
let draft: TrafficAssertion | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let isOpen = false;

// ───────────────────────────── frases dos checks ─────────────────────────────

/** "Status em 2xx", "Tempo < 500 ms", "Campo data.id presente"… (lista do editor e cartão do inspetor). */
export function describeAssertionCheck(check: AssertionCheck): string {
  switch (check.type) {
    case 'status':
      return t('assertions.describeStatus', { statuses: check.statuses.trim() || '?' });
    case 'duration':
      return t('assertions.describeDuration', { ms: check.maxMs });
    case 'header':
      return check.value.trim()
        ? t('assertions.describeHeaderValue', { name: check.name, value: check.value })
        : t('assertions.describeHeaderPresent', { name: check.name });
    case 'jsonField':
      if (check.condition === 'type') return t('assertions.describeJsonType', { path: check.path, type: check.valueType ?? '?' });
      if (check.condition === 'equals') return t('assertions.describeJsonEquals', { path: check.path, value: check.value ?? '' });
      return t('assertions.describeJsonExists', { path: check.path });
    case 'bodyContains':
      return t('assertions.describeBodyContains', { text: check.text });
    case 'jsonShape':
      return describeJsonShapeCheck(check);
  }
}

/** Motivo da falha: "veio 404", "levou 812 ms", "campo ausente"… Vazio quando passou. */
export function describeAssertionFailure(check: AssertionCheck, result: AssertionCheckResult): string {
  if (result.passed) return '';
  if (result.reason) return t(`assertions.reason.${result.reason}` as TranslationKey);
  if (check.type === 'duration' && result.actual !== undefined) return t('assertions.reasonTook', { ms: result.actual });
  if (check.type === 'bodyContains') return t('assertions.reasonTextNotFound');
  if (check.type === 'jsonShape') return t('contract.diffCount', { count: result.diffs?.length ?? 0 });
  return result.actual !== undefined ? t('assertions.reasonGot', { value: result.actual }) : '';
}

// ───────────────────────────── salvar ─────────────────────────────

function saveDraftNow(): void {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!draft) return;
  const toSave = draft;
  const index = assertions.findIndex((assertion) => assertion.id === toSave.id);
  if (index >= 0) assertions[index] = structuredClone(toSave);
  options.onAssertionsChanged(assertions);
  // Grava por cima do que está no storage, mas sem perder amostra de contrato combinada depois que o rascunho foi copiado.
  void updateTrafficAssertions((current) => {
    const position = current.findIndex((assertion) => assertion.id === toSave.id);
    const updated = { ...mergeStoredContractSamples(toSave, current[position]), updatedAt: Date.now() };
    return position >= 0 ? current.map((assertion, at) => (at === position ? updated : assertion)) : [...current, updated];
  });
}

/** Digitação: grava depois de uma pausa. Lista e contagens acompanham na hora. */
function scheduleDraftSave(): void {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDraftNow, SAVE_DELAY_MS);
  renderAssertionList();
}

/** Mudança de estrutura (check novo, tipo trocado): grava já e redesenha o editor. */
function commitDraftStructure(): void {
  saveDraftNow();
  renderAssertionsPanel();
}

// ───────────────────────────── lista ─────────────────────────────

function selectAssertion(assertionId: string | undefined): void {
  if (draft && saveTimer !== undefined) saveDraftNow();
  selectedAssertionId = assertionId;
  const selected = assertions.find((assertion) => assertion.id === assertionId);
  draft = selected ? structuredClone(selected) : undefined;
  renderAssertionsPanel();
}

function renderAssertionListItem(assertion: TrafficAssertion): HTMLElement {
  const current = assertion.id === draft?.id ? draft : assertion;
  const failedCount = options.getFailedExchangeCount(assertion.id);
  return createElement('div', {
    class: `listen-assertion-item ${assertion.id === selectedAssertionId ? 'is-selected' : ''} ${current.enabled ? '' : 'is-disabled'}`,
    role: 'button',
    tabindex: '0',
    'data-assertion-id': assertion.id,
    onclick: () => selectAssertion(assertion.id),
    onkeydown: (e: Event) => {
      if (e instanceof KeyboardEvent && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        selectAssertion(assertion.id);
      }
    },
  },
    createElement('div', { class: 'listen-assertion-item-top' },
      createElement('strong', { class: 'listen-assertion-item-name' }, current.name.trim() || t('assertions.unnamed')),
      failedCount > 0
        ? createElement('span', { class: 'listen-assertion-badge', title: t('assertions.failedExchangesTitle', { count: failedCount }) }, `✕ ${failedCount}`)
        : null,
      current.enabled ? null : createElement('span', { class: 'badge' }, t('assertions.disabled')),
    ),
    createElement('div', { class: 'listen-assertion-item-url' }, current.match.url || t('assertions.noUrl')),
  );
}

function renderAssertionList(): void {
  const list = document.getElementById('listen-assertions-list');
  if (!list) return;
  list.replaceChildren(
    ...(assertions.length
      ? assertions.map(renderAssertionListItem)
      : [createElement('div', { class: 'muted small listen-assertions-empty' }, t('assertions.empty'))]),
  );
  renderAssertionsToggle();
}

// ───────────────────────────── editor ─────────────────────────────

function renderTextInput(className: string, value: string, placeholder: string, onValue: (value: string) => void): HTMLInputElement {
  return createElement('input', {
    type: 'text', class: `mono ${className}`, value, placeholder, spellcheck: 'false',
    oninput: (e: Event) => { onValue((e.target as HTMLInputElement).value); scheduleDraftSave(); },
  });
}

function renderCheckFields(check: AssertionCheck): HTMLElement[] {
  switch (check.type) {
    case 'status':
      return [renderTextInput('assertion-check-statuses', check.statuses, '200, 2xx, 500-504', (value) => { check.statuses = value; })];
    case 'duration':
      return [
        createElement('span', { class: 'muted small' }, '<'),
        createElement('input', {
          type: 'number', class: 'mono assertion-check-duration', min: 1, value: check.maxMs,
          oninput: (e: Event) => { check.maxMs = Number((e.target as HTMLInputElement).value) || 0; scheduleDraftSave(); },
        }),
        createElement('span', { class: 'muted small' }, 'ms'),
      ];
    case 'header':
      return [
        renderTextInput('assertion-check-header-name', check.name, 'content-type', (value) => { check.name = value; }),
        renderTextInput('assertion-check-header-value', check.value, t('assertions.headerValuePlaceholder'), (value) => { check.value = value; }),
      ];
    case 'jsonField':
      return [
        renderTextInput('assertion-check-json-path', check.path, 'data.items[0].id', (value) => { check.path = value; }),
        createElement('select', {
          class: 'assertion-check-json-condition',
          onchange: (e: Event) => {
            const condition = (e.target as HTMLSelectElement).value as 'exists' | 'type' | 'equals';
            check.condition = condition;
            if (condition === 'type') check.valueType ??= 'string';
            else delete check.valueType;
            if (condition === 'equals') check.value ??= '';
            else delete check.value;
            commitDraftStructure();
          },
        },
          createElement('option', { value: 'exists', selected: check.condition === 'exists' }, t('assertions.jsonExists')),
          createElement('option', { value: 'type', selected: check.condition === 'type' }, t('assertions.jsonType')),
          createElement('option', { value: 'equals', selected: check.condition === 'equals' }, t('assertions.jsonEquals')),
        ),
        check.condition === 'type'
          ? createElement('select', {
              class: 'assertion-check-json-type',
              onchange: (e: Event) => { check.valueType = (e.target as HTMLSelectElement).value as JsonValueType; scheduleDraftSave(); },
            }, ...JSON_VALUE_TYPES.map((type) => createElement('option', { value: type, selected: check.valueType === type }, type)))
          : null,
        check.condition === 'equals'
          ? renderTextInput('assertion-check-json-value', check.value ?? '', t('assertions.jsonValuePlaceholder'), (value) => { check.value = value; })
          : null,
      ].filter((element): element is HTMLInputElement | HTMLSelectElement => element !== null);
    case 'bodyContains':
      return [renderTextInput('assertion-check-text', check.text, t('assertions.bodyTextPlaceholder'), (value) => { check.text = value; })];
    case 'jsonShape':
      return renderJsonShapeCheckFields(check, draft?.name ?? '');
  }
}

function renderCheckRow(current: TrafficAssertion, check: AssertionCheck, index: number): HTMLElement {
  return createElement('div', {
    class: `listen-assertion-check ${isAssertionCheckValid(check) ? '' : 'is-invalid'}`,
    title: isAssertionCheckValid(check) ? '' : t('assertions.checkIncomplete'),
  },
    createElement('select', {
      class: 'assertion-check-type',
      onchange: (e: Event) => {
        current.checks[index] = createAssertionCheck((e.target as HTMLSelectElement).value as AssertionCheck['type']);
        commitDraftStructure();
      },
    // Contrato só nasce de uma resposta gravada: o tipo só aparece no check que já é de contrato.
    }, ...(check.type === 'jsonShape' ? [...ASSERTION_CHECK_TYPES, check.type] : ASSERTION_CHECK_TYPES).map((type) => createElement('option', { value: type, selected: type === check.type }, t(CHECK_TYPE_LABELS[type])))),
    ...renderCheckFields(check),
    createElement('div', { class: 'grow' }),
    createElement('button', {
      type: 'button', class: 'btn btn-icon btn-danger', title: t('assertions.removeCheck'),
      onclick: () => { current.checks.splice(index, 1); commitDraftStructure(); },
    }, createIcon('x')),
  );
}

function renderAssertionEditor(): HTMLElement {
  const current = draft;
  if (!current) return createElement('div', { class: 'muted small listen-assertions-empty' }, t('assertions.selectHint'));
  return createElement('div', { class: 'stack listen-assertion-editor' },
    createElement('div', { class: 'row' },
      createElement('input', {
        type: 'text', class: 'grow assertion-name', value: current.name, placeholder: t('assertions.namePlaceholder'),
        oninput: (e: Event) => { current.name = (e.target as HTMLInputElement).value; scheduleDraftSave(); },
      }),
      createElement('label', { class: 'check small' },
        createElement('label', { class: 'switch' },
          createElement('input', {
            type: 'checkbox', class: 'assertion-enabled', checked: current.enabled,
            onchange: (e: Event) => { current.enabled = (e.target as HTMLInputElement).checked; commitDraftStructure(); },
          }),
          createElement('span'),
        ),
        t('assertions.enabled'),
      ),
      renderAssertionNotifyToggle(current, commitDraftStructure),
      createElement('button', {
        type: 'button', class: 'btn btn-icon btn-danger', title: t('assertions.remove'),
        onclick: async () => {
          const isConfirmed = await showConfirmDialog({
            title: t('assertions.remove'),
            message: t('assertions.confirmRemove', { name: current.name || t('assertions.unnamed') }),
            confirmLabel: t('dialog.erase'),
            tone: 'danger',
          });
          if (!isConfirmed) return;
          if (saveTimer !== undefined) clearTimeout(saveTimer);
          saveTimer = undefined;
          assertions = assertions.filter((assertion) => assertion.id !== current.id);
          draft = undefined;
          selectedAssertionId = undefined;
          options.onAssertionsChanged(assertions);
          renderAssertionsPanel();
          await removeTrafficAssertion(current.id);
        },
      }, createIcon('trash')),
    ),
    createElement('div', { class: 'row' },
      createElement('select', {
        class: 'assertion-match-type',
        onchange: (e: Event) => { current.match.matchType = (e.target as HTMLSelectElement).value as UrlMatchType; scheduleDraftSave(); },
      }, ...URL_MATCH_TYPES.map((type) => createElement('option', { value: type, selected: type === current.match.matchType }, t(MATCH_TYPE_LABELS[type])))),
      renderTextInput('grow assertion-url', current.match.url, t('assertions.urlPlaceholder'), (value) => { current.match.url = value; }),
      renderTextInput('assertion-methods', current.match.methods.join(', '), t('assertions.methodsPlaceholder'), (value) => {
        current.match.methods = value.split(/[\s,]+/).map((method) => method.trim().toUpperCase()).filter(Boolean);
      }),
    ),
    createElement('span', { class: 'editor-label' }, t('assertions.checksTitle')),
    ...current.checks.map((check, index) => renderCheckRow(current, check, index)),
    current.checks.length === 0 ? createElement('div', { class: 'muted small' }, t('assertions.noChecks')) : null,
    createElement('button', {
      type: 'button', class: 'btn kv-add-button assertion-add-check',
      onclick: () => { current.checks.push(createAssertionCheck('status')); commitDraftStructure(); },
    }, createIcon('plus'), ` ${t('assertions.addCheck')}`),
  );
}

// ───────────────────────────── seção ─────────────────────────────

function renderAssertionsToggle(): void {
  const toggle = document.getElementById('listen-assertions-toggle');
  if (!toggle) return;
  toggle.classList.toggle('is-active', isOpen);
  toggle.setAttribute('aria-expanded', String(isOpen));
  toggle.replaceChildren(createIcon('shield-check', { tone: 'guard' }), ` ${t('assertions.toggle', { count: assertions.length })}`);
}

function renderAssertionsPanel(): void {
  const container = getElementById('listen-assertions');
  container.classList.toggle('hidden', !isOpen);
  renderAssertionsToggle();
  if (!isOpen) return;
  container.replaceChildren(
    createElement('div', { class: 'listen-assertions-head' },
      createElement('div', { class: 'stack listen-assertions-heading' },
        createElement('h3', { class: 'listen-card-title' }, t('assertions.title')),
        createElement('span', { class: 'help' }, t('assertions.help')),
        renderAssertionNotificationSettings(),
      ),
      createElement('button', {
        type: 'button', class: 'listen-action-button listen-action-button-primary', 'data-action': 'new-assertion',
        onclick: () => void createAssertion(createEmptyTrafficAssertion({ name: t('assertions.defaultName') })),
      }, createIcon('plus'), ` ${t('assertions.new')}`),
    ),
    createElement('div', { class: 'listen-assertions-body' },
      createElement('div', { id: 'listen-assertions-list', class: 'listen-assertions-list' }),
      renderAssertionEditor(),
    ),
  );
  renderAssertionList();
}

/** Grava uma asserção nova, abre a seção e já a deixa no editor. */
export async function createAssertion(assertion: TrafficAssertion): Promise<void> {
  if (draft && saveTimer !== undefined) saveDraftNow();
  assertions = [...assertions, assertion];
  isOpen = true;
  selectedAssertionId = assertion.id;
  draft = structuredClone(assertion);
  options.onAssertionsChanged(assertions);
  renderAssertionsPanel();
  await saveTrafficAssertion(assertion);
  getElementById('listen-assertions').scrollIntoView({ block: 'nearest' });
  showToast(t('assertions.created', { name: assertion.name }));
}

/** Contagens de falha mudaram (a escuta reavaliou): só a lista é redesenhada (o editor mantém o foco). */
export function refreshAssertionFailureCounts(): void {
  if (isOpen) renderAssertionList();
}

export function getTrafficAssertionsInPanel(): TrafficAssertion[] {
  return assertions;
}

/** Redesenha no idioma atual. */
export function redrawAssertionsPanel(): void {
  renderAssertionsPanel();
}

export async function initAssertionsPanel(panelOptions: AssertionsPanelOptions): Promise<void> {
  options = panelOptions;
  assertions = await getTrafficAssertions();
  await watchAssertionNotificationSettings(() => renderAssertionsPanel());
  getElementById('listen-assertions-toggle').addEventListener('click', () => {
    isOpen = !isOpen;
    renderAssertionsPanel();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.trafficAssertions in changes)) return;
    const next = (changes[STORAGE_KEYS.trafficAssertions].newValue as TrafficAssertion[] | undefined) ?? [];
    // Eco do salvamento daqui: a lista já está certa; só redesenha o editor se a asserção mudou fora.
    const stored = next.find((assertion) => assertion.id === selectedAssertionId);
    // Amostra de contrato combinada com o rascunho ainda por salvar: entra no rascunho (no mesmo
    // array, que o editor aberto usa) para o salvamento automático não apagá-la.
    if (draft && saveTimer !== undefined) {
      const merged = mergeStoredContractSamples(draft, stored);
      if (merged !== draft) draft.checks.splice(0, draft.checks.length, ...merged.checks);
    }
    const isEditorStale = !!draft && saveTimer === undefined
      && (!stored || stringifyWithSortedKeys({ ...stored, updatedAt: 0 }) !== stringifyWithSortedKeys({ ...draft, updatedAt: 0 }));
    assertions = next;
    if (isEditorStale) {
      draft = stored ? structuredClone(stored) : undefined;
      if (!stored) selectedAssertionId = undefined;
      renderAssertionsPanel();
    } else {
      renderAssertionList();
    }
    options.onAssertionsChanged(assertions);
  });

  renderAssertionsPanel();
  options.onAssertionsChanged(assertions);
}
