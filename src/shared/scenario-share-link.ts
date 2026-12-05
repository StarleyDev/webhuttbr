/**
 * Constantes do link de cenário compartilhado, sem dependências: usadas pelo service worker (que
 * só confere o formato e o tamanho) sem trazer a validação de regras para o bundle dele.
 */
/** Página do site que recebe o link (em português em /pt-BR/importar). */
export const SHARE_LINK_BASE_URL = 'https://web.huttbr.com/importar';
/** Páginas onde o content script da importação roda (manifest.json usa os mesmos endereços). */
export const SHARE_IMPORT_PAGE_PATTERN = /^https:\/\/web\.huttbr\.com\/(?:pt-BR\/)?importar(?:\.html)?\/?$/;
/** Versão do formato no começo do fragmento (`#1.…`): links antigos continuam legíveis. */
export const SHARE_PAYLOAD_PREFIX = '1.';

/** Acima disso o link funciona, mas apps de mensagem e e-mail costumam cortar: avisa. */
export const SHARE_LINK_WARN_LENGTH = 8000;
/** Acima disso não gera (nem importa): o navegador e os apps não lidam bem com links desse tamanho. */
export const SHARE_LINK_MAX_LENGTH = 64_000;

/** O texto tem cara de payload de compartilhamento? (Sem decodificar.) */
export function isSharePayload(payload: string): boolean {
  return payload.startsWith(SHARE_PAYLOAD_PREFIX) && /^[A-Za-z0-9_-]+$/.test(payload.slice(SHARE_PAYLOAD_PREFIX.length));
}
