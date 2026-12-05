/**
 * Coleções de outros apps na aba Coleções: Postman (Collection v2.1) e Insomnia (export v4), nos
 * dois sentidos. Reconhece o formato do arquivo importado.
 */
import { importInsomniaExport, isInsomniaExport } from './insomnia';
import { importPostmanCollection, isPostmanCollectionData } from './postman';
import type { CollectionImportResult } from './common';

export { exportInsomniaCollection, importInsomniaExport, isInsomniaExport } from './insomnia';
export { exportPostmanCollection, importPostmanCollection, isPostmanCollectionData, POSTMAN_SCHEMA_V21 } from './postman';
export { resolveCollectionRequestVariables, type CollectionImportResult } from './common';

export type ExternalCollectionFormat = 'postman' | 'insomnia';

/** Arquivo do Postman ou do Insomnia → coleções; undefined = outro formato. */
export function importExternalCollection(data: unknown): (CollectionImportResult & { format: ExternalCollectionFormat }) | undefined {
  if (isPostmanCollectionData(data)) return { format: 'postman', ...importPostmanCollection(data) };
  if (isInsomniaExport(data)) return { format: 'insomnia', ...importInsomniaExport(data) };
  return undefined;
}
