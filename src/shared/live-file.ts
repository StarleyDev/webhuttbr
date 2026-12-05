/**
 * Arquivo local sempre atualizado (body "Arquivo" com `liveFileId`).
 *
 * Como o conteúdo chega aos motores: o handle do arquivo (File System Access) fica no IndexedDB da
 * extensão (live-file-handles.ts). O service worker consegue ler esse handle (FileSystemFileHandle
 * funciona em workers), então ele relê o arquivo a cada requisição que usa a regra, com cache pelo
 * `lastModified` + tamanho (background/live-files.ts). O motor CDP pede direto; o motor página pede
 * pelo content script (o handle nunca vai para a página). A situação de cada arquivo (última leitura,
 * erro) fica em `STORAGE_KEYS.liveFiles` (live-file-status.ts) para o painel mostrar na regra.
 * Este módulo não usa chrome.*: entra também no motor página.
 */
import type { BodyAction, LiveFileContent, Rule } from './types';

/** Ids dos arquivos locais que a regra usa (body da resposta e passos da sequência). */
export function getLiveFileIdsUsedByRule(rule: Pick<Rule, 'response' | 'sequence'>): string[] {
  const bodies: BodyAction[] = [rule.response.body, ...(rule.sequence?.steps.map((step) => step.body) ?? [])];
  return [...new Set(bodies.flatMap((body) => (body.type === 'file' && body.liveFileId ? [body.liveFileId] : [])))];
}

/** Id do arquivo local do body desta chamada (a regra já resolvida para o passo da vez), se houver. */
export function getLiveFileIdOfResponse(rule: Pick<Rule, 'response'>): string | undefined {
  const body = rule.response.body;
  return body.type === 'file' && body.liveFileId ? body.liveFileId : undefined;
}

/** A regra com o conteúdo atual do arquivo no body da resposta (a cópia guardada fica de reserva). */
export function applyLiveFileContent<T extends Pick<Rule, 'response'>>(rule: T, content: LiveFileContent | null | undefined): T {
  const body = rule.response.body;
  if (!content || body.type !== 'file' || !body.liveFileId) return rule;
  return {
    ...rule,
    response: { ...rule.response, body: { ...body, name: content.name, mimeType: content.mimeType || body.mimeType, dataBase64: content.dataBase64 } },
  };
}

/** Id novo para um arquivo escolhido. */
export function createLiveFileId(): string {
  return `file-${crypto.randomUUID()}`;
}

/**
 * Tipo do erro a partir da exceção do navegador: NotAllowedError/SecurityError = falta permissão;
 * NotFoundError = o arquivo sumiu ou mudou de lugar.
 */
export function getLiveFileErrorKind(error: unknown): 'permission' | 'notFound' | 'read' {
  const name = error instanceof DOMException || error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'permission';
  if (name === 'NotFoundError') return 'notFound';
  return 'read';
}
