/**
 * Editor da ação de body "Mock GraphQL": escolher/cadastrar o schema (SDL ou JSON de introspecção,
 * colado ou de arquivo), testar uma query ali mesmo e definir valores fixos por caminho.
 * Os schemas ficam em `STORAGE_KEYS.graphqlSchemas`; este módulo guarda uma cópia em memória para o
 * editor desenhar sem esperar o storage.
 */
import { showConfirmDialog } from '../shared/app-dialog';
import { createElement } from '../shared/dom';
import { GRAPHQL_SCHEMA_MAX_CHARS, type GraphqlSchemaBodyAction, buildGraphqlSchemaMockBody } from '../shared/graphql-mock';
import { type ParsedGraphqlSchema, convertTextToGraphqlSdl, parseGraphqlSdl } from '../shared/graphql-schema';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS, getGraphqlSchemas, removeGraphqlSchema, saveGraphqlSchema } from '../shared/storage';
import type { GraphqlSchema } from '../shared/types';
import { createKvScrollArea, getKvRowAttributes, scrollKvAreaToEndOnNextRender } from './kv-scroll';
import type { ListEditorCallbacks } from './list-editors';

let cachedGraphqlSchemas: GraphqlSchema[] = [];

/** Schemas cadastrados (cópia em memória, atualizada pelo startGraphqlSchemasSync). */
export function getCachedGraphqlSchemas(): GraphqlSchema[] {
  return cachedGraphqlSchemas;
}

/** Carrega os schemas e acompanha as mudanças no storage; `onSchemasChanged` redesenha o editor. */
export async function startGraphqlSchemasSync(onSchemasChanged: () => void): Promise<void> {
  cachedGraphqlSchemas = await getGraphqlSchemas();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.graphqlSchemas in changes)) return;
    cachedGraphqlSchemas = (changes[STORAGE_KEYS.graphqlSchemas].newValue as GraphqlSchema[] | undefined) ?? [];
    onSchemasChanged();
  });
}

/** Formulário de cadastro/edição aberto, por editor (chave de rolagem), preservado entre redesenhos. */
interface SchemaFormState {
  schemaId?: string;
  name: string;
  text: string;
  error?: string;
}
const schemaFormByKey = new Map<string, SchemaFormState>();
/** Query e variáveis do "Testar", por editor. */
const testInputByKey = new Map<string, { query: string; variables: string; output?: string }>();

/** Lê o schema sem lançar (o editor mostra o erro em vez de quebrar). */
function getParsedSchemaSafely(schema: GraphqlSchema): ParsedGraphqlSchema | undefined {
  try {
    return parseGraphqlSdl(schema.sdl);
  } catch {
    return undefined;
  }
}

/** "Query: user, users · Mutation: createUser" e o total de tipos. */
function describeSchema(schema: GraphqlSchema): HTMLElement {
  const parsed = getParsedSchemaSafely(schema);
  if (!parsed) return createElement('div', { class: 'small status-error' }, t('graphql.schemaUnreadable'));
  const roots = [parsed.queryType, parsed.mutationType, parsed.subscriptionType].filter((name): name is string => !!name);
  const customTypeCount = [...parsed.types.values()].filter((type) => !roots.includes(type.name)).length - 5;
  return createElement('div', { class: 'stack graphql-schema-summary' },
    createElement('span', { class: 'muted small' }, t('graphql.schemaTypesCount', { count: Math.max(customTypeCount, 0) })),
    ...roots.map((rootName) => {
      const root = parsed.types.get(rootName);
      const fields = root && (root.kind === 'object' || root.kind === 'interface') ? [...root.fields.keys()] : [];
      return createElement('div', { class: 'row wrap graphql-root-fields' },
        createElement('span', { class: 'badge' }, rootName),
        ...fields.slice(0, 12).map((field) => createElement('span', { class: 'mono small graphql-root-field' }, field)),
        fields.length > 12 ? createElement('span', { class: 'muted small' }, `+${fields.length - 12}`) : null,
      );
    }),
  );
}

/** Valida, converte (introspecção → SDL) e grava o schema do formulário. Problema vai em `form.error`. */
async function saveSchemaFromForm(form: SchemaFormState, action: GraphqlSchemaBodyAction): Promise<void> {
  if (form.text.length > GRAPHQL_SCHEMA_MAX_CHARS) {
    form.error = t('graphql.schemaTooLarge', { max: Math.round(GRAPHQL_SCHEMA_MAX_CHARS / 1_000_000) });
    return;
  }
  const converted = convertTextToGraphqlSdl(form.text);
  if ('error' in converted) {
    form.error = t('graphql.schemaInvalid', { error: converted.error });
    return;
  }
  const schema: GraphqlSchema = {
    id: form.schemaId ?? crypto.randomUUID(),
    name: form.name.trim() || t('graphql.schemaDefaultName'),
    sdl: converted.sdl,
  };
  await saveGraphqlSchema(schema);
  // O cache é atualizado pelo storage.onChanged; já deixa a escolha pronta para o redesenho.
  cachedGraphqlSchemas = [...cachedGraphqlSchemas.filter((s) => s.id !== schema.id), schema];
  action.schemaId = schema.id;
}

