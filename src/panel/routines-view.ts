/**
 * Tela "Roteiros" do painel: lista de roteiros de teste à esquerda; à direita, o editor de passos
 * (arrastar pela alça ou Alt+↑/↓, botões ↑/↓), a execução com progresso passo a passo (cancelar,
 * passo manual com Passou/Falhou) e o histórico com exportação em Markdown.
 *
 * Tipos e storage: src/shared/test-routines.ts. Execução: src/shared/test-routine-runner.ts com as
 * dependências reais de routine-runtime.ts (que restauram grupos/ambiente/viagem/escuta no fim).
 */
import { showConfirmDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, focusElementByKey, getElementById, getFocusedElementKey, showToast } from '../shared/dom';
import { getCurrentLanguage, t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { getPersonas, type SitePersona } from '../shared/personas';
import { STORAGE_KEYS, getEnvironments, getGroups, getTrafficAssertions } from '../shared/storage';
import { type RoutineProgressEvent, runTestRoutine } from '../shared/test-routine-runner';
import {
  ROUTINE_NAME_MAX_LENGTH, ROUTINE_STEP_TYPES, ROUTINE_WAIT_MAX_MS, type RoutineRequestMatch, type RoutineRun, type RoutineStep,
  type RoutineStepResult, type RoutineStepType, type TestRoutine,
  buildRoutineRunMarkdown, clearRoutineRuns, createRoutineStep, createTestRoutine, describeRoutineStep, formatRoutineDuration,
  getRoutineRuns, getRoutineStepProblem, getTestRoutines, saveRoutineRun, updateTestRoutines,
} from '../shared/test-routines';
import { getTimeTravelPresets } from '../shared/time-travel-store';
import type { TimeTravelPreset } from '../shared/time-travel';
import type { Environment, RuleGroup, TrafficAssertion, UrlMatchType } from '../shared/types';
import { registerCommandProvider, showPanelView } from './command-registry';
import { createPaneResizer } from './pane-resizer';
import { createRoutineRuntime } from './routine-runtime';

const STEP_DRAG_TYPE = 'application/x-webhuttbr-routine-step';
const SAVE_DELAY_MS = 400;
const METHODS = ['', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MATCH_TYPES: UrlMatchType[] = ['contains', 'startsWith', 'equals', 'wildcard', 'regex'];

const STEP_TYPE_KEYS: Record<RoutineStepType, TranslationKey> = {
  setGroup: 'routines.stepType.setGroup',
  setEnvironment: 'routines.stepType.setEnvironment',
  timeTravel: 'routines.stepType.timeTravel',
  persona: 'routines.stepType.persona',
  openUrl: 'routines.stepType.openUrl',
  reloadTab: 'routines.stepType.reloadTab',
  wait: 'routines.stepType.wait',
  waitForRequest: 'routines.stepType.waitForRequest',
  expectRequest: 'routines.stepType.expectRequest',
  checkAssertions: 'routines.stepType.checkAssertions',
  manual: 'routines.stepType.manual',
};

/** Itens que os passos podem escolher (lidos ao abrir a tela e ao mudar). */
interface RoutineChoices {
  groups: RuleGroup[];
  environments: Environment[];
  presets: TimeTravelPreset[];
  personas: SitePersona[];
  assertions: TrafficAssertion[];
}

interface ActiveRun {
  routineId: string;
  controller: AbortController;
  /** Resultado de cada passo já terminado, pela posição. */
  results: Array<RoutineStepResult | undefined>;
  currentIndex?: number;
  tabId?: number;
  manual?: { instruction: string; answer: (isPassed: boolean) => void };
}

let routines: TestRoutine[] = [];
let runs: RoutineRun[] = [];
let choices: RoutineChoices = { groups: [], environments: [], presets: [], personas: [], assertions: [] };
let selectedRoutineId: string | undefined;
let activeRun: ActiveRun | undefined;
/** Última execução mostrada no cartão de resultado (some ao trocar de roteiro). */
let lastRunId: string | undefined;
let isViewVisible = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingSave: TestRoutine | undefined;

function getSelectedRoutine(): TestRoutine | undefined {
  return routines.find((routine) => routine.id === selectedRoutineId);
}

// ───────────────────────────── gravação ─────────────────────────────

function flushRoutineSave(): void {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
  const routine = pendingSave;
  pendingSave = undefined;
  if (routine) void updateTestRoutines((list) => list.map((item) => (item.id === routine.id ? routine : item)));
}

/** Troca o roteiro na memória e grava logo depois (digitação não grava a cada tecla). */
function changeSelectedRoutine(change: (routine: TestRoutine) => TestRoutine, options: { redraw?: boolean } = {}): void {
  const routine = getSelectedRoutine();
  if (!routine) return;
  const next = { ...change(routine), updatedAt: Date.now() };
  routines = routines.map((item) => (item.id === next.id ? next : item));
  pendingSave = next;
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushRoutineSave, SAVE_DELAY_MS);
  renderRoutineList();
  if (options.redraw) renderRoutineDetail();
}

function changeStep(stepId: string, change: (step: RoutineStep) => RoutineStep, options: { redraw?: boolean } = {}): void {
  changeSelectedRoutine((routine) => ({ ...routine, steps: routine.steps.map((step) => (step.id === stepId ? change(step) : step)) }), options);
}

function moveStep(stepId: string, toIndex: number): void {
  changeSelectedRoutine((routine) => {
    const from = routine.steps.findIndex((step) => step.id === stepId);
    if (from < 0 || toIndex < 0 || toIndex >= routine.steps.length || from === toIndex) return routine;
    const steps = [...routine.steps];
    const [moved] = steps.splice(from, 1);
    steps.splice(toIndex, 0, moved);
    return { ...routine, steps };
  }, { redraw: true });
}

async function createRoutineWithPrompt(): Promise<void> {
  const name = await showPromptDialog({
    title: t('routines.newTitle'), label: t('routines.nameLabel'), confirmLabel: t('routines.create'),
    validate: (value) => (value ? undefined : t('routines.nameRequired')),
  });
  if (!name) return;
  const routine = createTestRoutine(name.slice(0, ROUTINE_NAME_MAX_LENGTH));
  routine.steps = [createRoutineStep('openUrl')];
  routines = await updateTestRoutines((list) => [...list, routine]);
  selectedRoutineId = routine.id;
  lastRunId = undefined;
  renderRoutinesView();
  focusElementByKey(getElementById('routines-detail'), 'routine-name');
}

async function duplicateRoutine(routine: TestRoutine): Promise<void> {
  flushRoutineSave();
  const copy: TestRoutine = {
    ...createTestRoutine(t('routines.copyName', { name: routine.name }).slice(0, ROUTINE_NAME_MAX_LENGTH)),
    steps: routine.steps.map((step) => ({ ...step, id: crypto.randomUUID() })),
  };
  routines = await updateTestRoutines((list) => [...list, copy]);
  selectedRoutineId = copy.id;
  lastRunId = undefined;
  renderRoutinesView();
  showToast(t('routines.duplicated', { name: copy.name }));
}

async function removeRoutineWithConfirm(routine: TestRoutine): Promise<void> {
  const isConfirmed = await showConfirmDialog({
    title: t('routines.removeTitle', { name: routine.name }), message: t('routines.removeMessage'), confirmLabel: t('routines.remove'), tone: 'danger',
  });
  if (!isConfirmed) return;
  if (pendingSave?.id === routine.id) pendingSave = undefined;
  routines = await updateTestRoutines((list) => list.filter((item) => item.id !== routine.id));
  await clearRoutineRuns(routine.id);
  runs = runs.filter((run) => run.routineId !== routine.id);
  selectedRoutineId = routines[0]?.id;
  lastRunId = undefined;
  renderRoutinesView();
  focusElementByKey(getElementById('routines-view'), 'routine-new');
}

// ───────────────────────────── execução ─────────────────────────────

/** Roda o roteiro (um por vez). Usado pelo botão e pela paleta de comandos. */
export async function runRoutineById(routineId: string): Promise<void> {
  flushRoutineSave();
  const routine = routines.find((item) => item.id === routineId);
  if (!routine || activeRun) {
    if (activeRun) showToast(t('routines.alreadyRunning'), 'error');
    return;
  }
  if (!routine.steps.length) {
    showToast(t('routines.noSteps'), 'error');
    return;
  }
  selectedRoutineId = routine.id;
  lastRunId = undefined;
  const run: ActiveRun = { routineId: routine.id, controller: new AbortController(), results: routine.steps.map(() => undefined) };
  activeRun = run;
  renderRoutinesView();
  focusElementByKey(getElementById('routines-detail'), 'routine-cancel');
  const runtime = createRoutineRuntime({
    onTabOpened: (tabId) => {
      run.tabId = tabId;
      renderRunCard();
    },
    askManualStep: (instruction, _tabId, signal) => new Promise<boolean>((resolve, reject) => {
      const onAbort = () => {
        run.manual = undefined;
        reject(new DOMException('cancelled', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      run.manual = {
        instruction,
        answer: (isPassed) => {
          signal.removeEventListener('abort', onAbort);
          run.manual = undefined;
          renderRunCard();
          resolve(isPassed);
        },
      };
      renderRunCard();
      focusElementByKey(getElementById('routines-detail'), 'manual-pass');
    }),
  });
  const onProgress = (event: RoutineProgressEvent) => {
    if (event.type === 'stepStarted') run.currentIndex = event.index;
    else run.results[event.index] = event.result;
    renderRunCard();
  };
  const result = await runTestRoutine(routine, runtime, { signal: run.controller.signal, onProgress });
  await saveRoutineRun(result).catch(() => undefined);
  runs = [result, ...runs.filter((item) => item.id !== result.id)];
  activeRun = undefined;
  lastRunId = result.id;
  renderRoutinesView();
  focusElementByKey(getElementById('routines-detail'), `run-copy:${result.id}`);
  showToast(t(`routines.runToast.${result.status}`, { name: routine.name }), result.status === 'passed' ? 'ok' : 'error');
}

async function copyRunMarkdown(run: RoutineRun): Promise<void> {
  try {
    await navigator.clipboard.writeText(buildRoutineRunMarkdown(run, getCurrentLanguage()));
    showToast(t('routines.markdownCopied'));
  } catch (error) {
    showToast(String(error), 'error');
  }
}

function downloadRunMarkdown(run: RoutineRun): void {
  const blob = new Blob([buildRoutineRunMarkdown(run, getCurrentLanguage())], { type: 'text/markdown' });
  const stamp = new Date(run.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const link = createElement('a', { href: URL.createObjectURL(blob), download: `webhuttbr-roteiro-${stamp}.md` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function showRunTab(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    showToast(t('routines.tabClosed'), 'error');
  }
}

// ───────────────────────────── desenho: lista ─────────────────────────────

function getLastRun(routineId: string): RoutineRun | undefined {
  return runs.find((run) => run.routineId === routineId);
}

function createRunStatusBadge(status: RoutineRun['status'] | 'running'): HTMLElement {
  const icon = status === 'passed' ? 'circle-check' : status === 'failed' ? 'circle-x' : status === 'running' ? 'circle-dot' : 'square';
  return createElement('span', { class: `routine-status is-${status}` },
    createIcon(icon, { size: 12 }), ` ${t(status === 'running' ? 'routines.running' : `routines.runStatus.${status}`)}`);
}

function renderRoutineList(): void {
  const list = document.getElementById('routines-list');
  if (!list) return;
  const focusKey = getFocusedElementKey(list);
  if (!routines.length) {
    list.replaceChildren(createElement('div', { class: 'empty small' }, t('routines.empty')));
    return;
  }
  list.replaceChildren(...routines.map((routine) => {
    const lastRun = getLastRun(routine.id);
    const isRunning = activeRun?.routineId === routine.id;
    return createElement('div', { class: `routine-item card${routine.id === selectedRoutineId ? ' selected' : ''}`, role: 'listitem' },
      createElement('button', {
        type: 'button', class: 'routine-item-open', 'data-focus-key': `routine:${routine.id}`,
        'aria-current': routine.id === selectedRoutineId ? 'true' : undefined,
        onclick: () => {
          flushRoutineSave();
          selectedRoutineId = routine.id;
          lastRunId = undefined;
          renderRoutinesView();
        },
      },
        createElement('span', { class: 'routine-item-name' }, routine.name),
        createElement('span', { class: 'routine-item-meta' },
          t('routines.stepCount', { count: routine.steps.length }),
          lastRun || isRunning ? ' · ' : '',
          isRunning ? createRunStatusBadge('running') : lastRun ? createRunStatusBadge(lastRun.status) : null),
      ),
      createElement('button', {
        type: 'button', class: 'icon-button routine-item-run', 'data-focus-key': `routine-run:${routine.id}`,
        title: t('routines.runNamed', { name: routine.name }), 'aria-label': t('routines.runNamed', { name: routine.name }),
        disabled: !!activeRun || !routine.steps.length, onclick: () => void runRoutineById(routine.id),
      }, createIcon('play', { size: 14, tone: 'incoming' })),
    );
  }));
  focusElementByKey(list, focusKey);
}

// ───────────────────────────── desenho: editor de passos ─────────────────────────────

function createSelect(options: Array<{ value: string; label: string }>, value: string, attributes: Record<string, string>, onChange: (value: string) => void): HTMLSelectElement {
  const select = createElement('select', { ...attributes, onchange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
    ...options.map((option) => createElement('option', { value: option.value, selected: option.value === value }, option.label)));
  return select;
}

/** Opções de um item escolhido por id; se o id não existir mas houver nome, mostra "nome (não encontrado)". */
function getItemOptions<T extends { id: string; name: string }>(items: T[], selectedId: string | undefined, selectedName: string | undefined) {
  const options = items.map((item) => ({ value: item.id, label: item.name }));
  if (selectedId && !items.some((item) => item.id === selectedId) && selectedName) {
    const byName = items.find((item) => item.name === selectedName);
    if (!byName) options.unshift({ value: selectedId, label: t('routines.missingItem', { name: selectedName }) });
  }
  return options;
}

function getSelectedItemId<T extends { id: string; name: string }>(items: T[], id: string | undefined, name: string | undefined): string {
  if (id && items.some((item) => item.id === id)) return id;
  return items.find((item) => item.name === name)?.id ?? id ?? '';
}

function renderRequestMatchFields(step: RoutineStep & { match: RoutineRequestMatch }, label: string): HTMLElement[] {
  const setMatch = (change: Partial<RoutineRequestMatch>) => changeStep(step.id, (current) => ('match' in current ? { ...current, match: { ...current.match, ...change } } : current));
  return [
    createSelect(METHODS.map((method) => ({ value: method, label: method || t('routines.anyMethod') })), step.match.method,
      { 'aria-label': t('routines.methodLabel', { step: label }), class: 'routine-method' }, (value) => setMatch({ method: value })),
    createSelect(MATCH_TYPES.map((type) => ({ value: type, label: t(`match.${type}`) })), step.match.matchType,
      { 'aria-label': t('routines.matchTypeLabel', { step: label }), class: 'routine-match-type' }, (value) => setMatch({ matchType: value as UrlMatchType })),
    createElement('input', {
      type: 'text', class: 'routine-url grow', value: step.match.url, placeholder: '/api/pedidos', spellcheck: 'false',
      'aria-label': t('routines.requestUrlLabel', { step: label }), 'data-focus-key': `url:${step.id}`,
      oninput: (event: Event) => setMatch({ url: (event.target as HTMLInputElement).value }),
    }),
  ];
}

function renderStepFields(step: RoutineStep, label: string): HTMLElement {
  const fields = createElement('div', { class: 'routine-step-fields row wrap' });
  switch (step.type) {
    case 'setGroup': {
      const { groups } = choices;
      fields.append(
        createSelect([{ value: 'on', label: t('routines.turnOn') }, { value: 'off', label: t('routines.turnOff') }], step.enabled ? 'on' : 'off',
          { 'aria-label': t('routines.groupActionLabel', { step: label }) },
          (value) => changeStep(step.id, (current) => (current.type === 'setGroup' ? { ...current, enabled: value === 'on' } : current), { redraw: true })),
        groups.length || step.groupName
          ? createSelect([{ value: '', label: t('routines.chooseGroup') }, ...getItemOptions(groups, step.groupId, step.groupName)],
            getSelectedItemId(groups, step.groupId, step.groupName), { 'aria-label': t('routines.groupLabel', { step: label }), class: 'grow' },
            (value) => changeStep(step.id, (current) => (current.type === 'setGroup'
              ? { ...current, groupId: value, groupName: groups.find((group) => group.id === value)?.name ?? current.groupName } : current), { redraw: true }))
          : createElement('span', { class: 'help' }, t('routines.noGroups')),
      );
      break;
    }
    case 'setEnvironment': {
      const { environments } = choices;
      fields.append(createSelect([{ value: '', label: t('routines.noEnvironment') }, ...getItemOptions(environments, step.environmentId, step.environmentName)],
        getSelectedItemId(environments, step.environmentId, step.environmentName), { 'aria-label': t('routines.environmentLabel', { step: label }), class: 'grow' },
        (value) => changeStep(step.id, (current) => (current.type === 'setEnvironment'
          ? { id: current.id, type: 'setEnvironment', ...(value ? { environmentId: value, environmentName: environments.find((item) => item.id === value)?.name } : {}) }
          : current), { redraw: true })));
      break;
    }
    case 'timeTravel': {
      const { presets } = choices;
      fields.append(createSelect([{ value: '', label: t('routines.timeTravelOff') }, ...getItemOptions(presets, step.presetId, step.presetName)],
        getSelectedItemId(presets, step.presetId, step.presetName), { 'aria-label': t('routines.presetLabel', { step: label }), class: 'grow' },
        (value) => changeStep(step.id, (current) => (current.type === 'timeTravel'
          ? { id: current.id, type: 'timeTravel', ...(value ? { presetId: value, presetName: presets.find((item) => item.id === value)?.name } : {}) }
          : current), { redraw: true })),
      createElement('span', { class: 'help' }, t('routines.timeTravelHelp')));
      break;
    }
    case 'persona': {
      const { personas } = choices;
      fields.append(personas.length || step.personaName
        ? createSelect([{ value: '', label: t('routines.choosePersona') }, ...getItemOptions(personas, step.personaId, step.personaName)],
          getSelectedItemId(personas, step.personaId, step.personaName), { 'aria-label': t('routines.personaLabel', { step: label }), class: 'grow' },
          (value) => changeStep(step.id, (current) => (current.type === 'persona'
            ? { ...current, personaId: value, personaName: personas.find((item) => item.id === value)?.name ?? current.personaName } : current), { redraw: true }))
        : createElement('span', { class: 'help' }, t('routines.noPersonas')),
      createElement('span', { class: 'help' }, t('routines.personaHelp')));
      break;
    }
    case 'openUrl':
      fields.append(createElement('input', {
        type: 'url', class: 'routine-url grow', value: step.url, placeholder: 'https://app.exemplo.com/pedidos', spellcheck: 'false',
        'aria-label': t('routines.urlLabel', { step: label }), 'data-focus-key': `url:${step.id}`,
        oninput: (event: Event) => changeStep(step.id, (current) => (current.type === 'openUrl' ? { ...current, url: (event.target as HTMLInputElement).value } : current)),
      }));
      break;
    case 'reloadTab':
      fields.append(createElement('span', { class: 'help' }, t('routines.reloadHelp')));
      break;
    case 'wait':
      fields.append(createElement('label', { class: 'row routine-inline-field' },
        createElement('input', {
          type: 'number', min: 0, max: ROUTINE_WAIT_MAX_MS, step: 100, value: step.ms, class: 'routine-ms', 'data-focus-key': `ms:${step.id}`,
          oninput: (event: Event) => {
            const ms = Math.min(ROUTINE_WAIT_MAX_MS, Math.max(0, Number((event.target as HTMLInputElement).value) || 0));
            changeStep(step.id, (current) => (current.type === 'wait' ? { ...current, ms } : current));
          },
        }),
        createElement('span', { class: 'small' }, t('routines.milliseconds'))));
      break;
    case 'waitForRequest':
      fields.append(...renderRequestMatchFields(step, label), createElement('label', { class: 'row routine-inline-field' },
        createElement('span', { class: 'small' }, t('routines.timeoutLabel')),
        createElement('input', {
          type: 'number', min: 100, max: ROUTINE_WAIT_MAX_MS, step: 500, value: step.timeoutMs, class: 'routine-ms', 'data-focus-key': `timeout:${step.id}`,
          oninput: (event: Event) => {
            const timeoutMs = Math.min(ROUTINE_WAIT_MAX_MS, Math.max(100, Number((event.target as HTMLInputElement).value) || 100));
            changeStep(step.id, (current) => (current.type === 'waitForRequest' ? { ...current, timeoutMs } : current));
          },
        }),
        createElement('span', { class: 'small' }, t('routines.milliseconds'))));
      break;
    case 'expectRequest':
      fields.append(
        createSelect([{ value: 'yes', label: t('routines.happened') }, { value: 'no', label: t('routines.notHappened') }], step.shouldHappen ? 'yes' : 'no',
          { 'aria-label': t('routines.expectationLabel', { step: label }) },
          (value) => changeStep(step.id, (current) => (current.type === 'expectRequest' ? { ...current, shouldHappen: value === 'yes' } : current), { redraw: true })),
        ...renderRequestMatchFields(step, label));
      break;
    case 'checkAssertions': {
      const { assertions } = choices;
      if (!assertions.length) {
        fields.append(createElement('span', { class: 'help' }, t('routines.noAssertions')));
        break;
      }
      const group = createElement('fieldset', { class: 'routine-assertions' },
        createElement('legend', { class: 'small' }, t('routines.assertionsLegend')),
        ...assertions.map((assertion) => createElement('label', { class: 'row small' },
          createElement('input', {
            type: 'checkbox', checked: step.assertionIds.includes(assertion.id), 'data-focus-key': `assertion:${step.id}:${assertion.id}`,
            onchange: (event: Event) => {
              const isChecked = (event.target as HTMLInputElement).checked;
              changeStep(step.id, (current) => (current.type === 'checkAssertions'
                ? { ...current, assertionIds: isChecked ? [...current.assertionIds, assertion.id] : current.assertionIds.filter((id) => id !== assertion.id) }
                : current), { redraw: true });
            },
          }),
          createElement('span', {}, assertion.name || t('assertions.unnamed'), assertion.enabled ? '' : ` (${t('routines.assertionOff')})`))),
      );
      fields.append(group, createElement('span', { class: 'help' }, t('routines.assertionsHelp')));
      break;
    }
    case 'manual':
      fields.append(createElement('textarea', {
        class: 'routine-instruction grow', rows: 2, placeholder: t('routines.manualPlaceholder'), 'data-focus-key': `instruction:${step.id}`,
        'aria-label': t('routines.instructionLabel', { step: label }),
        oninput: (event: Event) => changeStep(step.id, (current) => (current.type === 'manual' ? { ...current, instruction: (event.target as HTMLTextAreaElement).value } : current)),
      }, step.instruction));
      break;
  }
  return fields;
}

function renderStepRow(step: RoutineStep, index: number, total: number, isLocked: boolean): HTMLElement {
  const label = t('routines.stepNumber', { number: index + 1 });
  const problem = getRoutineStepProblem(step);
  const row = createElement('li', { class: 'routine-step card', 'data-step-id': step.id, 'aria-label': `${label}: ${describeRoutineStep(step)}` });
  const handle = createElement('button', {
    type: 'button', class: 'icon-button routine-step-handle', 'data-focus-key': `handle:${step.id}`,
    title: t('routines.dragHandle'), 'aria-label': t('routines.dragHandleLabel', { step: label }), disabled: isLocked,
    'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
  }, createIcon('grip-vertical', { size: 14 }));
  if (!isLocked) {
    // Arrasta só pela alça: o resto da linha tem campos de texto (selecionar texto continua funcionando).
    row.addEventListener('mousedown', (event) => {
      row.draggable = event.target instanceof Element && !!event.target.closest('.routine-step-handle');
    });
    row.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData(STEP_DRAG_TYPE, step.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      row.draggable = false;
    });
    row.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types.includes(STEP_DRAG_TYPE)) return;
      event.preventDefault();
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
    row.addEventListener('drop', (event) => {
      row.classList.remove('drop-target');
      const draggedId = event.dataTransfer?.getData(STEP_DRAG_TYPE);
      if (!draggedId) return;
      event.preventDefault();
      moveStep(draggedId, index);
    });
  }
  // Alt+↑/↓ em qualquer lugar da linha move o passo; o foco segue na alça.
  row.addEventListener('keydown', (event) => {
    if (isLocked || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const target = index + (event.key === 'ArrowUp' ? -1 : 1);
    if (target < 0 || target >= total) return;
    moveStep(step.id, target);
    focusElementByKey(getElementById('routines-detail'), `handle:${step.id}`);
    announce(t('routines.movedAnnouncement', { step: describeRoutineStep(step), position: target + 1, total }));
  });

  row.append(
    createElement('div', { class: 'routine-step-head row' },
      handle,
      createElement('span', { class: 'routine-step-number' }, String(index + 1)),
      createSelect(ROUTINE_STEP_TYPES.map((type) => ({ value: type, label: t(STEP_TYPE_KEYS[type]) })), step.type,
        { 'aria-label': t('routines.stepTypeLabel', { step: label }), class: 'routine-step-type', 'data-focus-key': `type:${step.id}`, ...(isLocked ? { disabled: '' } : {}) },
        (value) => changeStep(step.id, () => ({ ...createRoutineStep(value as RoutineStepType), id: step.id }), { redraw: true })),
      createElement('span', { class: 'grow' }),
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('routines.moveUp'), 'aria-label': t('routines.moveUpLabel', { step: label }),
        'data-focus-key': `up:${step.id}`, disabled: isLocked || index === 0,
        onclick: () => {
          moveStep(step.id, index - 1);
          focusElementByKey(getElementById('routines-detail'), index - 1 === 0 ? `down:${step.id}` : `up:${step.id}`);
        },
      }, createIcon('arrow-up', { size: 14 })),
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('routines.moveDown'), 'aria-label': t('routines.moveDownLabel', { step: label }),
        'data-focus-key': `down:${step.id}`, disabled: isLocked || index === total - 1,
        onclick: () => {
          moveStep(step.id, index + 1);
          focusElementByKey(getElementById('routines-detail'), index + 1 === total - 1 ? `up:${step.id}` : `down:${step.id}`);
        },
      }, createIcon('arrow-down', { size: 14 })),
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('routines.removeStep'), 'aria-label': t('routines.removeStepLabel', { step: label }),
        'data-focus-key': `remove:${step.id}`, disabled: isLocked,
        onclick: () => {
          changeSelectedRoutine((routine) => ({ ...routine, steps: routine.steps.filter((item) => item.id !== step.id) }), { redraw: true });
          const steps = getSelectedRoutine()?.steps ?? [];
          const next = steps[Math.min(index, steps.length - 1)];
          focusElementByKey(getElementById('routines-detail'), next ? `type:${next.id}` : 'add-step-type');
        },
      }, createIcon('trash', { size: 14, tone: 'guard' })),
    ),
    renderStepFields(step, label),
    ...(problem ? [createElement('div', { class: 'small status-warn routine-step-problem' }, t(problem))] : []),
  );
  if (isLocked) row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea').forEach((field) => { field.disabled = true; });
  return row;
}

/** Aviso para leitor de tela (passo movido, execução terminou). */
function announce(text: string): void {
  const region = document.getElementById('routines-live');
  if (region) region.textContent = text;
}

// ───────────────────────────── desenho: execução e histórico ─────────────────────────────

const STEP_STATUS_ICONS = { passed: 'circle-check', failed: 'circle-x', skipped: 'chevron-right', cancelled: 'square' } as const;

function renderStepResultList(steps: RoutineStep[] | undefined, results: Array<RoutineStepResult | undefined>, currentIndex?: number): HTMLElement {
  return createElement('ol', { class: 'routine-results' }, ...results.map((result, index) => {
    const isCurrent = !result && index === currentIndex;
    const label = result?.label ?? (steps?.[index] ? describeRoutineStep(steps[index]) : '');
    const statusText = result ? t(`routines.stepStatus.${result.status}`) : isCurrent ? t('routines.stepRunning') : t('routines.stepPending');
    return createElement('li', { class: `routine-result is-${result?.status ?? (isCurrent ? 'running' : 'pending')}` },
      createElement('span', { class: 'routine-result-icon', 'aria-hidden': 'true' },
        result ? createIcon(STEP_STATUS_ICONS[result.status], { size: 14 }) : createIcon(isCurrent ? 'circle-dot' : 'circle', { size: 14 })),
      createElement('div', { class: 'grow' },
        createElement('div', { class: 'routine-result-label' }, `${index + 1}. ${label}`),
        createElement('div', { class: 'small routine-result-detail' },
          `${statusText}${result ? ` · ${formatRoutineDuration(result.durationMs)}` : ''}${result?.detail ? ` — ${result.detail}` : ''}`),
      ),
    );
  }));
}

function renderRunCard(): void {
  const slot = document.getElementById('routine-run-slot');
  if (!slot) return;
  const routine = getSelectedRoutine();
  if (activeRun && routine && activeRun.routineId === routine.id) {
    const run = activeRun;
    const done = run.results.filter(Boolean).length;
    slot.replaceChildren(createElement('section', { class: 'card routine-run-card', 'aria-labelledby': 'routine-run-title' },
      createElement('div', { class: 'row routine-run-head' },
        createElement('h3', { class: 'grow', id: 'routine-run-title' }, createRunStatusBadge('running')),
        createElement('progress', { max: run.results.length, value: done, 'aria-label': t('routines.progressLabel', { done, total: run.results.length }) }),
        run.tabId !== undefined && createElement('button', { type: 'button', class: 'btn', onclick: () => void showRunTab(run.tabId!) },
          createIcon('external-link', { size: 13 }), ` ${t('routines.showTab')}`),
        createElement('button', {
          type: 'button', class: 'btn btn-danger', 'data-focus-key': 'routine-cancel', onclick: () => run.controller.abort(),
        }, createIcon('square', { size: 13 }), ` ${t('routines.cancel')}`),
      ),
      run.manual && createElement('div', { class: 'routine-manual', role: 'group', 'aria-labelledby': 'routine-manual-text' },
        createElement('div', { class: 'routine-manual-title small' }, t('routines.manualTitle')),
        createElement('p', { id: 'routine-manual-text', class: 'routine-manual-text' }, run.manual.instruction),
        createElement('div', { class: 'row wrap' },
          createElement('button', { type: 'button', class: 'btn btn-primary', 'data-focus-key': 'manual-pass', onclick: () => run.manual?.answer(true) },
            createIcon('check', { size: 13 }), ` ${t('routines.manualPassed')}`),
          createElement('button', { type: 'button', class: 'btn btn-danger', 'data-focus-key': 'manual-fail', onclick: () => run.manual?.answer(false) },
            createIcon('x', { size: 13 }), ` ${t('routines.manualFailed')}`),
        ),
      ),
      renderStepResultList(routine.steps, run.results, run.currentIndex),
    ));
    return;
  }
  const lastRun = runs.find((item) => item.id === lastRunId);
  if (!lastRun || lastRun.routineId !== routine?.id) {
    slot.replaceChildren();
    return;
  }
  slot.replaceChildren(createElement('section', { class: 'card routine-run-card', 'aria-labelledby': 'routine-run-title' },
    createElement('div', { class: 'row routine-run-head' },
      createElement('h3', { class: 'grow', id: 'routine-run-title' }, createRunStatusBadge(lastRun.status),
        createElement('span', { class: 'small muted' }, ` · ${formatRoutineDuration(lastRun.durationMs)}`)),
      ...renderRunActions(lastRun),
    ),
    createElement('p', { class: 'help' }, lastRun.isStateRestored ? t('routines.stateRestored') : t('routines.stateNotRestored')),
    renderStepResultList(undefined, lastRun.steps),
  ));
}

function renderRunActions(run: RoutineRun): HTMLElement[] {
  return [
    createElement('button', { type: 'button', class: 'btn', 'data-focus-key': `run-copy:${run.id}`, onclick: () => void copyRunMarkdown(run) },
      createIcon('copy', { size: 13 }), ` ${t('routines.copyMarkdown')}`),
    createElement('button', { type: 'button', class: 'btn', 'data-focus-key': `run-download:${run.id}`, onclick: () => downloadRunMarkdown(run) },
      createIcon('download', { size: 13 }), ` ${t('routines.downloadMarkdown')}`),
  ];
}

function renderHistory(routine: TestRoutine): HTMLElement {
  const routineRuns = runs.filter((run) => run.routineId === routine.id);
  return createElement('section', { class: 'routine-history stack', 'aria-labelledby': 'routine-history-title' },
    createElement('div', { class: 'row' },
      createElement('h3', { class: 'grow', id: 'routine-history-title' }, t('routines.historyTitle')),
      routineRuns.length ? createElement('button', {
        type: 'button', class: 'btn', 'data-focus-key': 'history-clear',
        onclick: async () => {
          await clearRoutineRuns(routine.id);
          runs = runs.filter((run) => run.routineId !== routine.id);
          lastRunId = undefined;
          renderRoutineDetail();
          renderRoutineList();
        },
      }, createIcon('eraser', { size: 13, tone: 'guard' }), ` ${t('routines.clearHistory')}`) : null,
    ),
    routineRuns.length
      ? createElement('ul', { class: 'routine-history-list' }, ...routineRuns.map((run) => createElement('li', { class: 'routine-history-item' },
        createElement('details', {},
          createElement('summary', {},
            createRunStatusBadge(run.status),
            ` ${new Date(run.startedAt).toLocaleString(getCurrentLanguage())} · ${formatRoutineDuration(run.durationMs)}`),
          createElement('div', { class: 'row wrap routine-history-actions' }, ...renderRunActions(run)),
          renderStepResultList(undefined, run.steps),
        ))))
      : createElement('p', { class: 'help' }, t('routines.historyEmpty')),
  );
}

function renderRoutineDetail(): void {
  const detail = document.getElementById('routines-detail');
  if (!detail) return;
  const focusKey = getFocusedElementKey(detail);
  const routine = getSelectedRoutine();
  if (!routine) {
    detail.replaceChildren(createElement('div', { class: 'empty' }, t('routines.selectHint')));
    return;
  }
  const isLocked = activeRun?.routineId === routine.id;
  const addTypeSelect = createSelect(ROUTINE_STEP_TYPES.map((type) => ({ value: type, label: t(STEP_TYPE_KEYS[type]) })), 'openUrl',
    { 'aria-label': t('routines.addStepType'), 'data-focus-key': 'add-step-type', id: 'routine-add-step-type' }, () => undefined);
  addTypeSelect.disabled = isLocked;
  detail.replaceChildren(
    createElement('div', { class: 'routine-detail-head row wrap' },
      createElement('label', { class: 'field grow' },
        createElement('span', {}, t('routines.nameLabel')),
        createElement('input', {
          type: 'text', value: routine.name, maxlength: ROUTINE_NAME_MAX_LENGTH, 'data-focus-key': 'routine-name', id: 'routine-name', disabled: isLocked,
          oninput: (event: Event) => {
            const name = (event.target as HTMLInputElement).value;
            if (name.trim()) changeSelectedRoutine((current) => ({ ...current, name }));
          },
        }),
      ),
      createElement('div', { class: 'row wrap routine-detail-actions' },
        createElement('button', {
          type: 'button', class: 'btn btn-primary', id: 'routine-run', 'data-focus-key': 'routine-run', disabled: !!activeRun || !routine.steps.length,
          onclick: () => void runRoutineById(routine.id),
        }, createIcon('play', { size: 13 }), ` ${t('routines.run')}`),
        createElement('button', { type: 'button', class: 'btn', 'data-focus-key': 'routine-duplicate', disabled: isLocked, onclick: () => void duplicateRoutine(routine) },
          createIcon('copy', { size: 13 }), ` ${t('routines.duplicate')}`),
        createElement('button', { type: 'button', class: 'btn', 'data-focus-key': 'routine-remove', disabled: isLocked, onclick: () => void removeRoutineWithConfirm(routine) },
          createIcon('trash', { size: 13, tone: 'guard' }), ` ${t('routines.remove')}`),
      ),
    ),
    createElement('div', { id: 'routine-run-slot' }),
    createElement('section', { class: 'stack routine-steps-section', 'aria-labelledby': 'routine-steps-title' },
      createElement('h3', { id: 'routine-steps-title' }, t('routines.stepsTitle')),
      createElement('p', { class: 'help' }, t('routines.stepsHelp')),
      routine.steps.length
        ? createElement('ol', { class: 'routine-steps', id: 'routine-steps' }, ...routine.steps.map((step, index) => renderStepRow(step, index, routine.steps.length, isLocked)))
        : createElement('p', { class: 'empty small' }, t('routines.noStepsYet')),
      createElement('div', { class: 'row routine-add-step' },
        addTypeSelect,
        createElement('button', {
          type: 'button', class: 'btn', id: 'routine-add-step', 'data-focus-key': 'add-step', disabled: isLocked,
          onclick: () => {
            const step = createRoutineStep(addTypeSelect.value as RoutineStepType);
            changeSelectedRoutine((current) => ({ ...current, steps: [...current.steps, step] }), { redraw: true });
            focusElementByKey(detail, `type:${step.id}`);
          },
        }, createIcon('plus', { size: 13 }), ` ${t('routines.addStep')}`),
      ),
    ),
    renderHistory(routine),
  );
  renderRunCard();
  focusElementByKey(detail, focusKey);
}

function renderRoutinesHeader(): void {
  document.getElementById('routines-head')?.replaceChildren(
    createElement('div', { class: 'grow' },
      createElement('h2', {}, t('routines.title')),
      createElement('p', { class: 'log-subtitle' }, t('routines.subtitle')),
    ),
    createElement('button', { type: 'button', class: 'btn btn-primary', id: 'routine-new', 'data-focus-key': 'routine-new', onclick: () => void createRoutineWithPrompt() },
      createIcon('plus', { size: 13 }), ` ${t('routines.new')}`),
  );
}

function renderRoutinesView(): void {
  renderRoutinesHeader();
  renderRoutineList();
  renderRoutineDetail();
}

async function refreshChoices(): Promise<void> {
  const [groups, environments, presets, personas, assertions] = await Promise.all([
    getGroups(), getEnvironments(), getTimeTravelPresets(), getPersonas(), getTrafficAssertions(),
  ]);
  choices = { groups, environments, presets, personas, assertions };
}

// ───────────────────────────── entrada ─────────────────────────────

export async function initRoutinesView(): Promise<void> {
  const sidebar = createElement('aside', { class: 'routines-sidebar' },
    createElement('div', { class: 'log-head routines-head', id: 'routines-head' }),
    createElement('div', { id: 'routines-list', class: 'routines-list', role: 'list', 'aria-label': t('routines.title') }),
  );
  const layout = createElement('div', { class: 'routines-layout' },
    sidebar,
    createElement('section', { id: 'routines-detail', class: 'routines-detail' }),
    createElement('div', { id: 'routines-live', class: 'sr-only', 'aria-live': 'polite' }),
  );
  sidebar.append(createPaneResizer({
    paneId: 'routinesList', container: layout, getPane: () => sidebar, cssVariable: '--routines-list-width', edge: 'end',
    labelKey: 'paneResizer.routines',
  }));
  getElementById('routines-view').replaceChildren(layout);
  [routines, runs] = await Promise.all([getTestRoutines(), getRoutineRuns()]);
  selectedRoutineId ??= routines[0]?.id;
  renderRoutinesView();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (STORAGE_KEYS.testRoutines in changes) {
      const stored = (changes[STORAGE_KEYS.testRoutines].newValue as TestRoutine[] | undefined) ?? [];
      const current = getSelectedRoutine();
      const storedSelected = stored.find((routine) => routine.id === selectedRoutineId);
      // Gravação desta tela: a memória já está igual (não redesenha o editor no meio da digitação).
      const isOwnChange = !!current && !!storedSelected && storedSelected.updatedAt <= current.updatedAt && stored.length === routines.length;
      routines = pendingSave ? stored.map((routine) => (routine.id === pendingSave!.id ? pendingSave! : routine)) : stored;
      if (!routines.some((routine) => routine.id === selectedRoutineId)) selectedRoutineId = routines[0]?.id;
      renderRoutineList();
      if (!isOwnChange && isViewVisible) renderRoutineDetail();
    }
    if (STORAGE_KEYS.testRoutineRuns in changes && !activeRun) {
      runs = (changes[STORAGE_KEYS.testRoutineRuns].newValue as RoutineRun[] | undefined) ?? [];
      renderRoutineList();
    }
    const choiceKeys = [STORAGE_KEYS.groups, STORAGE_KEYS.environments, STORAGE_KEYS.timeTravelPresets, STORAGE_KEYS.personas, STORAGE_KEYS.trafficAssertions];
    if (isViewVisible && !activeRun && choiceKeys.some((key) => key in changes)) {
      void refreshChoices().then(() => {
        const detail = document.getElementById('routines-detail');
        // Não redesenha com o foco num campo de texto (perderia o cursor).
        if (detail && !(document.activeElement instanceof HTMLInputElement && detail.contains(document.activeElement) && document.activeElement.type === 'text')) renderRoutineDetail();
      });
    }
  });

  registerCommandProvider('panel.routines', () => [
    {
      id: 'routines.open', category: t('routines.commandCategory'), icon: 'list-checks', iconTone: 'ref',
      title: t('routines.commandOpen'), keywords: ['roteiro', 'routine', 'qa', 'test'],
      run: () => showPanelView('routines'),
    },
    {
      id: 'routines.new', category: t('routines.commandCategory'), icon: 'plus', iconTone: 'outgoing',
      title: t('routines.commandNew'), keywords: ['roteiro', 'routine', 'qa'],
      run: () => {
        showPanelView('routines');
        void createRoutineWithPrompt();
      },
    },
    ...routines.map((routine) => ({
      id: `routines.run:${routine.id}`, category: t('routines.commandCategory'), icon: 'play' as const, iconTone: 'incoming' as const,
      title: t('routines.commandRun', { name: routine.name }), detail: t('routines.stepCount', { count: routine.steps.length }),
      keywords: ['roteiro', 'routine', 'run', 'rodar', 'qa'],
      run: () => {
        showPanelView('routines');
        void runRoutineById(routine.id);
      },
    })),
  ]);
}

/** Tela visível: atualiza as escolhas (grupos, ambientes...) e redesenha. */
export function setRoutinesViewVisible(isVisible: boolean): void {
  if (isViewVisible === isVisible) return;
  isViewVisible = isVisible;
  if (!isVisible) {
    flushRoutineSave();
    return;
  }
  void refreshChoices().then(() => {
    if (isViewVisible) renderRoutinesView();
  });
}

/** Idioma mudou: redesenha os textos. */
export function redrawRoutinesView(): void {
  if (!document.getElementById('routines-head')) return;
  renderRoutinesView();
}

/** Roteiros para a exportação geral (as execuções ficam: são deste navegador). */
export function getRoutinesForExport(): Promise<TestRoutine[]> {
  flushRoutineSave();
  return getTestRoutines();
}
