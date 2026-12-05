/**
 * Roteiros de teste (QA): uma lista de passos que roda com um clique e dá ✓/✕ em cada um (ligar um
 * grupo/cenário, trocar o ambiente, abrir a página, esperar uma requisição, conferir asserções, passo
 * manual...). Aqui ficam os tipos, a conferência campo a campo (importação), o storage e o relatório
 * em Markdown. A execução fica em test-routine-runner.ts; a tela, em src/panel/routines-view.ts.
 */
import { t } from './i18n';
import { isUrlMatchType } from './match';
import { STORAGE_KEYS } from './storage';
import type { UrlMatchType } from './types';

/** Tipos de passo, na ordem do menu "Adicionar passo". */
export const ROUTINE_STEP_TYPES = [
  'setGroup', 'setEnvironment', 'timeTravel', 'persona', 'openUrl', 'reloadTab', 'wait', 'waitForRequest', 'expectRequest',
  'checkAssertions', 'manual',
] as const;
export type RoutineStepType = typeof ROUTINE_STEP_TYPES[number];

/** Requisição que um passo espera ou confere (mesmo casamento de URL das regras). */
export interface RoutineRequestMatch {
  url: string;
  matchType: UrlMatchType;
  /** Vazio = qualquer método. */
  method: string;
}

/**
 * Passo do roteiro. Os passos que apontam para um grupo, ambiente, preset ou persona guardam o id
 * e o nome: o id vale neste navegador; o nome acha o item quando o roteiro veio de um arquivo
 * importado (a importação dá ids novos aos grupos).
 */
export type RoutineStep = { id: string } & (
  | { type: 'setGroup'; groupId: string; groupName: string; enabled: boolean }
  /** Sem `environmentId` = nenhum ambiente ativo. */
  | { type: 'setEnvironment'; environmentId?: string; environmentName?: string }
  /** Sem `presetId` = desliga a viagem no tempo da aba do roteiro. */
  | { type: 'timeTravel'; presetId?: string; presetName?: string }
  | { type: 'persona'; personaId: string; personaName: string }
  | { type: 'openUrl'; url: string }
  | { type: 'reloadTab' }
  | { type: 'wait'; ms: number }
  | { type: 'waitForRequest'; match: RoutineRequestMatch; timeoutMs: number }
  | { type: 'expectRequest'; match: RoutineRequestMatch; shouldHappen: boolean }
  /** Lista vazia = todas as asserções ligadas. */
  | { type: 'checkAssertions'; assertionIds: string[] }
  | { type: 'manual'; instruction: string }
);

export interface TestRoutine {
  id: string;
  name: string;
  steps: RoutineStep[];
  createdAt: number;
  updatedAt: number;
}

export type RoutineStepStatus = 'passed' | 'failed' | 'skipped' | 'cancelled';
export type RoutineRunStatus = 'passed' | 'failed' | 'cancelled';

export interface RoutineStepResult {
  stepId: string;
  type: RoutineStepType;
  /** Descrição do passo no momento da execução (o roteiro pode mudar depois). */
  label: string;
  status: RoutineStepStatus;
  /** Motivo da falha ou o que foi visto (ex.: "200 em 120 ms"). */
  detail?: string;
  durationMs: number;
}

/** Execução guardada no histórico. */
export interface RoutineRun {
  id: string;
  routineId: string;
  routineName: string;
  startedAt: number;
  durationMs: number;
  status: RoutineRunStatus;
  steps: RoutineStepResult[];
  /** O estado anterior (grupos, ambiente, viagem no tempo, escuta) foi restaurado no fim. */
  isStateRestored: boolean;
}

/** Histórico: as execuções mais recentes primeiro, até este total. */
export const ROUTINE_RUNS_LIMIT = 50;
export const ROUTINE_WAIT_MAX_MS = 5 * 60_000;
export const ROUTINE_REQUEST_TIMEOUT_DEFAULT_MS = 10_000;
export const ROUTINE_NAME_MAX_LENGTH = 120;
export const ROUTINE_TEXT_MAX_LENGTH = 2000;

export function createTestRoutine(name: string, now = Date.now()): TestRoutine {
  return { id: crypto.randomUUID(), name, steps: [], createdAt: now, updatedAt: now };
}

