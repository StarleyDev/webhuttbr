/**
 * Ponte do arquivo local sempre atualizado entre o MAIN (motor página) e o service worker, que é
 * quem lê o arquivo do disco (o handle nunca chega à página). O MAIN manda só o id da regra e a
 * chamada; o ISOLATED repassa como `getLiveFileContent` e devolve o conteúdo.
 */
import type { LiveFileContent } from '../shared/types';
import { BRIDGE_EVENTS, parseBridgeEventDetail } from './bridge-events';
import { createBridgeRequester, relayToServiceWorker } from './crud-rate-limit-bridge';

interface LiveFileRequest {
  ruleId: string;
  hitCount: number;
}

/** Lado MAIN: devolve o conteúdo atual; rejeita sem resposta (quem chama usa a cópia guardada na regra). */
export function createLiveFileRequester(): (request: LiveFileRequest) => Promise<LiveFileContent> {
  const request = createBridgeRequester<LiveFileRequest, LiveFileContent>(BRIDGE_EVENTS.liveFileRequested, BRIDGE_EVENTS.liveFileCompleted);
  return async (payload) => {
    const content = await request(payload);
    if (typeof content?.dataBase64 !== 'string' || typeof content.name !== 'string') throw new Error('invalid response');
    return content;
  };
}

/** Lado ISOLATED: chamado uma vez, ao instalar a ponte do content script. */
export function installLiveFileBridge(): void {
  document.addEventListener(BRIDGE_EVENTS.liveFileRequested, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; payload: LiveFileRequest }>(event);
    const payload = detail?.payload;
    if (!detail || typeof detail.id !== 'string' || typeof payload?.ruleId !== 'string' || typeof payload.hitCount !== 'number') return;
    relayToServiceWorker({ type: 'getLiveFileContent', ruleId: payload.ruleId, hitCount: payload.hitCount }, BRIDGE_EVENTS.liveFileCompleted, detail.id);
  });
}