function renderSchemaForm(key: string, form: SchemaFormState, action: GraphqlSchemaBodyAction, callbacks: ListEditorCallbacks): HTMLElement {
  const textarea = createElement('textarea', {
    class: 'mono graphql-schema-text', rows: 10, spellcheck: 'false', placeholder: 'type Query {\n  user(id: ID!): User\n}\n\ntype User {\n  id: ID!\n  name: String\n  email: String\n}',
    oninput: (e: Event) => { form.text = (e.target as HTMLTextAreaElement).value; },
  });
  textarea.value = form.text;
  const fileInput = createElement('input', {
    type: 'file', class: 'graphql-schema-file', accept: '.graphql,.gql,.graphqls,.sdl,.json,application/json',
    onchange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      form.text = await file.text();
      if (!form.name.trim()) form.name = file.name.replace(/\.[^.]+$/, '');
      form.error = undefined;
      callbacks.onStructureChanged();
    },
  });
  fileInput.hidden = true;
  return createElement('div', { class: 'stack graphql-schema-form' },
    createElement('label', { class: 'field' },
      createElement('span', {}, t('graphql.schemaName')),
      createElement('input', {
        type: 'text', class: 'graphql-schema-name', value: form.name, placeholder: t('graphql.schemaNamePlaceholder'),
        oninput: (e: Event) => { form.name = (e.target as HTMLInputElement).value; },
      }),
    ),
    createElement('div', { class: 'help' }, t('graphql.schemaTextHelp')),
    textarea,
    form.error ? createElement('div', { class: 'small status-error graphql-schema-error', role: 'alert' }, form.error) : null,
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn btn-primary graphql-schema-save',
        onclick: async () => {
          form.error = undefined;
          await saveSchemaFromForm(form, action);
          if (!form.error) schemaFormByKey.delete(key);
          callbacks.onStructureChanged();
        },
      }, createIcon('check'), ` ${t('graphql.schemaSave')}`),
      createElement('button', { type: 'button', class: 'btn', onclick: () => fileInput.click() },
        createIcon('upload'), ` ${t('graphql.schemaLoadFile')}`),
      createElement('button', {
        type: 'button', class: 'btn',
        onclick: () => { schemaFormByKey.delete(key); callbacks.onStructureChanged(); },
      }, t('graphql.schemaCancel')),
      fileInput,
    ),
  );
}

function renderSchemaPicker(key: string, action: GraphqlSchemaBodyAction, callbacks: ListEditorCallbacks): HTMLElement {
  const schemas = getCachedGraphqlSchemas();
  const selected = schemas.find((s) => s.id === action.schemaId);
  const select = createElement('select', {
    class: 'graphql-schema-select',
    onchange: (e: Event) => {
      action.schemaId = (e.target as HTMLSelectElement).value;
      callbacks.onStructureChanged();
    },
  },
  createElement('option', { value: '' }, t('graphql.schemaChoose')),
  ...schemas.map((schema) => createElement('option', { value: schema.id }, schema.name)),
  // Schema apagado (ou de outra máquina): o id continua na regra e aparece como ausente.
  action.schemaId && !selected ? createElement('option', { value: action.schemaId }, t('graphql.schemaMissing')) : null);
  select.value = action.schemaId;
  return createElement('div', { class: 'row wrap graphql-schema-picker' },
    select,
    createElement('button', {
      type: 'button', class: 'btn graphql-schema-new',
      onclick: () => { schemaFormByKey.set(key, { name: '', text: '' }); callbacks.onStructureChanged(); },
    }, createIcon('plus'), ` ${t('graphql.schemaNew')}`),
    selected
      ? createElement('button', {
          type: 'button', class: 'btn graphql-schema-edit',
          onclick: () => {
            schemaFormByKey.set(key, { schemaId: selected.id, name: selected.name, text: selected.sdl });
            callbacks.onStructureChanged();
          },
        }, createIcon('pencil'), ` ${t('graphql.schemaEdit')}`)
      : null,
    selected
      ? createElement('button', {
          type: 'button', class: 'btn btn-icon btn-danger', title: t('graphql.schemaDelete'),
          onclick: async () => {
            const isConfirmed = await showConfirmDialog({
              title: t('graphql.schemaDelete'), message: t('graphql.schemaDeleteConfirm', { name: selected.name }),
              confirmLabel: t('dialog.delete'), tone: 'danger',
            });
            if (!isConfirmed) return;
            await removeGraphqlSchema(selected.id);
            cachedGraphqlSchemas = cachedGraphqlSchemas.filter((s) => s.id !== selected.id);
            action.schemaId = '';
            callbacks.onStructureChanged();
          },
        }, createIcon('trash'))
      : null,
  );
}