/** Passo novo de um tipo, com valores de partida (o editor troca o tipo por aqui). */
export function createRoutineStep(type: RoutineStepType): RoutineStep {
  const id = crypto.randomUUID();
  const match: RoutineRequestMatch = { url: '', matchType: 'contains', method: '' };
  switch (type) {
    case 'setGroup': return { id, type, groupId: '', groupName: '', enabled: true };
    case 'setEnvironment': return { id, type };
    case 'timeTravel': return { id, type };
    case 'persona': return { id, type, personaId: '', personaName: '' };
    case 'openUrl': return { id, type, url: '' };
    case 'reloadTab': return { id, type };
    case 'wait': return { id, type, ms: 1000 };
    case 'waitForRequest': return { id, type, match, timeoutMs: ROUTINE_REQUEST_TIMEOUT_DEFAULT_MS };
    case 'expectRequest': return { id, type, match, shouldHappen: true };
    case 'checkAssertions': return { id, type, assertionIds: [] };
    case 'manual': return { id, type, instruction: '' };
  }
}

/** O que falta para o passo rodar (undefined = completo). Chave de i18n do aviso. */
export function getRoutineStepProblem(step: RoutineStep): 'routines.problemGroup' | 'routines.problemPersona' | 'routines.problemUrl'
  | 'routines.problemInstruction' | undefined {
  switch (step.type) {
    case 'setGroup': return step.groupId || step.groupName ? undefined : 'routines.problemGroup';
    case 'persona': return step.personaId || step.personaName ? undefined : 'routines.problemPersona';
    case 'openUrl': return isRoutineUrlValid(step.url) ? undefined : 'routines.problemUrl';
    case 'waitForRequest':
    case 'expectRequest': return step.match.url.trim() ? undefined : 'routines.problemUrl';
    case 'manual': return step.instruction.trim() ? undefined : 'routines.problemInstruction';
    default: return undefined;
  }
}

/** Só páginas web (a extensão não age em chrome://, about: etc.). */
export function isRoutineUrlValid(url: string): boolean {
  try {
    return /^(https?|file):$/.test(new URL(url.trim()).protocol);
  } catch {
    return false;
  }
}

// ───────────────────────────── importação (campo a campo) ─────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const getText = (value: unknown, max = ROUTINE_TEXT_MAX_LENGTH): string => (typeof value === 'string' ? value.slice(0, max) : '');
const getOptionalText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value.slice(0, ROUTINE_NAME_MAX_LENGTH) : undefined);
const clampNumber = (value: unknown, min: number, max: number, fallback: number): number =>
  (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);

function convertImportedDataToRequestMatch(value: unknown): RoutineRequestMatch {
  const data = isRecord(value) ? value : {};
  return {
    url: getText(data.url),
    matchType: isUrlMatchType(data.matchType) ? data.matchType : 'contains',
    method: typeof data.method === 'string' && /^[A-Za-z]{0,10}$/.test(data.method) ? data.method.toUpperCase() : '',
  };
}

