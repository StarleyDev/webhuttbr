/**
 * Editores de lista do editor de regras (headers, operações JSON, set/remove de headers e query).
 * Todos mostram até 6 linhas e rolam o resto (kv-scroll), com o botão de adicionar fora da rolagem.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { HeaderEntry, JsonPatchOperation, NameValueOperation } from '../shared/types';
import { createKvScrollArea, getKvRowAttributes, scrollKvAreaToEndOnNextRender } from './kv-scroll';

export interface ListEditorCallbacks {
  /** Linha adicionada/removida ou tipo trocado: redesenha o editor. */
  onStructureChanged: () => void;
  /** Texto digitado: não redesenha (mantém o foco). */
  onValueChanged: () => void;
}

function renderAddButton(label: string, scrollKey: string, addRow: () => void, onStructureChanged: () => void): HTMLElement {
  return createElement('button', {
    class: 'btn kv-add-button',
    onclick: () => {
      addRow();
      scrollKvAreaToEndOnNextRender(scrollKey);
      onStructureChanged();
    },
  }, createIcon('plus'), ` ${label}`);
}

function renderRemoveButton(title: string, removeRow: () => void, onStructureChanged: () => void): HTMLElement {
  return createElement('button', {
    class: 'btn btn-icon btn-danger kv-remove-button', title,
    onclick: () => { removeRow(); onStructureChanged(); },
  }, createIcon('x'));
}

/** Lista nome/valor genérica (headers da resposta, condições de header e query). Muda a lista no lugar. */
export function renderNameValueListEditor(
  entries: HeaderEntry[],
  scrollKey: string,
  labels: { add: string; namePlaceholder: string; valuePlaceholder: string; remove: string },
  { onStructureChanged, onValueChanged }: ListEditorCallbacks,
): HTMLElement {
  const rows = entries.map((entry, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 1fr 2fr auto', ...getKvRowAttributes() },
      createElement('input', {
        type: 'text', value: entry.name, placeholder: labels.namePlaceholder,
        oninput: (e: Event) => { entry.name = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      createElement('input', {
        type: 'text', value: entry.value, placeholder: labels.valuePlaceholder,
        oninput: (e: Event) => { entry.value = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      renderRemoveButton(labels.remove, () => entries.splice(index, 1), onStructureChanged),
    ),
  );
  return createElement('div', {},
    rows.length ? createKvScrollArea(scrollKey, ...rows) : null,
    renderAddButton(labels.add, scrollKey, () => entries.push({ name: '', value: '' }), onStructureChanged),
  );
}

/** Headers da resposta (nome/valor). Muda a lista no lugar. */
export function renderHeadersEditor(headers: HeaderEntry[], scrollKey: string, callbacks: ListEditorCallbacks): HTMLElement {
  return renderNameValueListEditor(headers, scrollKey, {
    add: t('editor.addHeader'),
    namePlaceholder: t('editor.headerNamePlaceholder'),
    valuePlaceholder: t('editor.headerValuePlaceholder'),
    remove: t('editor.removeHeader'),
  }, callbacks);
}

/** Operações "Definir/Remover" de campos JSON. */
export function renderJsonPatchEditor(operations: JsonPatchOperation[], scrollKey: string, { onStructureChanged, onValueChanged }: ListEditorCallbacks): HTMLElement {
  const rows = operations.map((operation, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 120px 1fr 1.4fr auto', ...getKvRowAttributes() },
      createElement('select', {
        onchange: (e: Event) => {
          operation.op = (e.target as HTMLSelectElement).value as JsonPatchOperation['op'];
          onStructureChanged();
        },
      },
        createElement('option', { value: 'set', selected: operation.op === 'set' }, t('editor.opSet')),
        createElement('option', { value: 'remove', selected: operation.op === 'remove' }, t('editor.opRemove')),
      ),
      createElement('input', {
        type: 'text', class: 'mono', value: operation.path, placeholder: t('editor.jsonPathPlaceholder'),
        oninput: (e: Event) => { operation.path = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      operation.op === 'set'
        ? createElement('input', {
            type: 'text', class: 'mono', value: operation.value ?? '', placeholder: t('editor.jsonValuePlaceholder'),
            oninput: (e: Event) => { operation.value = (e.target as HTMLInputElement).value; onValueChanged(); },
          })
        : createElement('span'),
      renderRemoveButton(t('editor.removeOperation'), () => operations.splice(index, 1), onStructureChanged),
    ),
  );
  return createElement('div', {},
    rows.length ? createKvScrollArea(scrollKey, ...rows) : null,
    renderAddButton(t('editor.addOperation'), scrollKey, () => operations.push({ op: 'set', path: '', value: '' }), onStructureChanged),
    createElement('div', { class: 'help', style: 'margin-top: 6px' }, t('editor.jsonPatchHelp')),
  );
}

/** Operações "Definir/Remover" por nome (headers e query da requisição). */
export function renderNameValueOperationsEditor(
  operations: NameValueOperation[],
  scrollKey: string,
  labels: { add: string; namePlaceholder: string; valuePlaceholder: string },
  { onStructureChanged, onValueChanged }: ListEditorCallbacks,
): HTMLElement {
  const rows = operations.map((operation, index) =>
    createElement('div', { class: 'list-row', style: 'grid-template-columns: 110px 1fr 1.6fr auto', ...getKvRowAttributes() },
      createElement('select', {
        onchange: (e: Event) => {
          operation.op = (e.target as HTMLSelectElement).value as NameValueOperation['op'];
          onStructureChanged();
        },
      },
        createElement('option', { value: 'set', selected: operation.op === 'set' }, t('editor.opSet')),
        createElement('option', { value: 'remove', selected: operation.op === 'remove' }, t('editor.opRemove')),
      ),
      createElement('input', {
        type: 'text', class: 'mono', value: operation.name, placeholder: labels.namePlaceholder,
        oninput: (e: Event) => { operation.name = (e.target as HTMLInputElement).value; onValueChanged(); },
      }),
      operation.op === 'set'
        ? createElement('input', {
            type: 'text', class: 'mono', value: operation.value, placeholder: labels.valuePlaceholder,
            oninput: (e: Event) => { operation.value = (e.target as HTMLInputElement).value; onValueChanged(); },
          })
        : createElement('span'),
      renderRemoveButton(t('editor.removeOperation'), () => operations.splice(index, 1), onStructureChanged),
    ),
  );
  return createElement('div', {},
    rows.length ? createKvScrollArea(scrollKey, ...rows) : null,
    renderAddButton(labels.add, scrollKey, () => operations.push({ op: 'set', name: '', value: '' }), onStructureChanged),
  );
}
