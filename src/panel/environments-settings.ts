/**
 * Seção "Ambientes" das Configurações: criar, renomear, excluir e editar as variáveis
 * `{{env.nome}}` de cada ambiente, sem limite de quantidade. As alterações são salvas sozinhas
 * logo depois de digitar (se válidas); a gravação própria não redesenha a seção, para o campo em
 * edição não perder o foco.
 */
import { createElement, formatTime } from '../shared/dom';
import { stringifyWithSortedKeys } from '../shared/stable-json';
import { getCleanEnvironmentVariables, getEnvironmentTone, isEnvironmentVariableNameValid } from '../shared/environments';
import { showConfirmDialog } from '../shared/app-dialog';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  STORAGE_KEYS, createEnvironment, getActiveEnvironmentId, getEnvironments, saveActiveEnvironmentId, updateEnvironments,
} from '../shared/storage';
import type { Environment, HeaderEntry } from '../shared/types';
import { createSettingsCard } from './settings-card';

export const ENVIRONMENTS_SECTION_ID = 'environments-settings';

/** Edições ainda não salvas, por id do ambiente. */
const environmentDrafts = new Map<string, Environment>();
/** Espera entre a última tecla e o salvamento automático do ambiente. */
const ENVIRONMENT_AUTO_SAVE_DELAY_MS = 700;
const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Listas gravadas por este painel: o storage.onChanged delas não redesenha a seção. */
const ownSavedEnvironmentSignatures = new Set<string>();
let sectionContainer: HTMLElement | undefined;
let isStorageListenerInstalled = false;

function getEnvironmentSaveError(environment: Environment): string | undefined {
  if (!environment.name.trim()) return t('environment.nameRequired');
  const invalid = getCleanEnvironmentVariables(environment.variables).find((v) => !isEnvironmentVariableNameValid(v.name));
  return invalid ? t('groupVars.invalidName', { name: invalid.name }) : undefined;
}

/** Salva o rascunho do ambiente se ele estiver válido; senão mostra o motivo no cartão. */
async function saveEnvironmentDraft(environmentId: string, status: HTMLElement): Promise<void> {
  const draft = environmentDrafts.get(environmentId);
  if (!draft) return;
  const saveError = getEnvironmentSaveError(draft);
  if (saveError) {
    status.textContent = t('editor.autoSaveBlocked', { error: saveError });
    status.className = 'small status-warn';
    return;
  }
  const cleaned: Environment = { id: draft.id, name: draft.name.trim(), variables: getCleanEnvironmentVariables(draft.variables) };
  environmentDrafts.delete(environmentId);
  await updateEnvironments((environments) => {
    const next = environments.map((e) => (e.id === environmentId ? cleaned : e));
    ownSavedEnvironmentSignatures.add(stringifyWithSortedKeys(next));
    return next;
  });
  status.textContent = t('editor.autoSaved', { time: formatTime(Date.now()) });
  status.className = 'small status-ok';
}

function scheduleEnvironmentAutoSave(environmentId: string, status: HTMLElement): void {
  clearTimeout(autoSaveTimers.get(environmentId));
  autoSaveTimers.set(environmentId, setTimeout(() => void saveEnvironmentDraft(environmentId, status), ENVIRONMENT_AUTO_SAVE_DELAY_MS));
}

async function removeEnvironmentAfterConfirm(environment: Environment, isActive: boolean): Promise<void> {
  if (!await showConfirmDialog({
    title: t('dialog.deleteEnvironmentTitle'), message: t('environment.confirmDelete', { name: environment.name }),
    confirmLabel: t('dialog.delete'), tone: 'danger',
  })) return;
  environmentDrafts.delete(environment.id);
  if (isActive) await saveActiveEnvironmentId(undefined);
  await updateEnvironments((environments) => environments.filter((e) => e.id !== environment.id));
}

async function addEnvironment(currentCount: number): Promise<void> {
  const environment = createEnvironment(t('environment.defaultName', { number: currentCount + 1 }));
  // Já abre com uma linha para a primeira variável.
  environmentDrafts.set(environment.id, { ...environment, variables: [{ name: 'baseUrl', value: '' }] });
  await updateEnvironments((environments) => [...environments, environment]);
}

/** Nome com cara de segredo: o valor aparece em âmbar (como o token no mockup), em vez de verde. */
const SECRET_VARIABLE_NAME_PATTERN = /token|secret|senha|password|key|auth/i;

function getVariableValueClass(name: string): string {
  return `environment-variable-value mono ${SECRET_VARIABLE_NAME_PATTERN.test(name) ? 'is-secret' : ''}`;
}

/**
 * Variáveis do ambiente como blocos (nome `env.x` em cinza, valor em verde), editáveis no lugar.
 * Digitar só chama `onValueChanged` (sem redesenhar, para não perder o foco); adicionar ou remover
 * chama `onStructureChanged`.
 */
