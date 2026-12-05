/**
 * Configurações → "Pasta do projeto": regras como código na pasta `.webhutt/` do repositório.
 * Conectar a pasta, ver o estado, puxar (o que outros mudaram via git pull) e enviar (o daqui),
 * com prévia e conflito; envio automático com espera e releitura periódica com o painel aberto.
 */
import { showAlertDialog, showContentDialog } from '../shared/app-dialog';
import { createElement, formatTime, showToast } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { ProjectFolderFileErrorCode } from '../shared/project-folder-files';
import { STORAGE_KEYS } from '../shared/storage';
import {
  ENVIRONMENTS_ENTITY_KEY, UNGROUPED_ENTITY_KEY, getSyncRuleDiff, type SyncEntity, type SyncEntityChange, type SyncSideChange,
} from '../shared/sync-entities';
import { registerCommandProvider, type PaletteCommand } from './command-registry';
import {
  isProjectFolderPickerAvailable, pickProjectFolder, removeProjectFolderHandle, requestProjectFolderPermission, saveProjectFolderHandle,
  getSavedProjectFolderHandle,
} from './project-folder-access';
import {
  getProjectFolderAccessState, getProjectFolderPullChanges, getProjectFolderPushChanges, getProjectFolderSettings, getProjectFolderSnapshot,
  pullFromProjectFolder, pushToProjectFolder, removeProjectFolderBase, saveProjectFolderSettings, type ProjectFolderSettings,
  type ProjectFolderSnapshot,
} from './project-folder-sync';
import { createSettingsCard } from './settings-card';

/** Espera depois de uma mudança aqui antes de enviar sozinho (o editor salva em rajadas). */
const AUTO_WRITE_DELAY_MS = 1_500;
/** Intervalo da releitura da pasta com o painel aberto. */
const REREAD_INTERVAL_MS = 30_000;

type FolderViewState =
  | { kind: 'unsupported' }
  | { kind: 'disconnected' }
  | { kind: 'needsPermission'; folderName?: string }
  | { kind: 'loading'; folderName?: string }
  | { kind: 'error'; folderName?: string; message: string }
  | { kind: 'ready'; snapshot: ProjectFolderSnapshot; checkedAt: number };

let viewState: FolderViewState = { kind: 'loading' };
let settings: ProjectFolderSettings = { isAutoWriteEnabled: false, isAutoRereadEnabled: true };
let cardBody: HTMLElement | undefined;
let autoWriteTimer: ReturnType<typeof setTimeout> | undefined;
let rereadTimer: ReturnType<typeof setInterval> | undefined;
let isBusy = false;

const FILE_ERROR_KEYS: Record<ProjectFolderFileErrorCode, TranslationKey> = {
  invalidJson: 'projectFolder.errorInvalidJson',
  wrongFormat: 'projectFolder.errorWrongFormat',
  missingGroup: 'projectFolder.errorMissingGroup',
  duplicateGroup: 'projectFolder.errorDuplicateGroup',
};

const SIDE_CHANGE_KEYS: Record<Exclude<SyncSideChange, 'none'>, TranslationKey> = {
  added: 'projectFolder.changeAdded',
  changed: 'projectFolder.changeChanged',
  removed: 'projectFolder.changeRemoved',
};

// ───────────── estado ─────────────

/** Relê os dois lados (sem pedir autorização) e redesenha o cartão. */
export async function refreshProjectFolderState(): Promise<void> {
  if (!isProjectFolderPickerAvailable() && !(await getSavedProjectFolderHandle())) {
    viewState = { kind: 'unsupported' };
    renderProjectFolderCard();
    return;
  }
  const access = await getProjectFolderAccessState();
  if (access.state === 'disconnected') viewState = { kind: 'disconnected' };
  else if (access.state === 'needsPermission') viewState = { kind: 'needsPermission', folderName: access.folderName };
  else {
    try {
      viewState = { kind: 'ready', snapshot: await getProjectFolderSnapshot(), checkedAt: Date.now() };
    } catch (error) {
      viewState = { kind: 'error', folderName: access.folderName, message: (error as Error).message };
    }
  }
  renderProjectFolderCard();
}

