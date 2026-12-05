/**
 * Editor da regra: card "Mock com memória (CRUD)" (só no modo mock). Liga o recurso REST, configura o
 * caminho base, o campo e o tipo do id e o seed, e mostra/edita os dados atuais guardados no service
 * worker, com "Resetar para o seed".
 */
import { showConfirmDialog } from '../shared/app-dialog';
import { CRUD_DEFAULT_ID_FIELD, normalizeCrudBasePath, parseCrudSeed } from '../shared/crud-mock';
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { CrudItemsResult, CrudResource, Rule, RuntimeMessage } from '../shared/types';
import type { DraftEditCallbacks } from './breakpoint-editor';

const DEFAULT_CRUD_SEED = '[\n  { "id": 1, "name": "Ana", "status": "ativo" },\n  { "id": 2, "name": "Bia", "status": "inativo" }\n]';

/**
 * Texto dos dados atuais aberto no card, por regra: o editor redesenha a cada mudança e o texto
 * (carregado ou em edição) não pode sumir.
 */
const dataTextByRuleId = new Map<string, string>();

/** Caminho base sugerido a partir da URL da regra (sem curingas, query nem o id no fim). */
export function getSuggestedCrudBasePath(matchUrl: string): string {
  const withoutWildcards = matchUrl.split('*')[0].split(/[?#]/)[0].trim();
  const path = normalizeCrudBasePath(withoutWildcards);
  return path || '/api/items';
}

function createDefaultCrudResource(draft: Rule): CrudResource {
  return { basePath: getSuggestedCrudBasePath(draft.match.url), seed: DEFAULT_CRUD_SEED };
}

async function sendCrudMessage(message: RuntimeMessage): Promise<CrudItemsResult> {
  try {
    const response = (await chrome.runtime.sendMessage(message)) as CrudItemsResult | { error: string } | undefined;
    if (!response) return { ok: false, error: t('crud.dataUnavailable') };
    if ('error' in response && !('ok' in response)) return { ok: false, error: response.error };
    return response as CrudItemsResult;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function formatItems(items: unknown[]): string {
  return JSON.stringify(items, null, 2);
}

function renderTextField(label: string, input: HTMLElement, help?: string): HTMLElement {
  return createElement('label', { class: 'field' }, label, input, help ? createElement('span', { class: 'help' }, help) : null);
}

/** Área "Dados atuais": carregar, editar, salvar e resetar para o seed. */
function renderCrudDataSection(draft: Rule, crud: CrudResource): HTMLElement {
  const ruleId = draft.id;
  const status = createElement('span', { class: 'help crud-data-status', role: 'status', 'aria-live': 'polite' });
  const textarea = createElement('textarea', {
    class: 'mono crud-data-input', rows: 8, spellcheck: 'false', 'data-field': 'crud-data',
    'aria-label': t('crud.dataLabel'),
    placeholder: t('crud.dataPlaceholder'),
    oninput: (e: Event) => { dataTextByRuleId.set(ruleId, (e.target as HTMLTextAreaElement).value); },
  }) as HTMLTextAreaElement;
  textarea.value = dataTextByRuleId.get(ruleId) ?? '';

  const setStatus = (text: string, isError = false) => {
    status.textContent = text;
    status.classList.toggle('status-warn', isError);
  };
  const showResult = (result: CrudItemsResult, okText: string) => {
    if (!result.ok) {
      setStatus(t('crud.dataError', { error: result.error }), true);
      return;
    }
    const text = formatItems(result.items);
    dataTextByRuleId.set(ruleId, text);
    textarea.value = text;
    setStatus(okText);
  };

  const loadItems = async () => {
    showResult(await sendCrudMessage({ type: 'getCrudResourceItems', ruleId, crud }), t('crud.dataLoaded'));
  };
  const saveItems = async () => {
    const items = parseCrudSeed(textarea.value);
    if (!items || !textarea.value.trim()) {
      setStatus(t('crud.dataInvalid'), true);
      textarea.focus();
      return;
    }
    showResult(await sendCrudMessage({ type: 'saveCrudResourceItems', ruleId, crud, items }), t('crud.dataSaved'));
  };
  const resetItems = async (button: HTMLElement) => {
    const isConfirmed = await showConfirmDialog({
      title: t('crud.resetTitle'), message: t('crud.resetMessage'), confirmLabel: t('crud.reset'), tone: 'danger',
    });
    button.focus();
    if (!isConfirmed) return;
    showResult(await sendCrudMessage({ type: 'resetCrudResource', ruleId, crud }), t('crud.dataReset'));
  };

  return createElement('div', { class: 'stack editor-subsection crud-data' },
    createElement('span', { class: 'editor-label' }, t('crud.dataTitle')),
    createElement('div', { class: 'row crud-data-actions' },
      createElement('button', { type: 'button', class: 'btn', 'data-action': 'crud-load', onclick: () => void loadItems() },
        createIcon('reload'), ` ${t('crud.load')}`),
      createElement('button', { type: 'button', class: 'btn', 'data-action': 'crud-save', onclick: () => void saveItems() },
        createIcon('check'), ` ${t('crud.saveData')}`),
      createElement('button', {
        type: 'button', class: 'btn btn-danger', 'data-action': 'crud-reset',
        onclick: (e: Event) => void resetItems(e.currentTarget as HTMLElement),
      }, createIcon('undo'), ` ${t('crud.reset')}`),
    ),
    textarea,
    status,
  );
}

/** Card "Mock com memória (CRUD)". Só no modo mock (o editor não o mostra nos outros). */
export function renderCrudCard(draft: Rule, { commitDraftChange, onValueChanged }: DraftEditCallbacks): HTMLElement {
  const crud = draft.crud;
  const toggle = createElement('label', { class: 'check' },
    createElement('input', {
      type: 'checkbox', checked: !!crud, 'data-field': 'crud-enabled',
      onchange: (e: Event) => {
        if ((e.target as HTMLInputElement).checked) draft.crud = createDefaultCrudResource(draft);
        else delete draft.crud;
        commitDraftChange();
      },
    }),
    createElement('span', {}, t('crud.enable')),
  );

  const head = createElement('div', { class: 'editor-card-head' },
    createElement('h3', {}, createIcon('file-json', { size: 12 }), ` ${t('crud.title')}`),
  );
  if (!crud) {
    return createElement('div', { class: 'card stack crud-card' }, head, toggle, createElement('span', { class: 'help' }, t('crud.offHelp')));
  }

  const seedItems = parseCrudSeed(crud.seed);
  const seedError = createElement('span', { class: 'help status-warn crud-seed-error', role: 'alert' }, seedItems ? '' : t('validation.crudSeedInvalid'));
  const base = normalizeCrudBasePath(crud.basePath) || '/api/items';
  const idType = crud.idType ?? 'number';

  return createElement('div', { class: 'card stack crud-card' },
    head,
    toggle,
    createElement('div', { class: 'grid-3 editor-field-grid crud-fields' },
      renderTextField(t('crud.basePath'), createElement('input', {
        type: 'text', class: 'mono', value: crud.basePath, placeholder: '/api/users', 'data-field': 'crud-base-path', spellcheck: 'false',
        oninput: (e: Event) => { crud.basePath = (e.target as HTMLInputElement).value; onValueChanged(); },
        onchange: () => commitDraftChange(),
      })),
      renderTextField(t('crud.idField'), createElement('input', {
        type: 'text', class: 'mono', value: crud.idField ?? '', placeholder: CRUD_DEFAULT_ID_FIELD, 'data-field': 'crud-id-field', spellcheck: 'false',
        oninput: (e: Event) => {
          const value = (e.target as HTMLInputElement).value;
          if (value.trim()) crud.idField = value;
          else delete crud.idField;
          onValueChanged();
        },
      })),
      createElement('div', { class: 'field' },
        createElement('span', { id: `crud-id-type-label-${draft.id}` }, t('crud.idType')),
        createElement('div', { class: 'segmented', role: 'group', 'aria-labelledby': `crud-id-type-label-${draft.id}` },
          ...(['number', 'uuid'] as const).map((value) => createElement('button', {
            type: 'button', class: idType === value ? 'active' : '', 'aria-pressed': String(idType === value), 'data-crud-id-type': value,
            onclick: () => {
              if (value === 'uuid') crud.idType = 'uuid';
              else delete crud.idType;
              commitDraftChange();
            },
          }, t(value === 'uuid' ? 'crud.idTypeUuid' : 'crud.idTypeNumber'))),
        ),
      ),
    ),
    createElement('div', { class: 'help crud-routes' },
      t('crud.routesIntro'), ' ',
      ...[`GET ${base}`, `GET ${base}/:id`, `POST ${base}`, `PUT ${base}/:id`, `PATCH ${base}/:id`, `DELETE ${base}/:id`]
        .flatMap((route, index) => [index > 0 ? ' · ' : '', createElement('code', {}, route)]),
      '. ', t('crud.routesQuery'),
    ),
    createElement('label', { class: 'field' },
      t('crud.seed'),
      createElement('textarea', {
        class: 'mono crud-seed-input', rows: 6, spellcheck: 'false', 'data-field': 'crud-seed',
        'aria-invalid': String(!seedItems),
        oninput: (e: Event) => {
          crud.seed = (e.target as HTMLTextAreaElement).value;
          seedError.textContent = parseCrudSeed(crud.seed) ? '' : t('validation.crudSeedInvalid');
          (e.target as HTMLTextAreaElement).setAttribute('aria-invalid', String(!parseCrudSeed(crud.seed)));
          onValueChanged();
        },
      }, crud.seed),
      createElement('span', { class: 'help' }, t('crud.seedHelp')),
      seedError,
    ),
    createElement('span', { class: 'help' }, t('crud.responseNote')),
    draft.sequence?.steps.length ? createElement('span', { class: 'help status-warn' }, t('validation.crudWithSequence')) : null,
    renderCrudDataSection(draft, crud),
  );
}

/**
 * Nota na prévia ao vivo: com o CRUD ligado, a prévia mostra o body do card Resposta (vazio), não o
 * que o mock com memória responderia (lista, item, 201/204/404, que dependem dos dados guardados).
 */
export function renderCrudPreviewNote(draft: Rule): HTMLElement | null {
  if (draft.mode !== 'mock' || !draft.crud) return null;
  return createElement('p', { class: 'help status-warn crud-preview-note', role: 'note' }, t('crud.previewNote'));
}