/** Passo vindo de arquivo, conferido campo a campo (id novo). Tipo desconhecido = undefined. */
export function convertImportedDataToRoutineStep(value: unknown): RoutineStep | undefined {
  if (!isRecord(value) || !ROUTINE_STEP_TYPES.includes(value.type as RoutineStepType)) return undefined;
  const id = crypto.randomUUID();
  switch (value.type as RoutineStepType) {
    case 'setGroup':
      return { id, type: 'setGroup', groupId: getText(value.groupId, 100), groupName: getText(value.groupName, ROUTINE_NAME_MAX_LENGTH), enabled: value.enabled !== false };
    case 'setEnvironment':
      return { id, type: 'setEnvironment', environmentId: getOptionalText(value.environmentId), environmentName: getOptionalText(value.environmentName) };
    case 'timeTravel':
      return { id, type: 'timeTravel', presetId: getOptionalText(value.presetId), presetName: getOptionalText(value.presetName) };
    case 'persona':
      return { id, type: 'persona', personaId: getText(value.personaId, 100), personaName: getText(value.personaName, ROUTINE_NAME_MAX_LENGTH) };
    case 'openUrl': return { id, type: 'openUrl', url: getText(value.url) };
    case 'reloadTab': return { id, type: 'reloadTab' };
    case 'wait': return { id, type: 'wait', ms: clampNumber(value.ms, 0, ROUTINE_WAIT_MAX_MS, 1000) };
    case 'waitForRequest':
      return {
        id, type: 'waitForRequest', match: convertImportedDataToRequestMatch(value.match),
        timeoutMs: clampNumber(value.timeoutMs, 100, ROUTINE_WAIT_MAX_MS, ROUTINE_REQUEST_TIMEOUT_DEFAULT_MS),
      };
    case 'expectRequest':
      return { id, type: 'expectRequest', match: convertImportedDataToRequestMatch(value.match), shouldHappen: value.shouldHappen !== false };
    case 'checkAssertions':
      return {
        id, type: 'checkAssertions',
        assertionIds: Array.isArray(value.assertionIds) ? value.assertionIds.filter((item): item is string => typeof item === 'string').slice(0, 100) : [],
      };
    case 'manual': return { id, type: 'manual', instruction: getText(value.instruction) };
  }
}

/** Roteiro vindo de arquivo (exportação geral), com id novo; sem nome = undefined. */
export function convertImportedDataToTestRoutine(value: unknown, now = Date.now()): TestRoutine | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim()) return undefined;
  const steps = (Array.isArray(value.steps) ? value.steps : []).flatMap((step) => convertImportedDataToRoutineStep(step) ?? []);
  return { ...createTestRoutine(value.name.trim().slice(0, ROUTINE_NAME_MAX_LENGTH), now), steps };
}

/**
 * Passos que apontam para grupos ou asserções importados no mesmo arquivo: a importação dá ids
 * novos a eles, então o roteiro passa a apontar para os novos (id antigo → novo).
 */
export function remapRoutineImportedIds(
  routine: TestRoutine, idMaps: { groupIds: Map<string, string>; assertionIds: Map<string, string> },
): TestRoutine {
  return {
    ...routine,
    steps: routine.steps.map((step) => {
      if (step.type === 'checkAssertions') return { ...step, assertionIds: step.assertionIds.map((id) => idMaps.assertionIds.get(id) ?? id) };
      if (step.type === 'setGroup' && idMaps.groupIds.has(step.groupId)) return { ...step, groupId: idMaps.groupIds.get(step.groupId)! };
      return step;
    }),
  };
}

// ───────────────────────────── storage ─────────────────────────────

export async function getTestRoutines(): Promise<TestRoutine[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.testRoutines);
  const list = data[STORAGE_KEYS.testRoutines];
  return Array.isArray(list) ? list as TestRoutine[] : [];
}

/** Trava: duas telas do painel abertas podem gravar ao mesmo tempo. */
const TEST_ROUTINES_LOCK = 'webhutt.test-routines';

export function updateTestRoutines(changeRoutines: (routines: TestRoutine[]) => TestRoutine[]): Promise<TestRoutine[]> {
  return navigator.locks.request(TEST_ROUTINES_LOCK, async () => {
    const next = changeRoutines(await getTestRoutines());
    await chrome.storage.local.set({ [STORAGE_KEYS.testRoutines]: next });
    return next;
  }) as unknown as Promise<TestRoutine[]>;
}

export async function getRoutineRuns(): Promise<RoutineRun[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.testRoutineRuns);
  const list = data[STORAGE_KEYS.testRoutineRuns];
  return Array.isArray(list) ? list as RoutineRun[] : [];
}

/** Guarda a execução no topo do histórico (as mais antigas além do limite saem). */
export function saveRoutineRun(run: RoutineRun): Promise<void> {
  return navigator.locks.request(TEST_ROUTINES_LOCK, async () => {
    const runs = [run, ...(await getRoutineRuns()).filter((item) => item.id !== run.id)].slice(0, ROUTINE_RUNS_LIMIT);
    await chrome.storage.local.set({ [STORAGE_KEYS.testRoutineRuns]: runs });
  }) as unknown as Promise<void>;
}