function getEntityLabel(key: string, entity: SyncEntity | undefined): string {
  if (key === UNGROUPED_ENTITY_KEY) return t('projectFolder.entityUngrouped');
  if (key === ENVIRONMENTS_ENTITY_KEY) return t('projectFolder.entityEnvironments');
  return t('projectFolder.entityGroup', { name: entity?.kind === 'group' ? entity.group.name : key });
}

function getChangeLabel(snapshot: ProjectFolderSnapshot, change: SyncEntityChange): string {
  return getEntityLabel(change.key, snapshot.localEntities.get(change.key) ?? snapshot.disk.entities.get(change.key));
}

interface StatusSummary {
  tone: 'ok' | 'warn' | 'danger' | 'muted';
  text: string;
}

function getStatusSummary(): StatusSummary {
  switch (viewState.kind) {
    case 'unsupported': return { tone: 'muted', text: t('projectFolder.statusUnsupported') };
    case 'disconnected': return { tone: 'muted', text: t('projectFolder.statusDisconnected') };
    case 'needsPermission': return { tone: 'warn', text: t('projectFolder.statusNeedsPermission') };
    case 'loading': return { tone: 'muted', text: t('projectFolder.statusLoading') };
    case 'error': return { tone: 'danger', text: t('projectFolder.statusError') };
    default: break;
  }
  const { snapshot } = viewState;
  if (snapshot.disk.errors.length) return { tone: 'danger', text: t('projectFolder.statusFileErrors', { count: snapshot.disk.errors.length }) };
  const conflicts = snapshot.changes.filter((change) => change.isConflict).length;
  if (conflicts) return { tone: 'danger', text: t('projectFolder.statusConflicts', { count: conflicts }) };
  const toPull = snapshot.changes.filter((change) => change.remote !== 'none').length;
  const toPush = snapshot.changes.filter((change) => change.local !== 'none').length;
  if (toPull && toPush) return { tone: 'warn', text: t('projectFolder.statusBoth', { pull: toPull, push: toPush }) };
  if (toPull) return { tone: 'warn', text: t('projectFolder.statusToPull', { count: toPull }) };
  if (toPush) return { tone: 'warn', text: t('projectFolder.statusToPush', { count: toPush }) };
  return { tone: 'ok', text: t('projectFolder.statusSynced') };
}

// ───────────── ações ─────────────

async function connectProjectFolder(): Promise<void> {
  let handle: FileSystemDirectoryHandle | undefined;
  try {
    handle = await pickProjectFolder();
  } catch (error) {
    showToast(t('projectFolder.connectFailed', { error: (error as Error).message }), 'error');
    return;
  }
  if (!handle) return;
  await saveProjectFolderHandle(handle);
  await removeProjectFolderBase();
  showToast(t('projectFolder.connected', { name: handle.name }));
  await refreshProjectFolderState();
}

async function reauthorizeProjectFolder(): Promise<void> {
  const handle = await getSavedProjectFolderHandle();
  if (!handle) return;
  const isGranted = await requestProjectFolderPermission(handle).catch(() => false);
  if (!isGranted) showToast(t('projectFolder.permissionDenied'), 'error');
  await refreshProjectFolderState();
}

async function disconnectProjectFolder(): Promise<void> {
  await removeProjectFolderHandle();
  await removeProjectFolderBase();
  showToast(t('projectFolder.disconnected'));
  await refreshProjectFolderState();
}

