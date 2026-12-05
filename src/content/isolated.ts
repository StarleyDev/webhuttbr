import { getChaosConfig } from '../shared/chaos';
import { attachGraphqlSchemasToRules } from '../shared/graphql-schema-rules';
import { buildMapRemoteRules, convertToMapRemotes } from '../shared/map-remote';
import { applyGroupStateToRules, buildPageRulesPayload, isListeningOnTab, isListeningOnTabInAnyEngine } from '../shared/page-rules';
import { DEFAULT_LISTEN_STATE, STORAGE_KEYS, getActiveEnvironment, getGraphqlSchemas, getGroups, getRules, getSettings } from '../shared/storage';
import type {
  HitLogEntry, PageCapturePayload, PageRulesPayload, PageStreamCapturePayload, RuleScriptRunRequest, RuleScriptRunResponse, RuntimeMessage,
} from '../shared/types';
import { BRIDGE_EVENTS, dispatchBridgeEvent, isAlreadyInjected, parseBridgeEventDetail } from './bridge-events';
import { installSessionCapture } from './session-capture';
import { sendTimeTravelToMainWorld } from './time-travel-isolated';
import { startPageInjectionStyles } from './page-injection-styles';
import { installCrudAndRateLimitBridge } from './crud-rate-limit-bridge';
import { installLiveFileBridge } from './live-file-bridge';
import { attachLibraryResponsesToRules, getResponseLibrary } from '../shared/response-library';

/**
 * URL da página de topo da aba, para o escopo por domínio. No frame de topo é a própria URL; num
 * iframe (que não pode ler a URL do topo), a origem do topo em `location.ancestorOrigins`, que basta
 * para casar host e porta. Navegação real recria este script; SPA (`pushState`) não troca o host.
 */
function getTopPageUrl(): string | undefined {
  if (window.top === window) return location.href;
  const ancestors = location.ancestorOrigins;
  return ancestors?.length ? ancestors[ancestors.length - 1] : undefined;
}

