/**
 * Gravador do DOM da sessão (rrweb). Arquivo à parte (session-recorder.js): o service worker só
 * injeta na aba quando a gravação começa, então o rrweb não pesa no resto do tempo. Roda no mundo
 * ISOLATED (basta para o DOM) e se expõe para o content script (session-capture.ts) num global
 * do mesmo mundo, que a página não enxerga.
 */
import { record } from 'rrweb';
import { getSessionDomMaskOptions, type SessionDomEvent } from '../shared/session-recording';
import { SESSION_RECORDER_GLOBAL_KEY, type SessionDomRecorder } from './session-recorder-api';

const recorder: SessionDomRecorder = {
  startDomRecording({ isMasked, onEvent }) {
    const stop = record({
      emit: (event) => onEvent(event as SessionDomEvent),
      ...getSessionDomMaskOptions(isMasked),
      // Sem canvas, fontes nem imagens embutidas: a sessão fica leve e não copia conteúdo binário.
      recordCanvas: false,
      collectFonts: false,
      inlineImages: false,
      slimDOMOptions: 'all',
      sampling: { mousemove: 50, scroll: 150, input: 'last' },
    });
    return () => stop?.();
  },
};

(globalThis as unknown as Record<symbol, SessionDomRecorder>)[SESSION_RECORDER_GLOBAL_KEY] = recorder;