/** Linha da prévia: o tipo da mudança, a entidade e as regras que mudam. */
function createPreviewRow(label: string, change: Exclude<SyncSideChange, 'none'>, from: SyncEntity | undefined, to: SyncEntity | undefined): HTMLElement {
  const diff = getSyncRuleDiff(from, to);
  const details = [
    diff.added.length ? t('projectFolder.rulesAdded', { count: diff.added.length, names: diff.added.join(', ') }) : '',
    diff.changed.length ? t('projectFolder.rulesChanged', { count: diff.changed.length, names: diff.changed.join(', ') }) : '',
    diff.removed.length ? t('projectFolder.rulesRemoved', { count: diff.removed.length, names: diff.removed.join(', ') }) : '',
  ].filter(Boolean);
  return createElement('li', { class: `folder-preview-item is-${change}`, 'data-change': change },
    createElement('span', { class: `folder-change-badge is-${change}` }, t(SIDE_CHANGE_KEYS[change])),
    createElement('span', { class: 'folder-preview-text' },
      createElement('strong', {}, label),
      ...details.map((detail) => createElement('span', { class: 'folder-preview-detail' }, detail)),
    ),
  );
}

/**
 * Prévia de "Puxar" ou "Enviar": o que muda e, nos conflitos, a escolha de sobrescrever (desmarcada:
 * o conflito fica para depois). Devolve as mudanças escolhidas, ou undefined se cancelou.
 */
async function showProjectFolderPreview(snapshot: ProjectFolderSnapshot, direction: 'pull' | 'push'): Promise<SyncEntityChange[] | undefined> {
  const isPull = direction === 'pull';
  const plain = snapshot.changes.filter((change) => !change.isConflict && (isPull ? change.remote : change.local) !== 'none');
  const conflicts = snapshot.changes.filter((change) => change.isConflict);
  const skippedOther = snapshot.changes.length - plain.length - conflicts.length;
  if (!plain.length && !conflicts.length) {
    showToast(t(isPull ? 'projectFolder.nothingToPull' : 'projectFolder.nothingToPush'));
    return undefined;
  }
  const getFromTo = (key: string) => (isPull
    ? [snapshot.localEntities.get(key), snapshot.disk.entities.get(key)]
    : [snapshot.disk.entities.get(key), snapshot.localEntities.get(key)]) as [SyncEntity | undefined, SyncEntity | undefined];
  const getVisibleChange = (change: SyncEntityChange): Exclude<SyncSideChange, 'none'> => {
    const [from, to] = getFromTo(change.key);
    if (!from) return 'added';
    if (!to) return 'removed';
    return 'changed';
  };
  const checkboxes = conflicts.map((change) => createElement('input', {
    type: 'checkbox', 'data-conflict-key': change.key, 'aria-describedby': 'folder-conflict-help',
  }));
  const skippedWarnings = [...snapshot.disk.skippedRules].map(([fileName, count]) =>
    createElement('li', {}, t('projectFolder.skippedRules', { count, file: fileName })));
  const body = [
    createElement('p', { class: 'app-dialog-message' }, t(isPull ? 'projectFolder.pullPreviewIntro' : 'projectFolder.pushPreviewIntro', { name: snapshot.folderName })),
    plain.length ? createElement('ul', { class: 'folder-preview-list', 'aria-label': t('projectFolder.previewChangesLabel') },
      ...plain.map((change) => {
        const [from, to] = getFromTo(change.key);
        return createPreviewRow(getChangeLabel(snapshot, change), getVisibleChange(change), from, to);
      })) : createElement('p', { class: 'help' }, t('projectFolder.previewOnlyConflicts')),
    ...(conflicts.length ? [
      createElement('h4', { class: 'folder-preview-heading' }, t('projectFolder.conflictsTitle', { count: conflicts.length })),
      createElement('p', { class: 'help', id: 'folder-conflict-help' }, t(isPull ? 'projectFolder.conflictPullHelp' : 'projectFolder.conflictPushHelp')),
      createElement('ul', { class: 'folder-preview-list' },
        ...conflicts.map((change, index) => {
          const [from, to] = getFromTo(change.key);
          return createElement('li', { class: 'folder-preview-item is-conflict' },
            createElement('label', { class: 'folder-conflict-choice' }, checkboxes[index],
              createElement('span', { class: 'folder-preview-text' },
                createElement('strong', {}, getChangeLabel(snapshot, change)),
                createElement('span', { class: 'folder-preview-detail' },
                  t(isPull ? 'projectFolder.conflictUseDisk' : 'projectFolder.conflictUseLocal')),
                ...[getSyncRuleDiff(from, to)].flatMap((diff) => [
                  diff.added.length ? t('projectFolder.rulesAdded', { count: diff.added.length, names: diff.added.join(', ') }) : '',
                  diff.changed.length ? t('projectFolder.rulesChanged', { count: diff.changed.length, names: diff.changed.join(', ') }) : '',
                  diff.removed.length ? t('projectFolder.rulesRemoved', { count: diff.removed.length, names: diff.removed.join(', ') }) : '',
                ].filter(Boolean).map((text) => createElement('span', { class: 'folder-preview-detail' }, text))),
              ),
            ),
          );
        })),
    ] : []),
    skippedOther > 0 ? createElement('p', { class: 'help' }, t(isPull ? 'projectFolder.pendingPushNote' : 'projectFolder.pendingPullNote', { count: skippedOther })) : null,
    skippedWarnings.length ? createElement('ul', { class: 'folder-preview-warnings', role: 'note' }, ...skippedWarnings) : null,
  ].filter((node) => node !== null) as Node[];
  const isConfirmed = await showContentDialog({
    title: t(isPull ? 'projectFolder.pullPreviewTitle' : 'projectFolder.pushPreviewTitle'),
    body,
    confirmLabel: t(isPull ? 'projectFolder.pull' : 'projectFolder.push'),
    tone: 'primary',
  });
  if (!isConfirmed) return undefined;
  const chosen = new Set(checkboxes.filter((box) => box.checked).map((box) => box.dataset.conflictKey as string));
  return isPull ? getProjectFolderPullChanges(snapshot, chosen) : getProjectFolderPushChanges(snapshot, chosen);
}