/** Ponte entre a página (MAIN) e a extensão: regras para o MAIN, acertos e gravações para o service worker. */
function installContentBridge(): void {
  let lastPayload: PageRulesPayload | undefined;
  /** Gravação de sessão nesta aba (session-capture.ts): vai junto do payload para o MAIN. */
  let isRecordingSession = false;

  function sendRulesToMainWorld(payload: PageRulesPayload): void {
    lastPayload = payload;
    dispatchBridgeEvent(BRIDGE_EVENTS.rulesUpdated, isRecordingSession ? { ...payload, recordSession: true } : payload);
  }

  installSessionCapture({
    onRecordingChanged: (isRecording) => {
      isRecordingSession = isRecording;
      if (lastPayload) sendRulesToMainWorld(lastPayload);
    },
  });

  function sendMessageToExtension(message: RuntimeMessage): void {
    // Extensão recarregada: este content script ficou órfão e o envio falha. Ignora.
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  /** Pergunta ao service worker o id da aba e as regras do motor "page" que valem para ela. */
  async function getInitialPageRules(): Promise<PageRulesPayload | undefined> {
    try {
      const message: RuntimeMessage = { type: 'getPageRulesForSender', pageUrl: getTopPageUrl() };
      return (await chrome.runtime.sendMessage(message)) as PageRulesPayload;
    } catch {
      return undefined;
    }
  }

  /**
   * Recalcula localmente quando regras, grupos, ambientes ou configurações mudam (storage.local), mantendo
   * a escuta do payload atual. Calcular aqui evita pedir ao service worker antes do cache dele
   * ter visto a mudança.
   */
  async function getUpdatedPageRules(current: PageRulesPayload): Promise<PageRulesPayload> {
    const [rules, groups, settings, activeEnvironment, graphqlSchemas, mapRemoteData, responseLibrary, chaos] = await Promise.all([
      getRules(), getGroups(), getSettings(), getActiveEnvironment(), getGraphqlSchemas(), chrome.storage.local.get(STORAGE_KEYS.mapRemotes), getResponseLibrary(),
      getChaosConfig(),
    ]);
    // Map Remote no motor página: regras sintéticas no fim, como no service worker (rules-cache.ts).
    const mapRemoteRules = buildMapRemoteRules(convertToMapRemotes(mapRemoteData[STORAGE_KEYS.mapRemotes]).mappings);
    // Respostas da biblioteca usadas por referência entram com o conteúdo atual.
    const effectiveRules = [...attachLibraryResponsesToRules(
      attachGraphqlSchemasToRules(applyGroupStateToRules(rules, groups, activeEnvironment), graphqlSchemas), responseLibrary), ...mapRemoteRules];
    const payload = buildPageRulesPayload(current.tabId, effectiveRules, settings, DEFAULT_LISTEN_STATE, getTopPageUrl(), chaos);
    return { ...payload, capture: current.capture, captureStreams: current.captureStreams };
  }

  document.addEventListener(BRIDGE_EVENTS.rulesRequested, () => {
    if (lastPayload) sendRulesToMainWorld(lastPayload);
  });

  document.addEventListener(BRIDGE_EVENTS.ruleHit, (event) => {
    const hit = parseBridgeEventDetail<Omit<HitLogEntry, 'tabId' | 'at'>>(event);
    if (hit) sendMessageToExtension({ type: 'reportRuleHit', hit });
  });

  document.addEventListener(BRIDGE_EVENTS.exchangeCaptured, (event) => {
    // Só repassa com a escuta ligada: a página não consegue gravar sozinha disparando o evento.
    if (!lastPayload?.capture) return;
    const capture = parseBridgeEventDetail<PageCapturePayload>(event);
    if (capture) sendMessageToExtension({ type: 'saveCapturedExchange', capture });
  });

  document.addEventListener(BRIDGE_EVENTS.streamCaptured, (event) => {
    // Conexão WebSocket/SSE: só com a escuta ligada nesta aba (o service worker confere de novo).
    if (!lastPayload?.captureStreams) return;
    const capture = parseBridgeEventDetail<PageStreamCapturePayload>(event);
    if (capture) sendMessageToExtension({ type: 'saveCapturedStream', capture });
  });

  /** Código JS de regra: o MAIN pede, o service worker roda na sandbox e o resultado volta ao MAIN. */
  document.addEventListener(BRIDGE_EVENTS.scriptRunRequested, (event) => {
    const detail = parseBridgeEventDetail<{ id: string; run: RuleScriptRunRequest }>(event);
    if (!detail || typeof detail.id !== 'string' || !detail.run) return;
    const message: RuntimeMessage = { type: 'runRuleScript', run: detail.run };
    void (chrome.runtime.sendMessage(message) as Promise<RuleScriptRunResponse | undefined>)
      .catch((error: unknown) => ({ ok: false as const, error: String(error) }))
      .then((response) => {
        const result: RuleScriptRunResponse = response ?? { ok: false, error: 'no response' };
        dispatchBridgeEvent(BRIDGE_EVENTS.scriptRunCompleted, { id: detail.id, response: result });
      });
  });

  // Mock com memória (CRUD) e limite de chamadas (429): quem decide é o service worker.
  installCrudAndRateLimitBridge();
  installLiveFileBridge();

  /** Pede ao service worker o payload completo; sem ele (worker indisponível), tenta de novo na próxima mudança. */
  async function refreshPageRulesFromExtension(): Promise<void> {
    const payload = await getInitialPageRules();
    if (payload) sendRulesToMainWorld(payload);
    // Viagem no tempo: vai à parte (o MAIN já pode ter aplicado a do header Server-Timing).
    if (payload && 'timeTravel' in payload) sendTimeTravelToMainWorld(payload.timeTravel);
  }

  // Listeners registrados sempre, mesmo se o primeiro pedido falhar (antes só depois dele).
  chrome.storage.onChanged.addListener(async (changes, area) => {
    const isRelevant = area === 'local'
      && (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes || STORAGE_KEYS.settings in changes
        || STORAGE_KEYS.environments in changes || STORAGE_KEYS.activeEnvironmentId in changes
        || STORAGE_KEYS.graphqlSchemas in changes || STORAGE_KEYS.mapRemotes in changes
        || STORAGE_KEYS.responseLibrary in changes || STORAGE_KEYS.chaosConfig in changes);
    if (!isRelevant) return;
    if (lastPayload) sendRulesToMainWorld(await getUpdatedPageRules(lastPayload));
    else await refreshPageRulesFromExtension();
  });

  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    // Popup pergunta se o content script está vivo nesta aba (senão, pede para recarregar).
    if (message.type === 'pingContentScript') sendResponse({ alive: true, buildId: __BUILD_ID__ });
    if (message.type === 'timeTravelChanged') sendTimeTravelToMainWorld(message.config);
    if (message.type === 'listenStateChanged') {
      if (lastPayload) {
        sendRulesToMainWorld({
          ...lastPayload,
          capture: isListeningOnTab(message.state, lastPayload.tabId, 'page'),
          captureStreams: isListeningOnTabInAnyEngine(message.state, lastPayload.tabId),
        });
      }
      else void refreshPageRulesFromExtension();
    }
  });

  void refreshPageRulesFromExtension();
}

if (!isAlreadyInjected('isolated')) {
  installContentBridge();
  startPageInjectionStyles();
}