export async function clearRoutineRuns(routineId?: string): Promise<void> {
  await navigator.locks.request(TEST_ROUTINES_LOCK, async () => {
    const runs = routineId ? (await getRoutineRuns()).filter((run) => run.routineId !== routineId) : [];
    await chrome.storage.local.set({ [STORAGE_KEYS.testRoutineRuns]: runs });
  });
}

// ───────────────────────────── relatório (Markdown) ─────────────────────────────

const STATUS_ICONS: Record<RoutineStepStatus, string> = { passed: '✅', failed: '❌', skipped: '⏭️', cancelled: '⏹️' };

export function formatRoutineDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Resultado pronto para colar num chamado (Jira, Azure DevOps, GitHub): título, resumo e tabela de passos. */
export function buildRoutineRunMarkdown(run: RoutineRun, locale: string): string {
  const passedCount = run.steps.filter((step) => step.status === 'passed').length;
  const failedCount = run.steps.filter((step) => step.status === 'failed').length;
  const statusText = t(`routines.runStatus.${run.status}`);
  const lines = [
    `## ${t('routines.markdownTitle', { name: run.routineName })} — ${run.status === 'passed' ? '✅' : run.status === 'failed' ? '❌' : '⏹️'} ${statusText}`,
    '',
    `- **${t('routines.markdownDate')}:** ${new Date(run.startedAt).toLocaleString(locale)}`,
    `- **${t('routines.markdownDuration')}:** ${formatRoutineDuration(run.durationMs)}`,
    `- **${t('routines.markdownSteps')}:** ${t('routines.markdownStepCounts', { passed: passedCount, failed: failedCount, total: run.steps.length })}`,
    `- **${t('routines.markdownRestored')}:** ${run.isStateRestored ? t('routines.markdownYes') : t('routines.markdownNo')}`,
    '',
    `| # | ${t('routines.markdownStep')} | ${t('routines.markdownResult')} | ${t('routines.markdownDetail')} |`,
    '|---|---|---|---|',
    ...run.steps.map((step, index) => `| ${index + 1} | ${escapeTableCell(step.label)} | ${STATUS_ICONS[step.status]} ${t(`routines.stepStatus.${step.status}`)} | ${escapeTableCell(step.detail ?? '')} (${formatRoutineDuration(step.durationMs)}) |`),
    '',
    `_${t('routines.markdownFooter')}_`,
  ];
  return lines.join('\n');
}

/** Descrição curta do passo (lista, progresso e relatório). */
export function describeRoutineStep(step: RoutineStep): string {
  switch (step.type) {
    case 'setGroup':
      return t(step.enabled ? 'routines.describeGroupOn' : 'routines.describeGroupOff', { name: step.groupName || '?' });
    case 'setEnvironment':
      return step.environmentId || step.environmentName
        ? t('routines.describeEnvironment', { name: step.environmentName || '?' }) : t('routines.describeEnvironmentNone');
    case 'timeTravel':
      return step.presetId || step.presetName ? t('routines.describeTimeTravel', { name: step.presetName || '?' }) : t('routines.describeTimeTravelOff');
    case 'persona': return t('routines.describePersona', { name: step.personaName || '?' });
    case 'openUrl': return t('routines.describeOpenUrl', { url: step.url || '?' });
    case 'reloadTab': return t('routines.describeReload');
    case 'wait': return t('routines.describeWait', { duration: formatRoutineDuration(step.ms) });
    case 'waitForRequest':
      return t('routines.describeWaitForRequest', { request: describeRequestMatch(step.match), timeout: formatRoutineDuration(step.timeoutMs) });
    case 'expectRequest':
      return t(step.shouldHappen ? 'routines.describeExpectHappened' : 'routines.describeExpectNotHappened', { request: describeRequestMatch(step.match) });
    case 'checkAssertions':
      return step.assertionIds.length ? t('routines.describeAssertionsSome', { count: step.assertionIds.length }) : t('routines.describeAssertionsAll');
    case 'manual': return t('routines.describeManual', { text: step.instruction || '?' });
  }
}

export function describeRequestMatch(match: RoutineRequestMatch): string {
  return `${match.method || '*'} ${match.url || '?'}`;
}