/** Erros de arquivo: nada é puxado nem enviado até corrigir (evita apagar regra por engano). */
async function showProjectFolderFileErrors(snapshot: ProjectFolderSnapshot): Promise<void> {
  await showAlertDialog({
    title: t('projectFolder.fileErrorsTitle'),
    message: snapshot.disk.errors.map((error) => `${error.fileName}: ${t(FILE_ERROR_KEYS[error.code], { detail: error.detail ?? '' })}`).join(' · '),
  });
}

async function runProjectFolderTransfer(direction: 'pull' | 'push'): Promise<void> {
  if (isBusy) return;
  isBusy = true;
  try {
    await refreshProjectFolderState();
    if (viewState.kind !== 'ready') {
      if (viewState.kind === 'needsPermission') showToast(t('projectFolder.statusNeedsPermission'), 'error');
      return;
    }
    const { snapshot } = viewState;
    if (snapshot.disk.errors.length) {
      await showProjectFolderFileErrors(snapshot);
      return;
    }
    const changes = await showProjectFolderPreview(snapshot, direction);
    if (!changes) return;
    if (!changes.length) {
      showToast(t('projectFolder.conflictsKept'));
      return;
    }
    if (direction === 'pull') {
      const count = await pullFromProjectFolder(snapshot, changes);
      showToast(t('projectFolder.pulled', { count }));
    } else {
      const count = await pushToProjectFolder(snapshot, changes);
      showToast(t('projectFolder.pushed', { count }));
    }
  } catch (error) {
    showToast(t('projectFolder.transferFailed', { error: (error as Error).message }), 'error');
  } finally {
    isBusy = false;
    await refreshProjectFolderState();
  }
}

/** Envio automático: grava só o que mudou aqui e não está em conflito; o resto fica no estado. */
async function writeProjectFolderAutomatically(): Promise<void> {
  if (isBusy || !settings.isAutoWriteEnabled) return;
  isBusy = true;
  try {
    const access = await getProjectFolderAccessState();
    if (access.state !== 'ready') return;
    const snapshot = await getProjectFolderSnapshot();
    if (snapshot.disk.errors.length) return;
    const changes = getProjectFolderPushChanges(snapshot, new Set());
    if (changes.length) await pushToProjectFolder(snapshot, changes);
  } catch {
    // O estado mostra o erro na próxima leitura.
  } finally {
    isBusy = false;
    await refreshProjectFolderState();
  }
}

