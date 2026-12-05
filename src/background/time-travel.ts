/**
 * Viagem no tempo (service worker): aplica nas abas o que popup/painel gravaram em
 * `STORAGE_KEYS.timeTravelByTab`.
 * - Regras de sessão do declarativeNetRequest só da aba (`tabIds`): `Accept-Language` nas
 *   requisições e o header `Server-Timing` com a configuração no documento, que o motor página lê
 *   de forma síncrona antes do JS do site. Nada sai do navegador: o header é acrescentado na volta.
 * - Content scripts: mensagem `timeTravelChanged` (a página muda na hora, sem recarregar).
 * - Motor CDP: o mesmo patch por Page.addScriptToEvaluateOnNewDocument (antes de qualquer script,
 *   em todo documento da aba, inclusive http sem HTTPS).
 * - Badge ⏱ na aba; a configuração some quando a aba fecha.
 */
import { STORAGE_KEYS } from '../shared/storage';
import {
  type TabTimeTravel, type TimeTravelByTab, buildAcceptLanguageHeader, buildPageTimeTravelConfig, buildTimeTravelServerTimingHeader,
} from '../shared/time-travel';
import { getTimeTravelByTab, removeTimeTravelOfClosedTabs, saveTimeTravelForTab } from '../shared/time-travel-store';
import type { RuntimeMessage } from '../shared/types';
import { getCurrentCdpStatus, reconcileCdpAttachments, setExtraCdpTabs } from './cdp-engine';
import { setBadgeTimeTravelForTab } from './hit-log';

/** Faixa de ids das regras de sessão do DNR da viagem no tempo (o cURL usa 9_000_001). */
const DNR_RULE_ID_FIRST = 7_100_000;
const DNR_RULE_ID_LAST = 7_199_999;

/** Última configuração aplicada por aba (para mandar só o que mudou). Vazia após reiniciar: reaplica tudo. */
let appliedByTab: TimeTravelByTab = {};
let syncQueue: Promise<void> = Promise.resolve();
/** `appliedByTab` já reflete o storage (o payload das regras pode ler dele). */
let hasSyncedOnce = false;

function sendCdpCommand(tabId: number, method: string, params?: object): Promise<unknown> {
  return chrome.debugger.sendCommand({ tabId }, method, params) as Promise<unknown>;
}

// ───────────────────────────── declarativeNetRequest ─────────────────────────────

function buildDnrRules(byTab: TimeTravelByTab): chrome.declarativeNetRequest.Rule[] {
  const { RuleActionType, HeaderOperation, ResourceType } = chrome.declarativeNetRequest;
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let nextId = DNR_RULE_ID_FIRST;
  for (const [tabIdText, travel] of Object.entries(byTab)) {
    const tabId = Number(tabIdText);
    if (travel.locale) {
      rules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: RuleActionType.MODIFY_HEADERS,
          requestHeaders: [{ header: 'accept-language', operation: HeaderOperation.SET, value: buildAcceptLanguageHeader(travel.locale) }],
        },
        condition: { tabIds: [tabId] },
      });
    }
    // No motor CDP o patch já vai pelo Page.addScriptToEvaluateOnNewDocument.
    const pageConfig = travel.engine === 'page' ? buildPageTimeTravelConfig(travel) : undefined;
    if (pageConfig) {
      rules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: RuleActionType.MODIFY_HEADERS,
          responseHeaders: [{ header: 'server-timing', operation: HeaderOperation.APPEND, value: buildTimeTravelServerTimingHeader(pageConfig) }],
        },
        condition: { tabIds: [tabId], resourceTypes: [ResourceType.MAIN_FRAME, ResourceType.SUB_FRAME] },
      });
    }
    if (nextId > DNR_RULE_ID_LAST) break;
  }
  return rules;
}

async function syncDnrRules(byTab: TimeTravelByTab): Promise<void> {
  const current = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = current.map((rule) => rule.id).filter((id) => id >= DNR_RULE_ID_FIRST && id <= DNR_RULE_ID_LAST);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: buildDnrRules(byTab) });
}

// ───────────────────────────── motor CDP ─────────────────────────────

/** Código do patch (`time-travel-page.js`), lido uma vez do pacote da extensão. */
let pagePatchCode: Promise<string> | undefined;

function getPagePatchCode(): Promise<string> {
  pagePatchCode ??= fetch(chrome.runtime.getURL('time-travel-page.js')).then((response) => response.text());
  return pagePatchCode;
}

async function getCdpScriptIds(): Promise<Record<string, string>> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.timeTravelCdpScripts);
  return (data[STORAGE_KEYS.timeTravelCdpScripts] as Record<string, string> | undefined) ?? {};
}

async function saveCdpScriptId(tabId: number, identifier: string | undefined): Promise<void> {
  const ids = await getCdpScriptIds();
  if (identifier) ids[String(tabId)] = identifier;
  else delete ids[String(tabId)];
  await chrome.storage.session.set({ [STORAGE_KEYS.timeTravelCdpScripts]: ids });
}

async function isCdpAttachedToTab(tabId: number): Promise<boolean> {
  return (await getCurrentCdpStatus()).attachedTabIds.includes(tabId);
}

/** Tira o patch do relógio que o CDP injetaria nos próximos documentos da aba. */
async function removeCdpDocumentScript(tabId: number): Promise<void> {
  const identifier = (await getCdpScriptIds())[String(tabId)];
  if (!identifier) return;
  await sendCdpCommand(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => undefined);
  await saveCdpScriptId(tabId, undefined);
}