function renderEnvironmentVariablesEditor(
  variables: HeaderEntry[],
  { onStructureChanged, onValueChanged }: { onStructureChanged: () => void; onValueChanged: () => void },
): HTMLElement {
  const blocks = variables.map((variable, index) => {
    const valueInput = createElement('input', {
      type: 'text', class: getVariableValueClass(variable.name), value: variable.value,
      placeholder: t('environment.variableValuePlaceholder'), 'aria-label': t('environment.variableValuePlaceholder'),
      spellcheck: 'false',
      oninput: (e: Event) => { variable.value = (e.target as HTMLInputElement).value; onValueChanged(); },
    });
    return createElement('div', { class: 'environment-variable' },
      createElement('div', { class: 'environment-variable-head' },
        createElement('span', { class: 'environment-variable-prefix mono' }, 'env.'),
        createElement('input', {
          type: 'text', class: 'environment-variable-name mono', value: variable.name,
          placeholder: t('environment.variableNamePlaceholder'), 'aria-label': t('environment.variableNamePlaceholder'),
          spellcheck: 'false',
          oninput: (e: Event) => {
            variable.name = (e.target as HTMLInputElement).value;
            valueInput.className = getVariableValueClass(variable.name);
            onValueChanged();
          },
        }),
        createElement('button', {
          type: 'button', class: 'icon-button environment-variable-remove', title: t('groupVars.remove'), 'aria-label': t('groupVars.remove'),
          onclick: () => { variables.splice(index, 1); onStructureChanged(); },
        }, createIcon('x')),
      ),
      valueInput,
    );
  });
  return createElement('div', { class: 'environment-variables' },
    blocks.length ? createElement('div', { class: 'environment-variable-grid' }, ...blocks) : null,
    createElement('button', {
      type: 'button', class: 'settings-button environment-variable-add',
      onclick: () => { variables.push({ name: '', value: '' }); onStructureChanged(); },
    }, createIcon('plus', { tone: 'outgoing' }), ` ${t('groupVars.add')}`),
  );
}

function renderEnvironmentCard(stored: Environment, isActive: boolean): HTMLElement {
  const draft = environmentDrafts.get(stored.id) ?? structuredClone(stored);
  const status = createElement('div', { class: 'small muted' }, t('editor.autoSaveHint'));
  const markDirty = () => {
    environmentDrafts.set(stored.id, draft);
    scheduleEnvironmentAutoSave(stored.id, status);
  };
  const redrawCard = () => {
    const newCard = renderEnvironmentCard(stored, isActive);
    card.replaceWith(newCard);
  };

  const variablesContainer = renderEnvironmentVariablesEditor(draft.variables, {
    onStructureChanged: () => { markDirty(); redrawCard(); },
    onValueChanged: markDirty,
  });

  const card: HTMLElement = createElement('div', { class: `environment-card ${isActive ? 'is-active' : ''}`, 'data-environment-id': stored.id },
    createElement('div', { class: 'environment-card-head' },
      createElement('span', { class: `environment-dot environment-dot-${getEnvironmentTone(draft.name)}` }),
      createElement('input', {
        type: 'text', class: 'environment-name', value: draft.name, placeholder: t('environment.namePlaceholder'),
        'aria-label': t('environment.namePlaceholder'),
        oninput: (e: Event) => { draft.name = (e.target as HTMLInputElement).value; markDirty(); },
      }),
      isActive
        ? createElement('span', { class: 'badge environment-active-badge' }, t('environment.active'))
        : createElement('button', { type: 'button', class: 'settings-button', onclick: () => void saveActiveEnvironmentId(stored.id) }, t('environment.activate')),
      createElement('div', { class: 'grow' }),
      createElement('button', {
        class: 'icon-button', title: t('environment.delete'), 'aria-label': t('environment.delete'),
        onclick: () => void removeEnvironmentAfterConfirm(stored, isActive),
      }, createIcon('trash')),
    ),
    variablesContainer,
    status,
  );
  return card;
}

async function renderEnvironmentsSection(): Promise<void> {
  const container = sectionContainer;
  if (!container) return;
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  // Rascunho de ambiente excluído (aqui ou em outra aba) não serve mais.
  for (const id of environmentDrafts.keys()) {
    if (!environments.some((e) => e.id === id)) environmentDrafts.delete(id);
  }
  const title = createElement('span', {}, `${t('environment.title')} (`, createElement('code', { class: 'settings-code' }, '{{env.*}}'), ')');
  container.replaceChildren(...createSettingsCard({ title, description: t('environment.help') },
    ...environments.map((environment) => renderEnvironmentCard(environment, environment.id === activeId)),
    createElement('div', { class: 'row' },
      createElement('button', { type: 'button', class: 'settings-button', id: 'add-environment', onclick: () => void addEnvironment(environments.length) },
        createIcon('plus', { tone: 'outgoing' }), ` ${t('environment.add')}`),
    ),
  ).childNodes);
}

/** Seção para as Configurações; redesenha sozinha quando ambientes ou o ativo mudam no storage. */
export function createEnvironmentsSection(): HTMLElement {
  sectionContainer = createElement('section', { class: 'settings-card', id: ENVIRONMENTS_SECTION_ID });
  void renderEnvironmentsSection();
  if (!isStorageListenerInstalled) {
    isStorageListenerInstalled = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes)) return;
      // Gravação feita aqui mesmo pelo salvamento automático: a tela já mostra isso.
      const environmentsChange = changes[STORAGE_KEYS.environments];
      const signature = environmentsChange && !(STORAGE_KEYS.activeEnvironmentId in changes)
        ? stringifyWithSortedKeys(environmentsChange.newValue ?? []) : undefined;
      if (signature && ownSavedEnvironmentSignatures.delete(signature)) return;
      void renderEnvironmentsSection();
    });
  }
  return sectionContainer;
}
