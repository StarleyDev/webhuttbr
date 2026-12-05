/**
 * Janela "Colar cURL": um comando cURL (Copy as cURL do DevTools, bash ou cmd) vira uma regra que
 * casa com a requisição, uma regra de mock com o body informado, ou uma requisição de coleção.
 * Abre pelo botão da lista de regras, pela paleta de comandos ou colando um cURL fora de um campo.
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { CurlParseError, parseCurlCommandWithWarnings, type CurlParseResult, type CurlParseWarning } from '../shared/curl-parser';
import { buildRulePartialFromCurlRequest, type CurlRuleKind } from '../shared/curl-to-rule';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import type { Rule } from '../shared/types';
import { openSaveToCollectionDialog } from './save-to-collection-dialog';

export interface CurlImportOptions {
  /** Abre o editor com a regra nova (ainda não salva). */
  onCreateRule: (partial: Partial<Rule>) => void | Promise<void>;
}

type CurlImportTarget = CurlRuleKind | 'collection';

const WARNING_KEYS: Record<CurlParseWarning, TranslationKey> = {
  dataFile: 'curlImport.warningDataFile',
  cookieFile: 'curlImport.warningCookieFile',
  formFile: 'curlImport.warningFormFile',
  headerFile: 'curlImport.warningHeaderFile',
  extraUrls: 'curlImport.warningExtraUrls',
};

let isDialogPending = false;

function formatByteSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function tryParseCurl(command: string): { result?: CurlParseResult; error?: string } {
  if (!command.trim()) return {};
  try {
    return { result: parseCurlCommandWithWarnings(command) };
  } catch (error) {
    return { error: error instanceof CurlParseError ? error.message : t('request.curlInvalid', { error: (error as Error).message }) };
  }
}

