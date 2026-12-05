/**
 * Porta de entrada dos importadores de outros apps: reconhece o formato do arquivo e converte.
 * Usado pelo botão Importar do painel (depois do formato próprio e do HAR).
 */
import { convertCharlesExport, isCharlesExport, isXmlText, parseCharlesXml } from './charles';
import type { ExternalImportResult } from './import-result';
import { convertModHeaderExport, isModHeaderExport } from './modheader';
import { convertPostmanCollection, isPostmanCollection } from './postman';
import { convertRequestlyExport, isRequestlyExport } from './requestly';
import { importInsomniaExport, isInsomniaExport } from '../collection-formats/insomnia';

export type { ExternalImportFormat, ExternalImportResult, ImportSkipReason, ImportSkippedItem } from './import-result';
export { convertPostmanCollection, isPostmanCollection } from './postman';
export {
  convertOpenApiOperations, getOpenApiDocumentInfo, getOpenApiGroupName, isOpenApiDocument,
  type OpenApiDocumentInfo, type OpenApiHostMode, type OpenApiOperation,
} from './openapi';
export { parseYaml, YamlParseError } from './yaml';

export interface ExternalImportOptions {
  /** Nome do arquivo, para os grupos novos (ex.: "Requestly — regras.json"). */
  getGroupName: (appName: string) => string;
}

/** Arquivo em XML (Charles)? Diz antes do JSON.parse, que falharia. */
export function isXmlImportText(text: string): boolean {
  return isXmlText(text);
}

/**
 * Converte o arquivo de outro app. `data` é o JSON já lido; `text`, o conteúdo cru (para o XML).
 * undefined = formato não reconhecido. Lança se o XML estiver quebrado.
 */
export function convertExternalImport(text: string, data: unknown, options: ExternalImportOptions): ExternalImportResult | undefined {
  if (data === undefined) {
    if (!isXmlText(text)) return undefined;
    const root = parseCharlesXml(text);
    return isCharlesExport(root) ? convertCharlesExport(root, options.getGroupName('Charles Map Remote')) : undefined;
  }
  if (isPostmanCollection(data)) return convertPostmanCollection(data, { examplesAsRules: true, groupName: options.getGroupName('Postman') });
  if (isRequestlyExport(data)) return convertRequestlyExport(data, options.getGroupName('Requestly'));
  if (isModHeaderExport(data)) return convertModHeaderExport(data);
  // Insomnia: as requisições entram como coleção (aba Coleções), com pastas e variáveis.
  if (isInsomniaExport(data)) return { format: 'insomnia', groups: [], rules: [], ...importInsomniaExport(data) };
  return undefined;
}
