/**
 * Seletor "Ambiente: [select]" no topo do painel. Trocar o ambiente grava só o id ativo: os
 * motores recalculam as regras na hora ({{env.*}}), sem salvar regra nenhuma. Mudanças feitas
 * em outro lugar (popup, Configurações, outra aba do painel) chegam pelo storage.
 */
import { createElement, getElementById } from '../shared/dom';
import { getEnvironmentTone } from '../shared/environments';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS, getActiveEnvironmentId, getEnvironments, saveActiveEnvironmentId } from '../shared/storage';

/** Valor da opção "Nenhum" (nenhum ambiente ativo: {{env.*}} fica como está). */
const NO_ENVIRONMENT_VALUE = '';

let openEnvironmentSettings: () => void = () => undefined;

export async function renderEnvironmentSelector(): Promise<void> {
  const container = getElementById('environment-selector');
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  if (environments.length === 0) {
    container.replaceChildren(
      createElement('button', { class: 'btn', id: 'configure-environments', title: t('environment.configureTitle'), onclick: () => openEnvironmentSettings() },
        createIcon('circle-dot'), ` ${t('environment.configure')}`),
    );
    return;
  }
  const activeEnvironment = environments.find((environment) => environment.id === activeId);
  const dot = createElement('span', {
    class: `environment-dot ${activeEnvironment ? `environment-dot-${getEnvironmentTone(activeEnvironment.name)}` : 'environment-dot-none'}`,
  });
  const select = createElement('select', {
    id: 'environment-select',
    title: t('environment.selectTitle'),
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      void saveActiveEnvironmentId(value === NO_ENVIRONMENT_VALUE ? undefined : value);
    },
  },
    createElement('option', { value: NO_ENVIRONMENT_VALUE, selected: !activeEnvironment }, t('environment.none')),
    ...environments.map((environment) =>
      createElement('option', { value: environment.id, selected: environment.id === activeEnvironment?.id }, environment.name)),
  );
  container.replaceChildren(
    createElement('label', { class: 'environment-selector' },
      dot, createElement('span', { class: 'muted small' }, t('environment.label')), select),
  );
}

/** `onOpenEnvironmentSettings`: abre a aba Configurações na seção de ambientes. */
export function initEnvironmentSelector(onOpenEnvironmentSettings: () => void): void {
  openEnvironmentSettings = onOpenEnvironmentSettings;
  void renderEnvironmentSelector();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes)) {
      void renderEnvironmentSelector();
    }
  });
}