/** Abre a janela (na fila das janelas do painel). `initialCommand`: texto já colado. */
export function openCurlImportDialog(options: CurlImportOptions, initialCommand = ''): Promise<void> {
  if (isDialogPending) return Promise.resolve();
  isDialogPending = true;
  return runInDialogQueue(() => new Promise<void>((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const titleId = 'curl-import-title';
    const previewId = 'curl-import-preview';
    const commandInput = createElement('textarea', {
      rows: 7, spellcheck: 'false', class: 'mono curl-import-command', 'data-field': 'curl-command', 'aria-describedby': previewId,
      'aria-label': t('curlImport.commandLabel'), placeholder: t('request.curlPlaceholder'),
    });
    commandInput.value = initialCommand;
    const preview = createElement('div', { class: 'curl-import-preview small', id: previewId, role: 'status', 'aria-live': 'polite' });

    let target: CurlImportTarget = 'match';
    const statusInput = createElement('input', {
      type: 'number', min: '100', max: '599', value: '200', class: 'curl-import-status', 'data-field': 'mock-status',
      'aria-label': t('curlImport.mockStatus'),
    });
    const bodyInput = createElement('textarea', {
      rows: 5, spellcheck: 'false', class: 'mono', 'data-field': 'mock-body', placeholder: '{"ok": true}', 'aria-label': t('curlImport.mockBody'),
    });
    const mockFields = createElement('div', { class: 'curl-import-mock stack' },
      createElement('label', { class: 'field' }, t('curlImport.mockStatus'), statusInput),
      createElement('label', { class: 'field' }, t('curlImport.mockBody'), bodyInput),
    );
    const targetChoices: Array<{ value: CurlImportTarget; labelKey: TranslationKey; helpKey: TranslationKey }> = [
      { value: 'match', labelKey: 'curlImport.targetMatch', helpKey: 'curlImport.targetMatchHelp' },
      { value: 'mock', labelKey: 'curlImport.targetMock', helpKey: 'curlImport.targetMockHelp' },
      { value: 'collection', labelKey: 'curlImport.targetCollection', helpKey: 'curlImport.targetCollectionHelp' },
    ];
    const confirmButton = createElement('button', { type: 'button', class: 'btn btn-primary', 'data-dialog-action': 'confirm' }, t('curlImport.create'));
    const updateTarget = (value: CurlImportTarget) => {
      target = value;
      mockFields.classList.toggle('hidden', value !== 'mock');
      confirmButton.textContent = t(value === 'collection' ? 'curlImport.saveToCollection' : 'curlImport.create');
    };
    const targetGroup = createElement('fieldset', { class: 'curl-import-targets stack' },
      createElement('legend', { class: 'curl-import-legend' }, t('curlImport.targetLegend')),
      // Status e body do mock logo abaixo da opção de mock.
      ...targetChoices.flatMap((choice) => [createElement('label', { class: 'curl-import-target' },
        createElement('input', {
          type: 'radio', name: 'curl-import-target', value: choice.value, checked: choice.value === target, 'data-field': `target-${choice.value}`,
          onchange: () => updateTarget(choice.value),
        }),
        createElement('span', { class: 'stack' },
          createElement('strong', {}, t(choice.labelKey)),
          createElement('span', { class: 'muted small' }, t(choice.helpKey)),
        ),
      ), choice.value === 'mock' ? mockFields : null]),
    );
    updateTarget(target);

    const renderPreview = () => {
      const { result, error } = tryParseCurl(commandInput.value);
      if (error) commandInput.setAttribute('aria-invalid', 'true');
      else commandInput.removeAttribute('aria-invalid');
      if (error) {
        preview.replaceChildren(createElement('span', { class: 'status-error' }, error));
        return;
      }
      if (!result) {
        preview.replaceChildren(createElement('span', { class: 'muted' }, t('curlImport.previewEmpty')));
        return;
      }
      const { request, warnings } = result;
      preview.replaceChildren(
        createElement('div', { class: 'curl-import-request mono' },
          createElement('span', { class: `curl-import-method method-${request.method.toLowerCase()}` }, request.method), ` ${request.url}`),
        createElement('div', { class: 'muted' },
          t('curlImport.previewSummary', { headers: request.headers.length }),
          request.body !== undefined ? ` · ${t('curlImport.previewBody', { size: formatByteSize(request.body) })}` : ''),
        ...warnings.map((warning) => createElement('div', { class: 'status-warn' }, t(WARNING_KEYS[warning]))),
      );
    };
    commandInput.addEventListener('input', renderPreview);

    const dialog = createElement('dialog', { class: 'app-dialog curl-import-dialog', 'aria-labelledby': titleId, 'data-dialog': 'curl-import' },
      createElement('div', { class: 'app-dialog-card' },
        createElement('h3', { class: 'app-dialog-title', id: titleId }, t('curlImport.title')),
        createElement('p', { class: 'app-dialog-message' }, t('curlImport.help')),
        commandInput,
        preview,
        targetGroup,
        createElement('div', { class: 'app-dialog-actions' },
          createElement('button', { type: 'button', class: 'btn', 'data-dialog-action': 'cancel', onclick: () => dialog.close() }, t('common.cancel')),
          confirmButton,
        ),
      ),
    );

    let afterClose: (() => void | Promise<void>) | undefined;
    const confirmImport = () => {
      const { result, error } = tryParseCurl(commandInput.value);
      if (!result) {
        renderPreview();
        if (!error) preview.replaceChildren(createElement('span', { class: 'status-error' }, t('curlImport.commandRequired')));
        commandInput.focus();
        return;
      }
      const { request } = result;
      afterClose = target === 'collection'
        ? () => openSaveToCollectionDialog(request)
        : () => options.onCreateRule(buildRulePartialFromCurlRequest(request, {
            kind: target as CurlRuleKind, mockStatus: Number(statusInput.value), mockBody: bodyInput.value,
          }));
      dialog.close();
    };
    confirmButton.addEventListener('click', confirmImport);
    dialog.addEventListener('keydown', (e) => {
      e.stopPropagation(); // atalhos da página não valem com a janela aberta
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        confirmImport();
      }
    });
    dialog.addEventListener('keyup', (e) => e.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      isDialogPending = false;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve();
      void afterClose?.();
    });

    document.body.append(dialog);
    dialog.showModal();
    renderPreview();
    commandInput.focus();
  }));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null;
}

/**
 * Colar (Ctrl+V) um comando cURL fora de um campo abre a janela já preenchida. Dentro de campos a
 * colagem segue normal (o card de requisição tem a importação própria).
 */
export function initCurlPasteShortcut(options: CurlImportOptions): void {
  document.addEventListener('paste', (e) => {
    if (isEditableTarget(e.target) || document.querySelector('dialog[open]')) return;
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!/^\s*curl(?:\.exe)?\s/i.test(text)) return;
    e.preventDefault();
    void openCurlImportDialog(options, text.trim());
  });
}