function scheduleProjectFolderAutoWrite(): void {
  if (autoWriteTimer !== undefined) clearTimeout(autoWriteTimer);
  autoWriteTimer = setTimeout(() => {
    autoWriteTimer = undefined;
    if (settings.isAutoWriteEnabled) void writeProjectFolderAutomatically();
    else if (viewState.kind === 'ready') void refreshProjectFolderState();
  }, AUTO_WRITE_DELAY_MS);
}

function updateProjectFolderRereadTimer(): void {
  if (rereadTimer !== undefined) clearInterval(rereadTimer);
  rereadTimer = undefined;
  if (!settings.isAutoRereadEnabled) return;
  rereadTimer = setInterval(() => {
    if (!isBusy && (viewState.kind === 'ready' || viewState.kind === 'error')) void refreshProjectFolderState();
  }, REREAD_INTERVAL_MS);
}

async function updateProjectFolderSettings(change: Partial<ProjectFolderSettings>): Promise<void> {
  settings = { ...settings, ...change };
  await saveProjectFolderSettings(settings);
  updateProjectFolderRereadTimer();
  if (change.isAutoWriteEnabled) scheduleProjectFolderAutoWrite();
}

// ───────────── tela ─────────────

function createOptionRow(id: string, title: string, help: string, isChecked: boolean, onChange: (isChecked: boolean) => void): HTMLElement {
  const checkbox = createElement('input', {
    type: 'checkbox', id, checked: isChecked, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked),
  });
  return createElement('label', { class: 'settings-option-row' },
    createElement('span', { class: 'settings-option-text' },
      createElement('span', { class: 'settings-option-stack' },
        createElement('strong', {}, title),
        createElement('span', { class: 'settings-option-help' }, help),
      ),
    ),
    checkbox,
  );
}

function createActionButton(id: string, icon: Parameters<typeof createIcon>[0], label: string, onClick: () => void, isPrimary = false): HTMLButtonElement {
  return createElement('button', { type: 'button', class: `btn ${isPrimary ? 'btn-primary' : ''}`, id, onclick: onClick },
    createIcon(icon), ` ${label}`);
}

