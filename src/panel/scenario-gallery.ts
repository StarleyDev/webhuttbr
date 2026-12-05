/**
 * Galeria de cenários prontos: o usuário escolhe um modelo (scenario-templates.ts), informa a
 * URL/API e o painel cria um grupo ligado com as regras do cenário, no topo da lista (prioridade).
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement, moveFocusBetweenItems } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon, type IconName, type IconTone } from '../shared/icons';
import { createRuleBehaviorBadges } from '../shared/rule-badges';
import { getRuleValidationErrors } from '../shared/rule-validation';
import {
  SCENARIO_TEMPLATES, buildScenarioRules, getScenarioGroupName, getScenarioMatchType, type ScenarioInput, type ScenarioTemplate,
} from '../shared/scenario-templates';
import { createGroup, updateGroups, updateRules } from '../shared/storage';
import type { Rule } from '../shared/types';

export interface ScenarioGalleryOptions {
  /** Valor inicial do "Qual URL/API?" (origem da aba atual; vazio = sem sugestão). */
  suggestedUrl: string;
  /** Grupo e regras gravados: o painel abre a primeira regra. */
  onScenarioCreated: (firstRuleId: string) => void;
}

/** Grava o grupo (ligado) e as regras do cenário no topo das listas: valem antes das regras que já existiam. */
async function saveScenarioGroup(template: ScenarioTemplate, input: ScenarioInput): Promise<Rule[]> {
  const group = createGroup(getScenarioGroupName(template, input.url));
  const scenarioRules = buildScenarioRules(template, input, group.id);
  await updateGroups((groups) => [group, ...groups]);
  await updateRules((rules) => [...scenarioRules, ...rules]);
  return scenarioRules;
}

function renderScenarioPreview(template: ScenarioTemplate, input: ScenarioInput): HTMLElement {
  const url = input.url.trim();
  const previewRules = buildScenarioRules(template, { ...input, url: url || '…' });
  const matchLabel = t(`match.${getScenarioMatchType(url)}` as TranslationKey);
  return createElement('div', { class: 'scenario-preview stack' },
    createElement('div', { class: 'scenario-preview-title' }, t('scenarios.previewTitle')),
    createElement('div', { class: 'small' }, t('scenarios.previewGroup', { group: getScenarioGroupName(template, url), count: previewRules.length })),
    ...previewRules.map((rule, index) => createElement('div', { class: 'scenario-preview-rule' },
      createElement('div', { class: 'row scenario-preview-rule-head' },
        createElement('span', { class: 'scenario-preview-rule-name' }, rule.name),
        ...createRuleBehaviorBadges(rule),
      ),
      createElement('div', { class: 'small' }, t(template.rules[index].previewKey)),
      createElement('div', { class: 'small muted mono scenario-preview-match' }, `${matchLabel}: ${url || '—'}`),
    )),
  );
}

/**
 * Atalho da galeria que abre a própria janela (Corrigir CORS, Bloquear rastreadores): aparece como
 * cartão depois dos cenários; escolher fecha a galeria e chama `open`.
 */
export interface ScenarioShortcut {
  id: string;
  icon: IconName;
  tone?: IconTone;
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  open: () => void;
}

const scenarioShortcuts: ScenarioShortcut[] = [];

/** Acrescenta (ou troca, pelo mesmo id) um atalho na galeria. */
export function registerScenarioShortcut(shortcut: ScenarioShortcut): void {
  const index = scenarioShortcuts.findIndex((item) => item.id === shortcut.id);
  if (index >= 0) scenarioShortcuts[index] = shortcut;
  else scenarioShortcuts.push(shortcut);
}

/** Galeria aberta ou esperando na fila das janelas (evita abrir duas). */
let isGalleryPending = false;

export function isScenarioGalleryPending(): boolean {
  return isGalleryPending;
}

/** Abre a galeria por cima do painel, na fila das janelas próprias (app-dialog). Resolve ao fechar. */
export function openScenarioGallery(options: ScenarioGalleryOptions): Promise<void> {
  if (isGalleryPending) return Promise.resolve();
  isGalleryPending = true;
  return runInDialogQueue(() => new Promise<void>((resolve) => renderScenarioGallery(options, resolve)))
    .finally(() => { isGalleryPending = false; });
}

