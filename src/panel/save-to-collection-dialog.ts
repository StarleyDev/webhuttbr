/**
 * Janela "Salvar na coleção…": guarda uma requisição (do card da regra ou da Escuta) numa coleção
 * de API existente ou numa nova. A requisição é copiada: editar a coleção não muda a regra.
 */
import { createSavedRequest, getDefaultSavedRequestName } from '../shared/api-collections';
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createApiCollection, getApiCollections, updateApiCollections } from '../shared/storage';
import type { CurlRequest } from '../shared/types';

const NEW_COLLECTION_VALUE = '__new__';

/** Abre a janela; a requisição é copiada no momento de salvar. */
export async function openSaveToCollectionDialog(request: CurlRequest, suggestedName?: string): Promise<void> {
  const collections = await getApiCollections();
  const dialog = createElement('dialog', { class: 'save-to-collection-dialog' });
  const nameInput = createElement('input', { type: 'text', value: suggestedName || getDefaultSavedRequestName(request), 'data-field': 'request-name' });
  const collectionSelect = createElement('select', { 'data-field': 'collection' },
    ...collections.map((collection, index) => createElement('option', { value: collection.id, selected: index === 0 }, collection.name)),
    createElement('option', { value: NEW_COLLECTION_VALUE, selected: collections.length === 0 }, t('collections.newCollectionOption')),
  );
  const newNameInput = createElement('input', { type: 'text', placeholder: t('collections.newCollectionPlaceholder'), 'data-field': 'new-collection-name' });
  const newNameField = createElement('label', { class: 'field' }, t('collections.newCollectionName'), newNameInput);
  const error = createElement('div', { class: 'small status-error' });
  const updateNewNameVisibility = () => newNameField.classList.toggle('hidden', collectionSelect.value !== NEW_COLLECTION_VALUE);
  collectionSelect.addEventListener('change', updateNewNameVisibility);
  updateNewNameVisibility();

  const save = async () => {
    const name = nameInput.value.trim();
    const isNew = collectionSelect.value === NEW_COLLECTION_VALUE;
    const newName = newNameInput.value.trim() || t('collections.defaultName');
    if (!name) {
      error.textContent = t('collections.requestNameRequired');
      return;
    }
    const saved = createSavedRequest(name, request);
    let collectionName = newName;
    await updateApiCollections((current) => {
      if (isNew) return [...current, { ...createApiCollection(newName), requests: [saved] }];
      return current.map((collection) => {
        if (collection.id !== collectionSelect.value) return collection;
        collectionName = collection.name;
        return { ...collection, requests: [...collection.requests, saved] };
      });
    });
    dialog.close();
    showToast(t('collections.savedToCollection', { collection: collectionName }));
  };

  dialog.append(
    createElement('form', { class: 'stack', method: 'dialog', onsubmit: (e: Event) => { e.preventDefault(); void save(); } },
      createElement('h3', {}, t('collections.saveDialogTitle')),
      createElement('div', { class: 'help mono save-to-collection-url' }, `${request.method} ${request.url}`),
      createElement('label', { class: 'field' }, t('collections.requestName'), nameInput),
      createElement('label', { class: 'field' }, t('collections.collection'), collectionSelect),
      newNameField,
      error,
      createElement('div', { class: 'row' },
        createElement('button', { class: 'btn btn-primary', type: 'submit', 'data-action': 'confirm-save-to-collection' }, t('editor.save')),
        createElement('button', { class: 'btn', type: 'button', onclick: () => dialog.close() }, t('common.cancel')),
      ),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  nameInput.select();
}
