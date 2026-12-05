/**
 * Aba Coleções ↔ Postman e Insomnia: importar com relatório, exportar nos dois formatos, editar as
 * variáveis da coleção e trocar as variáveis ao Enviar. As conversões ficam em
 * shared/collection-formats (módulo puro).
 */
import {
  exportInsomniaCollection, exportPostmanCollection, importExternalCollection, resolveCollectionRequestVariables,
} from '../shared/collection-formats';
import { createElement, downloadJsonFile, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { getActiveEnvironment } from '../shared/storage';
import type { ApiCollection, CurlRequest, SavedRequest } from '../shared/types';
import { openGroupVariablesDialog } from './group-variables-dialog';
import { openImportReportDialog } from './import-report-dialog';
import { getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';

const FORMAT_NAMES = { postman: 'Postman', insomnia: 'Insomnia' } as const;

/**
 * Arquivo do Postman/Insomnia: adiciona as coleções e mostra o resumo (e o relatório do que ficou
 * de fora). false = não é desses formatos. Lança se não sobrou nada para importar.
 */
export async function importExternalCollectionData(
  data: unknown, addCollections: (collections: ApiCollection[]) => Promise<void>,
): Promise<boolean> {
  const result = importExternalCollection(data);
  if (!result) return false;
  if (result.collections.length === 0) throw new Error(t('collections.importEmpty'));
  await addCollections(result.collections);
  const appName = FORMAT_NAMES[result.format];
  const requestCount = result.collections.reduce((total, c) => total + c.requests.length, 0);
  const variableCount = result.collections.reduce((total, c) => total + (c.variables?.length ?? 0), 0);
  const summary = t('collectionFormats.imported', { app: appName, collections: result.collections.length, requests: requestCount })
    + (variableCount ? ` ${t('collectionFormats.importedVariables', { count: variableCount })}` : '')
    + (result.skipped.length ? ` ${t('collectionFormats.importedSkipped', { count: result.skipped.length })}` : '');
  showToast(summary, result.skipped.length ? 'error' : 'ok');
  if (result.skipped.length) openImportReportDialog(appName, summary, result.skipped);
  return true;
}

function getFileNamePart(name: string): string {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'colecao';
}

export function exportCollectionAsPostman(collection: ApiCollection): void {
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  downloadJsonFile(exportPostmanCollection(collection, { isMaskEnabled }), `${getFileNamePart(collection.name)}.postman_collection.json`);
  showToast(t('collectionFormats.exported', { app: 'Postman', count: collection.requests.length })
    + (isMaskEnabled && collection.requests.length ? getMaskedToastSuffix() : ''));
}

export function exportCollectionAsInsomnia(collection: ApiCollection): void {
  const isMaskEnabled = isSensitiveDataMaskEnabled();
  downloadJsonFile(exportInsomniaCollection(collection, { isMaskEnabled }), `${getFileNamePart(collection.name)}.insomnia.json`);
  showToast(t('collectionFormats.exported', { app: 'Insomnia', count: collection.requests.length })
    + (isMaskEnabled && collection.requests.length ? getMaskedToastSuffix() : ''));
}

/** Variáveis da coleção (`{{vars.nome}}`), na mesma janela das variáveis do grupo. */
export function openCollectionVariablesDialog(
  collection: ApiCollection, changeCollections: (change: (current: ApiCollection[]) => ApiCollection[]) => Promise<void>,
): void {
  openGroupVariablesDialog(collection, (variables) => {
    void changeCollections((current) => current.map((c) => {
      if (c.id !== collection.id) return c;
      const { variables: _old, ...rest } = c;
      return variables.length ? { ...rest, variables } : rest;
    }));
  }, t('collectionFormats.variablesHelp'));
}

/** Caminho das pastas antes do nome da requisição na lista. */
export function renderSavedRequestFolder(saved: SavedRequest): HTMLElement | null {
  if (!saved.folder?.length) return null;
  return createElement('span', { class: 'muted collection-request-folder', title: saved.folder.join(' / ') }, `${saved.folder.join(' / ')} / `);
}

/** Requisição com as variáveis da coleção e do ambiente ativo trocadas (para o Enviar). */
export async function resolveSavedRequestForSending(saved: SavedRequest, collection: ApiCollection | undefined): Promise<CurlRequest> {
  if (!/\{\{\s*(?:vars|env)\./.test(JSON.stringify(saved.request))) return saved.request;
  const environment = await getActiveEnvironment();
  return resolveCollectionRequestVariables(saved.request, collection?.variables ?? [], environment?.variables ?? []);
}