function renderScenarioGallery(options: ScenarioGalleryOptions, onClosed: () => void): void {
  const dialog = createElement('dialog', {
    class: 'scenario-gallery-dialog', 'aria-labelledby': 'scenario-gallery-title', 'aria-describedby': 'scenario-gallery-subtitle',
  });
  const details = createElement('div', { class: 'scenario-details stack hidden' });
  // Setas ↑/↓ (e Home/End) andam pelos cartões; Enter/Espaço escolhem (são <button>).
  const grid = createElement('div', {
    class: 'scenario-grid', role: 'group', 'aria-labelledby': 'scenario-gallery-title',
    onkeydown: (e: Event) => moveFocusBetweenItems(grid, '.scenario-card', e as KeyboardEvent),
  });
  const closed = new Promise<void>((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve();
      onClosed();
    }, { once: true });
  });
  let selected: ScenarioTemplate | undefined;
  let urlValue = options.suggestedUrl;
  let listFieldValue = '';

  const getInput = (): ScenarioInput => ({ url: urlValue, ...(selected?.listFieldDefault !== undefined ? { listField: listFieldValue } : {}) });

  const previewContainer = createElement('div');
  const error = createElement('div', { class: 'small status-error', role: 'alert' });
  const redrawPreview = () => {
    if (selected) previewContainer.replaceChildren(renderScenarioPreview(selected, getInput()));
    error.textContent = '';
  };

  const createSelectedScenario = async (button: HTMLButtonElement) => {
    if (!selected) return;
    const input = getInput();
    if (!input.url.trim()) {
      error.textContent = t('scenarios.urlRequired');
      details.querySelector<HTMLInputElement>('#scenario-url')?.focus();
      return;
    }
    const errors = buildScenarioRules(selected, input).flatMap((rule) => getRuleValidationErrors(rule));
    if (errors.length > 0) {
      error.textContent = errors[0];
      return;
    }
    button.disabled = true;
    const created = await saveScenarioGroup(selected, input);
    dialog.close();
    // Depois de a galeria sair da fila: abrir a regra pode pedir confirmação (descartar a edição atual).
    void closed.then(() => options.onScenarioCreated(created[0].id));
  };

  const renderDetails = () => {
    if (!selected) return;
    const urlInput = createElement('input', {
      id: 'scenario-url', type: 'text', value: urlValue, placeholder: t('scenarios.urlPlaceholder'), spellcheck: 'false',
      oninput: (e: Event) => { urlValue = (e.target as HTMLInputElement).value; redrawPreview(); },
      onkeydown: (e: Event) => { if ((e as KeyboardEvent).key === 'Enter') createButton.click(); },
    });
    const createButton = createElement('button', { class: 'btn btn-primary', type: 'button', id: 'scenario-create' }, t('scenarios.create'));
    createButton.addEventListener('click', () => void createSelectedScenario(createButton));
    details.replaceChildren(
      createElement('label', { class: 'field' },
        createElement('span', {}, t('scenarios.urlLabel')),
        urlInput,
        createElement('span', { class: 'help' }, t(options.suggestedUrl ? 'scenarios.urlHelpSuggested' : 'scenarios.urlHelp')),
      ),
      ...(selected.listFieldDefault === undefined ? [] : [createElement('label', { class: 'field' },
        createElement('span', {}, t('scenarios.listFieldLabel')),
        createElement('input', {
          id: 'scenario-list-field', type: 'text', value: listFieldValue, placeholder: 'items', spellcheck: 'false',
          oninput: (e: Event) => { listFieldValue = (e.target as HTMLInputElement).value; redrawPreview(); },
        }),
        createElement('span', { class: 'help' }, t('scenarios.listFieldHelp')),
      )]),
      previewContainer,
      error,
      createElement('div', { class: 'row' },
        createButton,
        createElement('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, t('common.cancel')),
      ),
    );
    redrawPreview();
    details.classList.remove('hidden');
    urlInput.focus();
  };

  const selectTemplate = (template: ScenarioTemplate) => {
    selected = template;
    listFieldValue = template.listFieldDefault ?? '';
    grid.querySelectorAll<HTMLElement>('.scenario-card').forEach((card) => {
      const isSelected = card.dataset.scenario === template.id;
      card.classList.toggle('selected', isSelected);
      card.setAttribute('aria-pressed', String(isSelected));
    });
    renderDetails();
  };

  grid.append(...SCENARIO_TEMPLATES.map((template, index) => {
    // O foco abre no 1º cartão (não no X): quem usa teclado já começa escolhendo.
    const card = createElement('button', {
      class: 'scenario-card', type: 'button', 'data-scenario': template.id, 'aria-pressed': 'false', autofocus: index === 0,
    },
      createElement('span', { class: 'scenario-card-icon' }, createIcon(template.icon, { size: 16, tone: template.tone })),
      createElement('span', { class: 'scenario-card-text' },
        createElement('span', { class: 'scenario-card-title' }, t(template.titleKey)),
        createElement('span', { class: 'scenario-card-description' }, t(template.descriptionKey)),
      ),
    );
    card.addEventListener('click', () => selectTemplate(template));
    return card;
  }));

  grid.append(...scenarioShortcuts.map((shortcut) => {
    const card = createElement('button', {
      class: 'scenario-card scenario-shortcut-card', type: 'button', 'data-scenario-shortcut': shortcut.id,
    },
      createElement('span', { class: 'scenario-card-icon' }, createIcon(shortcut.icon, { size: 16, tone: shortcut.tone })),
      createElement('span', { class: 'scenario-card-text' },
        createElement('span', { class: 'scenario-card-title' }, t(shortcut.titleKey)),
        createElement('span', { class: 'scenario-card-description' }, t(shortcut.descriptionKey)),
      ),
    );
    // A janela do atalho entra na fila depois que a galeria sair dela.
    card.addEventListener('click', () => {
      dialog.close();
      void closed.then(() => shortcut.open());
    });
    return card;
  }));

  dialog.append(
    createElement('div', { class: 'stack' },
      createElement('div', { class: 'row scenario-gallery-head' },
        createElement('h3', { class: 'grow', id: 'scenario-gallery-title' }, t('scenarios.title')),
        createElement('button', { class: 'icon-button', type: 'button', title: t('scenarios.close'), 'aria-label': t('scenarios.close'), onclick: () => dialog.close() },
          createIcon('x', { size: 16 })),
      ),
      createElement('div', { class: 'help', id: 'scenario-gallery-subtitle' }, t('scenarios.subtitle')),
      grid,
      details,
    ),
  );
  document.body.append(dialog);
  dialog.showModal();
}
