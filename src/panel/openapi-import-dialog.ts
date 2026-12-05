/**
 * Janela de escolha das operações de um contrato OpenAPI/Swagger antes de criar os mocks: lista
 * com checkbox por operação (tag, método, caminho), filtro, "selecionar todas" e a escolha do
 * host (o do contrato ou qualquer um). Um contrato grande não vira centenas de regras sem
 * confirmação: acima de OPENAPI_PRESELECT_LIMIT operações, a lista começa sem nenhuma marcada.
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement, moveFocusBetweenItems } from '../shared/dom';
import { t } from '../shared/i18n';
import type { OpenApiDocumentInfo, OpenApiHostMode } from '../shared/importers';

/** Até quantas operações a lista já começa toda marcada. */
export const OPENAPI_PRESELECT_LIMIT = 50;

export interface OpenApiImportChoice {
  operationKeys: string[];
  hostMode: OpenApiHostMode;
}

/**
 * Abre a janela (na fila das janelas próprias: nunca junto com outra); resolve com a escolha, ou
 * undefined se o usuário cancelar (botão ou Esc).
 */
export function openOpenApiImportDialog(info: OpenApiDocumentInfo): Promise<OpenApiImportChoice | undefined> {
  return runInDialogQueue(() => createOpenApiImportDialog(info));
}

function createOpenApiImportDialog(info: OpenApiDocumentInfo): Promise<OpenApiImportChoice | undefined> {
  return new Promise((resolve) => {
    const selected = new Set(info.operations.length <= OPENAPI_PRESELECT_LIMIT ? info.operations.map((op) => op.key) : []);
    let hostMode: OpenApiHostMode = info.serverUrl ? 'server' : 'any';
    let choice: OpenApiImportChoice | undefined;

    const dialog = createElement('dialog', { class: 'openapi-import-dialog', 'aria-labelledby': 'openapi-import-title' });
    const counter = createElement('div', { class: 'small muted openapi-import-counter' });
    const confirmButton = createElement('button', {
      class: 'btn btn-primary', type: 'button', 'data-action': 'confirm-openapi-import',
      onclick: () => {
        choice = { operationKeys: info.operations.map((op) => op.key).filter((key) => selected.has(key)), hostMode };
        dialog.close();
      },
    });
    const selectAll = createElement('input', { type: 'checkbox', 'data-action': 'select-all-operations' });
    const filter = createElement('input', {
      type: 'search', class: 'openapi-import-filter', placeholder: t('openapi.filterPlaceholder'), 'aria-label': t('openapi.filterPlaceholder'),
    });

    const rows = info.operations.map((operation) => {
      const checkbox = createElement('input', {
        type: 'checkbox', checked: selected.has(operation.key), 'data-operation-key': operation.key,
        'aria-label': `${operation.method} ${operation.path}`,
      });
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(operation.key);
        else selected.delete(operation.key);
        refreshCounters();
      });
      const row = createElement('label', { class: 'openapi-operation-row', 'data-operation-row': operation.key },
        checkbox,
        createElement('span', { class: `rule-method mono method-${operation.method.toLowerCase()}` }, operation.method),
        createElement('span', { class: 'mono openapi-operation-path', title: operation.path }, operation.path),
        createElement('span', { class: 'openapi-operation-name muted', title: operation.summary ?? '' }, operation.operationId ?? operation.summary ?? ''),
        ...operation.tags.slice(0, 2).map((tag) => createElement('span', { class: 'badge openapi-operation-tag' }, tag)),
        operation.deprecated ? createElement('span', { class: 'badge badge-orphan' }, t('openapi.deprecated')) : null,
      );
      const searchText = [operation.method, operation.path, operation.operationId, operation.summary, ...operation.tags].join(' ').toLowerCase();
      return { row, checkbox, key: operation.key, searchText };
    });
    const getVisibleRows = () => rows.filter((item) => !item.row.hidden);

    const refreshCounters = () => {
      const visible = getVisibleRows();
      const visibleSelected = visible.filter((item) => selected.has(item.key)).length;
      selectAll.checked = visible.length > 0 && visibleSelected === visible.length;
      selectAll.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
      counter.textContent = t('openapi.selectedCount', { selected: selected.size, total: info.operations.length });
      confirmButton.textContent = t('openapi.confirm', { count: selected.size });
      confirmButton.disabled = selected.size === 0;
    };

    selectAll.addEventListener('change', () => {
      for (const item of getVisibleRows()) {
        item.checkbox.checked = selectAll.checked;
        if (selectAll.checked) selected.add(item.key);
        else selected.delete(item.key);
      }
      refreshCounters();
    });
    filter.addEventListener('input', () => {
      const words = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      for (const item of rows) item.row.hidden = !words.every((word) => item.searchText.includes(word));
      refreshCounters();
    });

    const hostButtons = (['server', 'any'] as const).map((mode) => createElement('button', {
      type: 'button',
      class: mode === hostMode ? 'active' : '',
      'aria-pressed': String(mode === hostMode),
      'data-host-mode': mode,
      disabled: mode === 'server' && !info.serverUrl,
      title: mode === 'server' ? (info.serverUrl ?? t('openapi.hostServerMissing')) : t('openapi.hostAnyHelp'),
      onclick: () => {
        hostMode = mode;
        hostButtons.forEach((button) => {
          button.classList.toggle('active', button.dataset.hostMode === mode);
          button.setAttribute('aria-pressed', String(button.dataset.hostMode === mode));
        });
      },
    }, mode === 'server' ? t('openapi.hostServer') : t('openapi.hostAny')));

    dialog.append(
      createElement('div', { class: 'stack' },
        createElement('h3', { id: 'openapi-import-title' }, t('openapi.dialogTitle')),
        createElement('div', { class: 'openapi-import-api' },
          createElement('strong', {}, info.title || 'OpenAPI'),
          info.version ? createElement('span', { class: 'badge' }, info.version) : null,
          createElement('span', { class: 'muted small' }, info.specVersion),
        ),
        createElement('div', { class: 'help' }, t('openapi.dialogHelp', { count: info.operations.length })),
        createElement('div', { class: 'field openapi-import-host' },
          createElement('span', { class: 'small' }, t('openapi.hostLabel')),
          createElement('div', { class: 'segmented', role: 'group', 'aria-label': t('openapi.hostLabel') }, ...hostButtons),
          createElement('div', { class: 'help mono openapi-import-server' }, info.serverUrl ?? t('openapi.hostServerMissing')),
        ),
        createElement('div', { class: 'row openapi-import-toolbar' },
          createElement('label', { class: 'openapi-select-all' }, selectAll, t('openapi.selectAll')),
          filter,
        ),
        // Setas ↑/↓ andam pelas operações visíveis (Espaço marca/desmarca).
        createElement('div', {
          class: 'openapi-operation-list', role: 'group', 'aria-label': t('openapi.dialogTitle'),
          onkeydown: (e: Event) => moveFocusBetweenItems(e.currentTarget as HTMLElement, 'input[data-operation-key]', e as KeyboardEvent),
        }, ...rows.map((item) => item.row)),
        counter,
        createElement('div', { class: 'row' },
          confirmButton,
          createElement('button', { class: 'btn', type: 'button', 'data-action': 'cancel-openapi-import', onclick: () => dialog.close() }, t('common.cancel')),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(choice);
    });
    document.body.append(dialog);
    refreshCounters();
    dialog.showModal();
  });
}