/** Valores fixos: `Query.user.name` = `"Ana"`. */
function renderOverridesEditor(key: string, action: GraphqlSchemaBodyAction, { onStructureChanged, onValueChanged }: ListEditorCallbacks): HTMLElement {
  const overrides = action.overrides ?? [];
  const scrollKey = `${key}-graphql-overrides`;
  const rows = overrides.map((override, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 1.3fr 1fr auto', ...getKvRowAttributes() },
      createElement('input', {
        type: 'text', class: 'mono graphql-override-path', value: override.path, placeholder: 'Query.user.name', spellcheck: 'false',
        oninput: (e: Event) => { override.path = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      createElement('input', {
        type: 'text', class: 'mono graphql-override-value', value: override.value, placeholder: '"Ana"', spellcheck: 'false',
        oninput: (e: Event) => { override.value = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      createElement('button', {
        type: 'button', class: 'btn btn-icon btn-danger kv-remove-button', title: t('graphql.overrideRemove'),
        onclick: () => {
          overrides.splice(index, 1);
          if (!overrides.length) delete action.overrides;
          onStructureChanged();
        },
      }, createIcon('x')),
    ));
  return createElement('div', { class: 'stack editor-subsection' },
    createElement('span', { class: 'editor-label' }, t('graphql.overridesTitle')),
    createElement('div', { class: 'help' }, t('graphql.overridesHelp')),
    rows.length ? createKvScrollArea(scrollKey, ...rows) : null,
    createElement('div', {},
      createElement('button', {
        type: 'button', class: 'btn kv-add-button graphql-override-add',
        onclick: () => {
          action.overrides = [...overrides, { path: '', value: '' }];
          scrollKvAreaToEndOnNextRender(scrollKey);
          onStructureChanged();
        },
      }, createIcon('plus'), ` ${t('graphql.overrideAdd')}`),
    ),
  );
}

/** "Testar": roda a query digitada contra o schema escolhido, com os valores fixos, sem sair do editor. */
function renderQueryTester(key: string, action: GraphqlSchemaBodyAction): HTMLElement {
  const state = testInputByKey.get(key) ?? { query: '', variables: '' };
  testInputByKey.set(key, state);
  const output = createElement('pre', { class: 'code graphql-test-output', style: 'max-height: 320px' }, state.output ?? '');
  output.hidden = state.output === undefined;
  const status = createElement('span', { class: 'small graphql-test-status' });
  const queryInput = createElement('textarea', {
    class: 'mono graphql-test-query', rows: 5, spellcheck: 'false', placeholder: 'query {\n  user(id: "1") { id name email }\n}',
    oninput: (e: Event) => { state.query = (e.target as HTMLTextAreaElement).value; },
  });
  queryInput.value = state.query;
  const variablesInput = createElement('input', {
    type: 'text', class: 'mono graphql-test-variables', value: state.variables, placeholder: t('graphql.testVariablesPlaceholder'), spellcheck: 'false',
    oninput: (e: Event) => { state.variables = (e.target as HTMLInputElement).value; },
  });
  const runButton = createElement('button', {
    type: 'button', class: 'btn btn-primary graphql-test-run', disabled: !action.schemaId,
    title: action.schemaId ? '' : t('graphql.testNeedsSchema'),
    onclick: () => {
      let variables: unknown;
      try {
        variables = state.variables.trim() ? JSON.parse(state.variables) : undefined;
      } catch (error) {
        status.textContent = t('graphql.testVariablesInvalid', { error: (error as Error).message });
        status.className = 'small graphql-test-status status-error';
        return;
      }
      const bodyText = JSON.stringify({ query: state.query, ...(variables !== undefined ? { variables } : {}) });
      const text = buildGraphqlSchemaMockBody(action, getCachedGraphqlSchemas(), { url: 'https://localhost/graphql', method: 'POST', bodyText });
      try {
        state.output = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        state.output = text;
      }
      output.textContent = state.output;
      output.hidden = false;
      const hasErrors = /"errors"\s*:/.test(text);
      status.textContent = hasErrors ? t('graphql.testHasErrors') : t('graphql.testOk');
      status.className = `small graphql-test-status ${hasErrors ? 'status-warn' : 'status-ok'}`;
    },
  }, createIcon('send'), ` ${t('graphql.testRun')}`);
  return createElement('div', { class: 'stack editor-subsection graphql-tester' },
    createElement('span', { class: 'editor-label' }, t('graphql.testTitle')),
    queryInput,
    variablesInput,
    createElement('div', { class: 'row wrap' }, runButton, status),
    output,
  );
}

export function renderGraphqlSchemaEditor(action: GraphqlSchemaBodyAction, key: string, callbacks: ListEditorCallbacks): HTMLElement {
  const form = schemaFormByKey.get(key);
  const selected = getCachedGraphqlSchemas().find((s) => s.id === action.schemaId);
  return createElement('div', { class: 'stack graphql-schema-editor' },
    createElement('div', { class: 'help' }, t('graphql.intro')),
    renderSchemaPicker(key, action, callbacks),
    !getCachedGraphqlSchemas().length && !form ? createElement('div', { class: 'muted small' }, t('graphql.schemaEmpty')) : null,
    form ? renderSchemaForm(key, form, action, callbacks) : null,
    selected && !form ? describeSchema(selected) : null,
    renderQueryTester(key, action),
    renderOverridesEditor(key, action, callbacks),
  );
}
