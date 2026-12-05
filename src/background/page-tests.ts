/**
 * Testes da página (service worker): aplica nas abas o que o painel gravou em
 * `STORAGE_KEYS.pageTestsByTab`.
 * - Regras de sessão do declarativeNetRequest só da aba (`tabIds`): imagens quebradas e fontes que
 *   não carregam (o navegador falha a requisição, em qualquer motor e sem barra de depuração).
 * - Script `page-tests.js` (chrome.scripting, mundo ISOLATED, todos os frames): pseudo-localização,
 *   RTL e placeholder de imagem, ligados e desligados na hora. Reinjetado a cada documento novo da aba.
 * - Nada roda nas abas sem teste: sem custo por requisição nem no content script de toda página.
 */
import { t } from '../shared/i18n';
import {
  type PageTestsByTab, type TabPageTests, buildPageDomTestsConfig, buildPageTestsDnrRules, getActivePageTestLabelKeys, hasPageDomTests,
} from '../shared/page-tests';
import { getPageTestsByTab, removePageTestsOfClosedTabs, savePageTestsForTab } from '../shared/page-tests-store';
import { STORAGE_KEYS } from '../shared/storage';
import { waitForSavedLanguage } from './service-worker-language';

/** Faixa de ids das regras de sessão do DNR dos Testes da página (a viagem no tempo usa 7_100_000–7_199_999). */
const DNR_RULE_ID_FIRST = 7_340_000;
const DNR_RULE_ID_LAST = 7_349_999;

/** Última configuração aplicada por aba. Vazia após reiniciar: reaplica tudo. */
let appliedByTab: PageTestsByTab = {};
let hasSyncedOnce = false;
let syncQueue: Promise<void> = Promise.resolve();

async function syncDnrRules(byTab: PageTestsByTab): Promise<void> {
  const current = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = current.map((rule) => rule.id).filter((id) => id >= DNR_RULE_ID_FIRST && id <= DNR_RULE_ID_LAST);
  const addRules = buildPageTestsDnrRules(byTab, DNR_RULE_ID_FIRST, DNR_RULE_ID_LAST) as unknown as chrome.declarativeNetRequest.Rule[];
  if (removeRuleIds.length === 0 && addRules.length === 0) return;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
}

/** Texto do indicador da página: "WebHuttBr · Pseudo-localização · RTL". */
async function getIndicatorText(settings: TabPageTests | undefined): Promise<string> {
  if (!settings) return '';
  await waitForSavedLanguage();
  return ['WebHuttBr', ...getActivePageTestLabelKeys(settings).map((key) => t(key))].join(' · ');
}

/**
 * Manda a configuração ao script da aba (injeta antes, se algum teste precisa dele). Desligar numa
 * aba onde o script nunca entrou não faz nada (a função não acha a API).
 */
async function applyDomTestsToTab(tabId: number, settings: TabPageTests | undefined): Promise<void> {
  const config = buildPageDomTestsConfig(settings, await getIndicatorText(settings));
  const target = { tabId, allFrames: true };
  try {
    if (hasPageDomTests(settings) || config.indicatorText) {
      await chrome.scripting.executeScript({ target, files: ['page-tests.js'] });
    }
    await chrome.scripting.executeScript({
      target,
      func: (value: typeof config) => {
        (globalThis as { __webhuttbrPageTests?: { applyPageTests(config: typeof value): void } }).__webhuttbrPageTests?.applyPageTests(value);
      },
      args: [config],
    });
  } catch {
    // Página sem acesso (Web Store, chrome://, PDF) ou aba fechando: segue.
  }
}

async function runPageTestsSync(): Promise<void> {
  const byTab = await getPageTestsByTab();
  await syncDnrRules(byTab).catch((error) => console.warn('[WebHuttBr] testes da página (DNR):', error));
  const previous = appliedByTab;
  appliedByTab = byTab;
  hasSyncedOnce = true;
  for (const tabIdText of new Set([...Object.keys(previous), ...Object.keys(byTab)])) {
    const before = previous[tabIdText];
    const after = byTab[tabIdText];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    await applyDomTestsToTab(Number(tabIdText), after);
  }
}

/** Aplica o que está no storage. Em fila: duas mudanças seguidas não se atropelam. */
export function syncPageTestsWithTabs(): Promise<void> {
  syncQueue = syncQueue.then(runPageTestsSync).catch((error) => console.warn('[WebHuttBr] testes da página:', error));
  return syncQueue;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && STORAGE_KEYS.pageTestsByTab in changes) void syncPageTestsWithTabs();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Documento novo (recarregou ou navegou): o script morreu com o anterior; injeta de novo.
  if (changeInfo.status !== 'complete' || !hasSyncedOnce) return;
  const settings = appliedByTab[String(tabId)];
  if (settings) void applyDomTestsToTab(tabId, settings);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  // Sem teste nesta aba (o caso comum): nem lê o storage.
  if (hasSyncedOnce && !appliedByTab[String(tabId)]) return;
  void savePageTestsForTab(tabId, undefined);
});

/** Service worker acordou: limpa abas que fecharam enquanto ele dormia e reaplica o estado. */
async function startPageTests(): Promise<void> {
  const openTabIds = new Set((await chrome.tabs.query({})).map((tab) => tab.id).filter((id): id is number => id !== undefined));
  await removePageTestsOfClosedTabs(openTabIds);
  await syncPageTestsWithTabs();
}

void startPageTests();
