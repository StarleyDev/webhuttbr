/**
 * Seção "Ambientes" das Configurações: criar, renomear, excluir e editar as variáveis
 * `{{env.nome}}` de cada ambiente, sem limite de quantidade. Cada cartão guarda a edição
 * num rascunho até "Salvar", então uma mudança vinda de fora não apaga o que está sendo digitado.
 */
import { createElement, showToast } from '../shared/dom';
import { getCleanEnvironmentVariables, getEnvironmentTone, isEnvironmentVariableNameValid } from '../shared/environments';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  STORAGE_KEYS, createEnvironment, getActiveEnvironmentId, getEnvironments, saveActiveEnvironmentId, updateEnvironments,
} from '../shared/storage';
import type { Environment } from '../shared/types';
import { limitKvScrollAreas } from './kv-scroll';
import { renderNameValueListEditor } from './list-editors';

export const ENVIRONMENTS_SECTION_ID = 'environments-settings';

/** Edições ainda não salvas, por id do ambiente. */
const environmentDrafts = new Map<string, Environment>();
let sectionContainer: HTMLElement | undefined;
let isStorageListenerInstalled = false;

function getEnvironmentSaveError(environment: Environment): string | undefined {
  if (!environment.name.trim()) return t('environment.nameRequired');
  const invalid = getCleanEnvironmentVariables(environment.variables).find((v) => !isEnvironmentVariableNameValid(v.name));
  return invalid ? t('groupVars.invalidName', { name: invalid.name }) : undefined;
}

async function saveEnvironmentDraft(environmentId: string, error: HTMLElement): Promise<void> {
  const draft = environmentDrafts.get(environmentId);
  if (!draft) return;
  const saveError = getEnvironmentSaveError(draft);
  if (saveError) {
    error.textContent = saveError;
    return;
  }
  const cleaned: Environment = { id: draft.id, name: draft.name.trim(), variables: getCleanEnvironmentVariables(draft.variables) };
  environmentDrafts.delete(environmentId);
  await updateEnvironments((environments) => environments.map((e) => (e.id === environmentId ? cleaned : e)));
  showToast(t('environment.saved', { name: cleaned.name }));
}

async function removeEnvironmentAfterConfirm(environment: Environment, isActive: boolean): Promise<void> {
  if (!confirm(t('environment.confirmDelete', { name: environment.name }))) return;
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

function renderEnvironmentCard(stored: Environment, isActive: boolean): HTMLElement {
  const draft = environmentDrafts.get(stored.id) ?? structuredClone(stored);
  const isDirty = environmentDrafts.has(stored.id);
  const error = createElement('div', { class: 'small status-error' });
  const markDirty = () => {
    error.textContent = '';
    if (environmentDrafts.has(stored.id)) return;
    environmentDrafts.set(stored.id, draft);
    card.classList.add('environment-card-dirty');
  };
  const redrawCard = () => card.replaceWith(renderEnvironmentCard(stored, isActive));

  const variablesContainer = createElement('div', {},
    renderNameValueListEditor(draft.variables, `environment-${stored.id}`, {
      add: t('groupVars.add'), namePlaceholder: 'baseUrl', valuePlaceholder: 'http://localhost:3000', remove: t('groupVars.remove'),
    }, {
      onStructureChanged: () => { markDirty(); redrawCard(); },
      onValueChanged: markDirty,
    }));

  const card: HTMLElement = createElement('div', { class: `environment-card stack ${isDirty ? 'environment-card-dirty' : ''}`, 'data-environment-id': stored.id },
    createElement('div', { class: 'row' },
      createElement('span', { class: `environment-dot environment-dot-${getEnvironmentTone(draft.name)}` }),
      createElement('input', {
        type: 'text', class: 'environment-name', value: draft.name, placeholder: t('environment.namePlaceholder'),
        'aria-label': t('environment.namePlaceholder'),
        oninput: (e: Event) => { draft.name = (e.target as HTMLInputElement).value; markDirty(); },
      }),
      isActive
        ? createElement('span', { class: 'badge environment-active-badge' }, t('environment.active'))
        : createElement('button', { class: 'btn', onclick: () => void saveActiveEnvironmentId(stored.id) }, t('environment.activate')),
      createElement('div', { class: 'grow' }),
      createElement('button', {
        class: 'icon-button', title: t('environment.delete'), 'aria-label': t('environment.delete'),
        onclick: () => void removeEnvironmentAfterConfirm(stored, isActive),
      }, createIcon('trash')),
    ),
    variablesContainer,
    error,
    createElement('div', { class: 'row' },
      createElement('button', { class: 'btn btn-primary', onclick: () => void saveEnvironmentDraft(stored.id, error) }, t('editor.save')),
      createElement('button', {
        class: 'btn environment-discard',
        onclick: () => { environmentDrafts.delete(stored.id); redrawCard(); },
      }, t('environment.discard')),
    ),
  );
  queueMicrotask(() => limitKvScrollAreas(variablesContainer));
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
  container.replaceChildren(
    createElement('h3', { class: 'row', style: 'gap: 6px' }, createIcon('circle-dot', { tone: 'ref' }), t('environment.title')),
    createElement('div', { class: 'help' }, t('environment.help')),
    ...environments.map((environment) => renderEnvironmentCard(environment, environment.id === activeId)),
    createElement('div', { class: 'row' },
      createElement('button', { class: 'btn', id: 'add-environment', onclick: () => void addEnvironment(environments.length) },
        createIcon('plus', { tone: 'outgoing' }), ` ${t('environment.add')}`),
    ),
  );
}

/** Seção para as Configurações; redesenha sozinha quando ambientes ou o ativo mudam no storage. */
export function createEnvironmentsSection(): HTMLElement {
  sectionContainer = createElement('section', { class: 'card stack', id: ENVIRONMENTS_SECTION_ID });
  void renderEnvironmentsSection();
  if (!isStorageListenerInstalled) {
    isStorageListenerInstalled = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes)) {
        void renderEnvironmentsSection();
      }
    });
  }
  return sectionContainer;
}
