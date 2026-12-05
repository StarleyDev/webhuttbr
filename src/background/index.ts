import { buildPageRulesPayload } from '../shared/page-rules';
import { DEFAULT_LISTEN_STATE, STORAGE_KEYS, getRules, removeExpiredRulesFromTrash, saveListenState, updateRules } from '../shared/storage';
import type { ListenState, PageRulesPayload, Rule, RuntimeMessage } from '../shared/types';
import { addStoredExchangeListener, getCachedListenState, savePageCapture, savePageStreamCapture, setCachedListenState } from './capture-recorder';
import { getBreakpointPauses } from './breakpoint-pauses';
import { getCurrentCdpStatus, reconcileCdpAttachments, resolveBreakpointPause, resumeCdpEngine } from './cdp-engine';
import { executeCurlRequest } from './curl-executor';
import { runRuleScriptForTab } from './script-runner';
import { readLiveFileContentForTab, refreshLiveFileNow } from './live-files';
import { openPanelWithTarget } from './panel-opener';
import { openSharedScenarioImport } from './shared-scenario-import';
import { clearAssertionFailuresForTab, resetHitCountForTab, saveRuleHit, setGlobalBadgeForSettings } from './hit-log';
import { addRulesChangeListener, getCachedChaosConfig, getCachedRules, getCachedSettings } from './rules-cache';
import {
  getSessionRecordingTargetForFrame, injectSessionRecorderIntoFrame, saveCdpExchangeToSession, saveSessionBatchFromTab,
  startSessionRecording, stopSessionRecording, stopSessionRecordingOnClosedTab,
} from './session-recorder';
import './page-injections';
import './page-tests';
import { getPageTimeTravelForTab } from './time-travel';
import './commands';
import './first-run';
import './proxy-manager';
import { startServiceWorkerLanguageSync } from './service-worker-language';
import { getCrudResourceItems, resetCrudResource, runCrudRequestForTab, saveCrudResourceItems } from './crud-store';
import { checkRuleRateLimitForTab } from './rate-limiter';
import { startBrowserSync } from './browser-sync';
import './chaos-mode';
import './auto-disable-timers';
import './assertion-notifier';

// storage.session (log com URLs de todas as abas, estado do debugger) fica só para as páginas da
// extensão. Os content scripts recebem o estado da escuta por mensagem (listenStateChanged).
void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

// Mensagens de erro do SW (código JS, sandbox…) no idioma escolhido, não no do navegador.
startServiceWorkerLanguageSync();
// Sincronizar entre computadores (chrome.storage.sync): só age com a opção ligada nas Configurações.
startBrowserSync();

/** Avisa os content scripts de todas as abas que a escuta mudou. */
async function sendListenStateToTabs(state: ListenState): Promise<void> {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  const message: RuntimeMessage = { type: 'listenStateChanged', state };
  await Promise.all(tabs.map((tab) => tab.id === undefined
    ? undefined
    : chrome.tabs.sendMessage(tab.id, message).catch(() => undefined)));
}

/** `pageUrl`: URL da página de topo (enviada pelo content script; senão, a da aba). */
async function getPageRulesForTab(tabId: number, pageUrl: string | undefined): Promise<PageRulesPayload> {
  const [rules, settings, listenState, timeTravel, chaos] = await Promise.all([
    getCachedRules(), getCachedSettings(), getCachedListenState(), getPageTimeTravelForTab(tabId), getCachedChaosConfig(),
  ]);
  const payload = buildPageRulesPayload(tabId, rules, settings, listenState, pageUrl, chaos);
  return timeTravel ? { ...payload, timeTravel } : payload;
}

/**
 * Regras de aba cuja aba não existe mais: desativa e solta o vínculo (tabId = -1). Regras de
 * domínio (e globais) não dependem de uma aba e ficam como estão.
 * Ids de aba recomeçam do zero ao reabrir o navegador; sem isso, a regra passaria a
 * valer para uma aba nova qualquer que recebesse o mesmo id.
 */