function renderProjectFolderCard(): void {
  if (!cardBody?.isConnected) return;
  const summary = getStatusSummary();
  const folderName = viewState.kind === 'ready' ? viewState.snapshot.folderName
    : 'folderName' in viewState ? viewState.folderName : undefined;
  const status = createElement('div', { class: 'folder-sync-status', role: 'status', 'aria-live': 'polite', id: 'project-folder-status' },
    createElement('span', { class: `sync-state-dot is-${summary.tone}`, 'aria-hidden': 'true' }),
    createElement('span', { class: 'folder-sync-status-text' }, summary.text),
    viewState.kind === 'ready' ? createElement('span', { class: 'muted small' }, t('projectFolder.checkedAt', { time: formatTime(viewState.checkedAt) })) : null,
  );
  const actions = createElement('div', { class: 'row folder-sync-actions' });
  if (viewState.kind === 'disconnected') {
    actions.append(createActionButton('project-folder-connect', 'folder', t('projectFolder.connect'), () => void connectProjectFolder(), true));
  } else if (viewState.kind === 'needsPermission') {
    actions.append(
      createActionButton('project-folder-reauthorize', 'key-round', t('projectFolder.reauthorize'), () => void reauthorizeProjectFolder(), true),
      createActionButton('project-folder-disconnect', 'x', t('projectFolder.disconnect'), () => void disconnectProjectFolder()),
    );
  } else if (viewState.kind === 'ready' || viewState.kind === 'error') {
    const hasPull = viewState.kind === 'ready' && viewState.snapshot.changes.some((change) => change.remote !== 'none');
    actions.append(
      createActionButton('project-folder-pull', 'download', t('projectFolder.pull'), () => void runProjectFolderTransfer('pull'), hasPull),
      createActionButton('project-folder-push', 'upload', t('projectFolder.push'), () => void runProjectFolderTransfer('push')),
      createActionButton('project-folder-reread', 'reload', t('projectFolder.reread'), () => void refreshProjectFolderState()),
      createActionButton('project-folder-change', 'folder', t('projectFolder.change'), () => void connectProjectFolder()),
      createActionButton('project-folder-disconnect', 'x', t('projectFolder.disconnect'), () => void disconnectProjectFolder()),
    );
  }
  const fileErrors = viewState.kind === 'ready' && viewState.snapshot.disk.errors.length
    ? createElement('ul', { class: 'folder-file-errors', role: 'alert' },
      ...viewState.snapshot.disk.errors.map((error) => createElement('li', {},
        createElement('code', {}, error.fileName), ` — ${t(FILE_ERROR_KEYS[error.code], { detail: error.detail ?? '' })}`)))
    : null;
  const isConnected = viewState.kind !== 'disconnected' && viewState.kind !== 'unsupported';
  cardBody.replaceChildren(...[
    folderName ? createElement('div', { class: 'folder-sync-name' }, createIcon('folder', { tone: 'ref' }),
      createElement('code', {}, `${folderName}/.webhutt/`)) : null,
    status,
    viewState.kind === 'error' ? createElement('p', { class: 'settings-card-note status-error' }, viewState.message) : null,
    fileErrors,
    actions,
    isConnected ? createElement('div', { class: 'settings-option-list' },
      createOptionRow('project-folder-auto-write', t('projectFolder.autoWrite'), t('projectFolder.autoWriteHelp'), settings.isAutoWriteEnabled,
        (isChecked) => void updateProjectFolderSettings({ isAutoWriteEnabled: isChecked })),
      createOptionRow('project-folder-auto-reread', t('projectFolder.autoReread'), t('projectFolder.autoRereadHelp'), settings.isAutoRereadEnabled,
        (isChecked) => void updateProjectFolderSettings({ isAutoRereadEnabled: isChecked })),
    ) : null,
    createElement('p', { class: 'settings-card-note' }, t('projectFolder.secretsNote')),
  ].filter((node) => !!node) as Node[]);
}

/** Cartão das Configurações (recriado a cada redesenho da aba; o estado fica no módulo). */
export function createProjectFolderSection(): HTMLElement {
  cardBody = createElement('div', { class: 'folder-sync-body' });
  const card = createSettingsCard(
    { title: t('projectFolder.title'), description: t('projectFolder.description'), id: 'project-folder-settings' },
    cardBody,
  );
  renderProjectFolderCard();
  return card;
}

/** Liga o envio automático, a releitura periódica e os comandos da paleta (uma vez, no início do painel). */
export function initProjectFolderSync(): void {
  void getProjectFolderSettings().then((stored) => {
    settings = stored;
    updateProjectFolderRereadTimer();
    return refreshProjectFolderState();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes || STORAGE_KEYS.environments in changes) {
      if (viewState.kind === 'ready') scheduleProjectFolderAutoWrite();
    }
  });
  registerCommandProvider('settings.projectFolder', buildProjectFolderCommands);
}

function buildProjectFolderCommands(): PaletteCommand[] {
  if (viewState.kind !== 'ready' && viewState.kind !== 'needsPermission') return [];
  return [
    { id: 'projectFolder.pull', category: 'settings', icon: 'download', title: t('projectFolder.commandPull'),
      keywords: ['git', 'pull', '.webhutt', 'pasta', 'folder', 'disco', 'disk'], run: () => runProjectFolderTransfer('pull') },
    { id: 'projectFolder.push', category: 'settings', icon: 'upload', title: t('projectFolder.commandPush'),
      keywords: ['git', 'push', '.webhutt', 'pasta', 'folder', 'disco', 'disk'], run: () => runProjectFolderTransfer('push') },
  ];
}
