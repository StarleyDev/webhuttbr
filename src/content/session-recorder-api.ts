/**
 * Contrato entre o gravador do DOM (session-recorder.js, injetado só durante a gravação) e o
 * content script ISOLATED que junta os eventos. O id da build no nome do global evita que um
 * script órfão (extensão recarregada) use o gravador da versão nova, e vice-versa.
 */
import type { SessionDomEvent } from '../shared/session-recording';

export const SESSION_RECORDER_GLOBAL_KEY = Symbol.for(`webhuttbr.sessionRecorder.${__BUILD_ID__}`);

export interface SessionDomRecorder {
  /** Começa a gravar o DOM; devolve a função que para. */
  startDomRecording(options: { isMasked: boolean; onEvent: (event: SessionDomEvent) => void }): () => void;
}

/** Gravador já injetado neste frame (undefined se ainda não). */
export function getInjectedSessionDomRecorder(): SessionDomRecorder | undefined {
  return (globalThis as unknown as Record<symbol, SessionDomRecorder | undefined>)[SESSION_RECORDER_GLOBAL_KEY];
}
