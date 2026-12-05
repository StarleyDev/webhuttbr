/**
 * Worker da busca no conteúdo da Escuta (traffic-search-worker.js): lê as gravações do IndexedDB
 * em lotes e manda os achados aos poucos. Fica fora da página do painel para a busca (ou uma regex
 * que demora) nunca travar a tela; o painel cancela encerrando o worker.
 */
import { getCapturedExchangeBodiesByIds, getCapturedExchanges } from '../shared/capture-db';
import { runTrafficSearch, type TrafficSearchRequestMessage, type TrafficSearchWorkerMessage } from '../shared/traffic-search';

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<TrafficSearchRequestMessage>) => void) | null;
  postMessage: (message: TrafficSearchWorkerMessage) => void;
};

/** Busca mais nova: a anterior para no próximo lote. */
let currentSearchId = -1;

async function runSearchRequest(request: TrafficSearchRequestMessage): Promise<void> {
  const { searchId } = request;
  currentSearchId = searchId;
  try {
    const exchanges = await getCapturedExchanges();
    const { scanned, isLimitReached } = await runTrafficSearch({
      exchanges,
      query: request.query,
      limits: request.limits,
      getBodies: getCapturedExchangeBodiesByIds,
      isCancelled: () => currentSearchId !== searchId,
      onResults: (results) => workerScope.postMessage({ type: 'results', searchId, results }),
      onProgress: (done, total) => workerScope.postMessage({ type: 'progress', searchId, scanned: done, total }),
    });
    if (currentSearchId === searchId) {
      workerScope.postMessage({ type: 'done', searchId, scanned, total: exchanges.length, isLimitReached });
    }
  } catch (error) {
    workerScope.postMessage({ type: 'error', searchId, message: error instanceof Error ? error.message : String(error) });
  }
}

workerScope.onmessage = (event) => {
  if (event.data?.type === 'search') void runSearchRequest(event.data);
};
