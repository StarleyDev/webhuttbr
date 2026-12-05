/**
 * Contrato do bundle session-player.js com o painel: o painel não importa o rrweb (só tipos), e
 * carrega o bundle sob demanda; o bundle se registra neste global.
 */
import type { mountSessionViewer } from './session-viewer';

export const SESSION_PLAYER_GLOBAL_NAME = 'webHuttBrSessionPlayer';

export interface SessionPlayerGlobal {
  mountSessionViewer: typeof mountSessionViewer;
}

/** Bundle já carregado nesta página (undefined se ainda não). */
export function getLoadedSessionPlayer(): SessionPlayerGlobal | undefined {
  return (globalThis as unknown as Record<string, SessionPlayerGlobal | undefined>)[SESSION_PLAYER_GLOBAL_NAME];
}