async function detachRulesFromClosedTabs(closedTabId?: number): Promise<void> {
  const openTabIds = closedTabId === undefined
    ? new Set((await chrome.tabs.query({})).map((t) => t.id))
    : undefined;
  const isRuleOnClosedTab = (rule: Rule) =>
    rule.scope.type === 'tab'
    && rule.scope.tabId !== chrome.tabs.TAB_ID_NONE
    && (closedTabId !== undefined ? rule.scope.tabId === closedTabId : !openTabIds!.has(rule.scope.tabId));
  if (!(await getRules()).some(isRuleOnClosedTab)) return;
  // Sob a trava: várias abas fechando juntas (janela inteira) não apagam a gravação uma da outra.
  await updateRules((rules) => rules.map((rule) => (isRuleOnClosedTab(rule) && rule.scope.type === 'tab'
    ? { ...rule, enabled: false, scope: { ...rule.scope, tabId: chrome.tabs.TAB_ID_NONE } }
    : rule)));
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  const respondWith = (promise: Promise<unknown>) => {
    promise.then(sendResponse, (error) => sendResponse({ error: String(error) }));
    return true; // resposta assíncrona
  };

  switch (message.type) {
    case 'getPageRulesForSender': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(getPageRulesForTab(tabId, message.pageUrl ?? sender.tab?.url));
    }
    case 'reportRuleHit': {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) saveRuleHit({ ...message.hit, tabId, at: Date.now() });
      return false;
    }
    case 'executeCurlRequest':
      return respondWith(executeCurlRequest(message.request));
    case 'getCdpStatus':
      return respondWith(getCurrentCdpStatus());
    case 'resumeCdpEngine':
      return respondWith(resumeCdpEngine().then(getCurrentCdpStatus));
    case 'openPanelWithTarget':
      return respondWith(openPanelWithTarget(message.query));
    case 'runRuleScript': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(runRuleScriptForTab(tabId, message.run));
    }
    case 'saveCapturedExchange': {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) void savePageCapture(tabId, message.capture, sender.origin);
      return false;
    }
    case 'saveCapturedStream': {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) void savePageStreamCapture(tabId, message.capture);
      return false;
    }
    case 'getBreakpointPauses':
      sendResponse(getBreakpointPauses());
      return false;
    case 'resolveBreakpointPause':
      return respondWith(resolveBreakpointPause(message.pauseId, message.decision));
    case 'startSessionRecording':
      return respondWith(startSessionRecording(message.tabId));
    case 'stopSessionRecording': {
      // O content script só para a própria aba (limite de duração); popup e painel param a que estiver gravando.
      const isFromContentScript = !sender.url?.startsWith(chrome.runtime.getURL(''));
      return respondWith(stopSessionRecording(message.reason ?? 'user', isFromContentScript ? sender.tab?.id ?? -1 : undefined));
    }
    case 'getSessionRecordingForSender': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(getSessionRecordingTargetForFrame(tabId, sender.frameId));
    }
    case 'injectSessionRecorder': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(injectSessionRecorderIntoFrame(tabId, sender.frameId));
    }
    case 'saveSessionBatch': {
      const tabId = sender.tab?.id;
      if (tabId !== undefined && sender.frameId === 0) void saveSessionBatchFromTab(tabId, message.sessionId, message.batch);
      return false;
    }
    case 'runCrudRequest': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(runCrudRequestForTab(tabId, message.run));
    }
    case 'checkRuleRateLimit': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(checkRuleRateLimitForTab(tabId, message.ruleId));
    }
    // Dados do mock com memória: só as páginas da extensão (painel) leem e alteram.
    case 'getCrudResourceItems':
    case 'saveCrudResourceItems':
    case 'resetCrudResource': {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
      if (message.type === 'getCrudResourceItems') return respondWith(getCrudResourceItems(message.ruleId, message.crud));
      if (message.type === 'resetCrudResource') return respondWith(resetCrudResource(message.ruleId, message.crud));
      return respondWith(saveCrudResourceItems(message.ruleId, message.crud, message.items));
    }
    case 'openSharedScenarioImport':
      return respondWith(openSharedScenarioImport(message.payload, sender.url));
    case 'getLiveFileContent': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      return respondWith(readLiveFileContentForTab(tabId, message.ruleId, message.hitCount));
    }
    case 'refreshLiveFile':
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
      return respondWith(refreshLiveFileNow(message.fileId));
  }
});

addRulesChangeListener(() => {
  void reconcileCdpAttachments();
  void getCachedSettings().then((settings) => setGlobalBadgeForSettings(settings.enabled));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    resetHitCountForTab(tabId);
    clearAssertionFailuresForTab(tabId);
  }
  // Aba nova ou que saiu de chrome:// para um site: pode precisar do debugger agora.
  if (changeInfo.url || changeInfo.status === 'loading') void reconcileCdpAttachments();
});

chrome.tabs.onCreated.addListener(() => void reconcileCdpAttachments());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !(STORAGE_KEYS.listenState in changes)) return;
  const state = (changes[STORAGE_KEYS.listenState].newValue as ListenState | undefined) ?? DEFAULT_LISTEN_STATE;
  setCachedListenState(state);
  void reconcileCdpAttachments();
  void sendListenStateToTabs(state);
});

/** Escuta presa a uma aba que fechou: para a escuta (as gravações continuam no painel). */
async function stopListeningOnClosedTab(tabId: number): Promise<void> {
  const state = await getCachedListenState();
  if (state.active && state.scope.type === 'tab' && state.scope.tabId === tabId) {
    await saveListenState({ ...state, active: false });
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  resetHitCountForTab(tabId);
  clearAssertionFailuresForTab(tabId);
  void detachRulesFromClosedTabs(tabId);
  void stopListeningOnClosedTab(tabId);
  void stopSessionRecordingOnClosedTab(tabId);
});

addStoredExchangeListener((exchange, bodies) => void saveCdpExchangeToSession(exchange, bodies));

chrome.runtime.onStartup.addListener(() => {
  void detachRulesFromClosedTabs().then(reconcileCdpAttachments);
  // Lixeira das regras: o que passou de 7 dias sai (o painel também limpa ao abrir).
  void removeExpiredRulesFromTrash();
});

/**
 * O Chrome só injeta content scripts em páginas carregadas depois da instalação. Ao instalar
 * ou atualizar (inclusive o ↻ em modo desenvolvedor), injeta nas abas já abertas para o
 * motor página funcionar sem precisar recarregar cada aba.
 */
async function injectContentScriptsIntoOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  await Promise.all(tabs.map(async (tab) => {
    if (tab.id === undefined || tab.discarded) return;
    const target = { tabId: tab.id, allFrames: true };
    try {
      await chrome.scripting.executeScript({ target, files: ['content-main.js'], world: 'MAIN', injectImmediately: true });
      await chrome.scripting.executeScript({ target, files: ['content-isolated.js'], world: 'ISOLATED', injectImmediately: true });
    } catch {
      // Página sem acesso (Web Store, erro de rede, PDF): segue.
    }
  }));
}

chrome.runtime.onInstalled.addListener(() => {
  void injectContentScriptsIntoOpenTabs();
  void detachRulesFromClosedTabs().then(reconcileCdpAttachments);
});

void getCachedSettings().then((settings) => setGlobalBadgeForSettings(settings.enabled));
