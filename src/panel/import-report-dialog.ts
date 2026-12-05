/**
 * Relatório da importação de outro app (Requestly, ModHeader, Charles, Postman): o que entrou e a
 * lista do que não deu para mapear, com o motivo. Abre depois do toast, só quando algo ficou de fora.
 */
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import type { ImportSkipReason, ImportSkippedItem } from '../shared/importers';

/** Guarda a chave, não o texto: o idioma pode mudar com o painel aberto. */
const SKIP_REASON_KEYS: Record<ImportSkipReason, TranslationKey> = {
  unsupportedType: 'importer.skipUnsupportedType',
  codeResponse: 'importer.skipCodeResponse',
  responseHeaderRemoval: 'importer.skipResponseHeaderRemoval',
  removeAllParams: 'importer.skipRemoveAllParams',
  redirectToFile: 'importer.skipRedirectToFile',
  excludeFilter: 'importer.skipExcludeFilter',
  conflict: 'importer.skipConflict',
  regexHeaderName: 'importer.skipRegexHeaderName',
  partialValue: 'importer.skipPartialValue',
  formDataBody: 'importer.skipFormDataBody',
  extraExample: 'importer.skipExtraExample',
  pageFilter: 'importer.skipPageFilter',
  invalidRule: 'importer.skipInvalidRule',
  noSuccessResponse: 'importer.skipNoSuccessResponse',
  externalRef: 'importer.skipExternalRef',
  formDataFile: 'importer.skipFormDataFile',
  unsupportedBody: 'importer.skipUnsupportedBody',
  unsupportedAuth: 'importer.skipUnsupportedAuth',
  basicAuthVariable: 'importer.skipBasicAuthVariable',
  scripts: 'importer.skipScripts',
  unsupportedVariable: 'importer.skipUnsupportedVariable',
  nestedVariable: 'importer.skipNestedVariable',
  subEnvironment: 'importer.skipSubEnvironment',
  templateTag: 'importer.skipTemplateTag',
};

export function getSkipReasonText(reason: ImportSkipReason): string {
  return t(SKIP_REASON_KEYS[reason]);
}

/** Janela com o resumo e a lista do que ficou de fora (ou entrou só em parte). */
export function openImportReportDialog(appName: string, summary: string, skipped: ImportSkippedItem[]): void {
  const dialog = createElement('dialog', { class: 'import-report-dialog' });
  dialog.append(
    createElement('div', { class: 'stack' },
      createElement('h3', {}, t('importer.reportTitle', { app: appName })),
      createElement('div', { class: 'small' }, summary),
      createElement('div', { class: 'help' }, t('importer.reportHelp', { count: skipped.length })),
      createElement('ul', { class: 'import-report-list' },
        ...skipped.map((item) => createElement('li', {},
          createElement('strong', {}, item.name),
          ` — ${getSkipReasonText(item.reason)}`,
          item.detail ? createElement('span', { class: 'muted mono' }, ` (${item.detail})`) : null,
        )),
      ),
      createElement('div', { class: 'row' },
        createElement('button', { class: 'btn btn-primary', 'data-action': 'close-import-report', onclick: () => dialog.close() }, t('importer.reportClose')),
      ),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