/**
 * Aplica (ou desfaz, sem `travel`) a viagem pelo CDP numa aba que já está com o debugger: o patch
 * vai por Page.addScriptToEvaluateOnNewDocument e roda antes de qualquer script dos próximos
 * documentos. (Emulation.setTimezoneOverride/setLocaleOverride seriam o caminho nativo, mas o Chrome
 * os recusa para extensões: "only available to trusted clients".)
 */
async function applyCdpTimeTravel(tabId: number, travel: TabTimeTravel | undefined): Promise<void> {
  try {
    await removeCdpDocumentScript(tabId);
    const pageConfig = travel?.engine === 'cdp' ? buildPageTimeTravelConfig(travel) : undefined;
    if (!pageConfig) {
      // Só a viagem usa o domínio Page: sem ela, para de receber os eventos dele.
      await sendCdpCommand(tabId, 'Page.disable').catch(() => undefined);
      return;
    }
    const code = await getPagePatchCode();
    const source = `(function () {\nconst __webhuttbrTimeTravelConfig = ${JSON.stringify(pageConfig)};\n${code}\n})();`;
    // Sem o Page.enable, o script fica registrado mas não roda nos documentos novos.
    await sendCdpCommand(tabId, 'Page.enable');
    const { identifier } = await sendCdpCommand(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source }) as { identifier: string };
    await saveCdpScriptId(tabId, identifier);
  } catch (error) {
    console.warn('[WebHuttBr] viagem no tempo (CDP):', error);
  }
}

/** Abas com viagem pelo CDP: o motor CDP conecta o debugger nelas também. */
setExtraCdpTabs({
  // Roda a cada reconciliação do CDP (toda navegação): da memória depois da primeira sincronização.
  getTabIds: async () => Object.entries(hasSyncedOnce ? appliedByTab : await getTimeTravelByTab())
    .filter(([, travel]) => travel.engine === 'cdp')
    .map(([tabId]) => Number(tabId)),
  // Debugger reconectado (ex.: depois de "Cancelar" na barra): o Emulation recomeçou do zero.
  onAttached: async (tabId) => {
    const travel = (await getTimeTravelByTab())[String(tabId)];
    if (travel?.engine === 'cdp') {
      await saveCdpScriptId(tabId, undefined); // o script antigo morreu com a sessão anterior
      await applyCdpTimeTravel(tabId, travel);
    }
  },
});

// ───────────────────────────── sincronização ─────────────────────────────

async function sendTimeTravelToTab(tabId: number, travel: TabTimeTravel | undefined): Promise<void> {
  const message: RuntimeMessage = { type: 'timeTravelChanged', config: buildPageTimeTravelConfig(travel) ?? null };
  await chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
}

async function runTimeTravelSync(): Promise<void> {
  const byTab = await getTimeTravelByTab();
  await syncDnrRules(byTab).catch((error) => console.warn('[WebHuttBr] viagem no tempo (DNR):', error));
  const tabIds = new Set([...Object.keys(appliedByTab), ...Object.keys(byTab)]);
  const previous = appliedByTab;
  appliedByTab = byTab;
  hasSyncedOnce = true;
  // O debugger conecta/desconecta conforme as abas com viagem pelo CDP (e as regras CDP).
  const usesCdp = [...tabIds].some((id) => previous[id]?.engine === 'cdp' || byTab[id]?.engine === 'cdp');
  if (usesCdp) await reconcileCdpAttachments();
  for (const tabIdText of tabIds) {
    const tabId = Number(tabIdText);
    const before = previous[tabIdText];
    const after = byTab[tabIdText];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    void setBadgeTimeTravelForTab(tabId, !!after);
    if ((before?.engine === 'cdp' || after?.engine === 'cdp') && await isCdpAttachedToTab(tabId)) await applyCdpTimeTravel(tabId, after);
    await sendTimeTravelToTab(tabId, after);
  }
  if (usesCdp) await reconcileCdpAttachments();
}

/** Aplica o que está no storage. Em fila: duas mudanças seguidas não se atropelam. */
export function syncTimeTravelWithTabs(): Promise<void> {
  syncQueue = syncQueue.then(runTimeTravelSync).catch((error) => console.warn('[WebHuttBr] viagem no tempo:', error));
  return syncQueue;
}

/**
 * Configuração do mundo da página para a aba (vai no payload das regras do content script, a cada
 * documento). Depois da primeira sincronização lê da memória: sem viagem, custo zero de storage.
 */
export async function getPageTimeTravelForTab(tabId: number) {
  const byTab = hasSyncedOnce ? appliedByTab : await getTimeTravelByTab();
  return buildPageTimeTravelConfig(byTab[String(tabId)]);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && STORAGE_KEYS.timeTravelByTab in changes) void syncTimeTravelWithTabs();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  // Sem viagem nesta aba (o caso comum): nem lê o storage.
  if (hasSyncedOnce && !appliedByTab[String(tabId)]) return;
  void saveTimeTravelForTab(tabId, undefined);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // O navegador pode zerar o badge da aba na navegação: devolve o ⏱.
  if (changeInfo.status === 'loading' && appliedByTab[String(tabId)]) void setBadgeTimeTravelForTab(tabId, true);
});

/** Service worker acordou: limpa abas que fecharam enquanto ele dormia e reaplica o estado. */
async function startTimeTravel(): Promise<void> {
  const openTabIds = new Set((await chrome.tabs.query({})).map((tab) => tab.id).filter((id): id is number => id !== undefined));
  await removeTimeTravelOfClosedTabs(openTabIds);
  await syncTimeTravelWithTabs();
}

void startTimeTravel();
