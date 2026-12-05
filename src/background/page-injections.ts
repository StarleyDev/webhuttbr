/**
 * Injeções de JS/CSS nas páginas (service worker).
 * - JS: um script de usuário por injeção no chrome.userScripts (mundo MAIN), sincronizado com o
 *   storage. O MV3 não deixa rodar código digitado pelo usuário pelo chrome.scripting; o
 *   userScripts é o caminho oficial e só existe com "Permitir scripts de usuário" (ou o Modo do
 *   desenvolvedor, antes do Chrome 138) ligado. A permissão `userScripts` é opcional: sem ela nada é
 *   registrado; ao ganhá-la, sincroniza; ao perdê-la, tira os registros.
 * - CSS: chrome.scripting.insertCSS no documento que pediu (o content script do frame principal
 *   pede ao carregar e a cada mudança), e removeCSS do que deixou de valer.
 * Erro ao aplicar nunca quebra a página: a injeção só fica de fora.
 */
import {
  INJECTION_PAGE_MATCHES, USER_SCRIPT_ID_PREFIX, buildUserScriptCode, getEffectiveInjections, getInjectionsForPageUrl,
  getUserScriptId, isRunAtReached,
} from '../shared/injections';
import { STORAGE_KEYS, getGroups, getInjections, getSettings } from '../shared/storage';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { isUserScriptsApiAvailable } from '../shared/user-scripts-api';
import type { InjectionRunAt, InsertedInjectionStyle, PageInjection, RuntimeMessage } from '../shared/types';

/** Dá para registrar scripts de usuário? Precisa da permissão opcional e da chave do navegador ligada. */
async function canRegisterUserScripts(): Promise<boolean> {
  return await hasOptionalPermission('userScripts') && isUserScriptsApiAvailable();
}

async function getEffectivePageInjections(): Promise<PageInjection[]> {
  const [injections, groups, settings] = await Promise.all([getInjections(), getGroups(), getSettings()]);
  return getEffectiveInjections(injections, groups, settings);
}

function convertInjectionToUserScript(injection: PageInjection): chrome.userScripts.RegisteredUserScript {
  return {
    id: getUserScriptId(injection.id),
    matches: INJECTION_PAGE_MATCHES,
    js: [{ code: buildUserScriptCode(injection) }],
    runAt: injection.runAt,
    world: 'MAIN',
    allFrames: false,
  };
}

/** Fila: duas sincronizações ao mesmo tempo registrariam o mesmo id duas vezes. */
let userScriptsSyncQueue: Promise<void> = Promise.resolve();

/**
 * Deixa os scripts de usuário iguais às injeções JS ativas: registra as novas, atualiza as
 * existentes e remove as que saíram (ou foram desligadas). Sem a API liberada, não faz nada.
 */
export function syncUserScriptsWithInjections(): Promise<void> {
  userScriptsSyncQueue = userScriptsSyncQueue.then(async () => {
    if (!(await canRegisterUserScripts())) return;
    try {
      const desired = (await getEffectivePageInjections())
        .filter((injection) => injection.kind === 'js')
        .map(convertInjectionToUserScript);
      const registeredIds = (await chrome.userScripts.getScripts()).map((script) => script.id);
      const desiredIds = new Set(desired.map((script) => script.id));
      const staleIds = registeredIds.filter((id) => id.startsWith(USER_SCRIPT_ID_PREFIX) && !desiredIds.has(id));
      if (staleIds.length) await chrome.userScripts.unregister({ ids: staleIds });
      const toUpdate = desired.filter((script) => registeredIds.includes(script.id));
      const toRegister = desired.filter((script) => !registeredIds.includes(script.id));
      if (toUpdate.length) await chrome.userScripts.update(toUpdate);
      if (toRegister.length) await chrome.userScripts.register(toRegister);
    } catch (error) {
      console.warn('[WebHuttBr] scripts de usuário:', error);
    }
  });
  return userScriptsSyncQueue;
}

/**
 * Antes de cada carregamento: se os ids registrados não batem com as injeções (a chave foi
 * religada, o navegador limpou os registros), sincroniza. Barato quando já está tudo certo.
 */
async function syncUserScriptsIfOutdated(): Promise<void> {
  if (!(await canRegisterUserScripts())) return;
  try {
    const desiredIds = (await getEffectivePageInjections())
      .filter((injection) => injection.kind === 'js')
      .map((injection) => getUserScriptId(injection.id))
      .sort();
    const registeredIds = (await chrome.userScripts.getScripts()).map((script) => script.id)
      .filter((id) => id.startsWith(USER_SCRIPT_ID_PREFIX))
      .sort();
    if (desiredIds.join('|') !== registeredIds.join('|')) await syncUserScriptsWithInjections();
  } catch {
    // API indisponível no meio do caminho: a próxima navegação tenta de novo.
  }
}

/**
 * Permissão `userScripts` revogada: tira os registros nossos. O navegador costuma limpá-los
 * sozinho e a API pode já ter sumido; aí não há o que fazer.
 */
function removeAllUserScripts(): Promise<void> {
  userScriptsSyncQueue = userScriptsSyncQueue.then(async () => {
    try {
      const ids = (await chrome.userScripts.getScripts()).map((script) => script.id).filter((id) => id.startsWith(USER_SCRIPT_ID_PREFIX));
      if (ids.length) await chrome.userScripts.unregister({ ids });
    } catch {
      // API indisponível sem a permissão: os registros já se foram com ela.
    }
  });
  return userScriptsSyncQueue;
}

// ───────────────────────────── CSS ─────────────────────────────

function isSameStyle(a: InsertedInjectionStyle, b: InsertedInjectionStyle): boolean {
  return a.injectionId === b.injectionId && a.css === b.css;
}

/**
 * Deixa o CSS do documento que pediu igual ao das injeções que valem para ele até o momento
 * `stage`. Só no frame principal (as injeções casam pela URL da página). Devolve o que ficou inserido.
 */
async function syncPageInjectionStyles(
  sender: chrome.runtime.MessageSender,
  stage: InjectionRunAt,
  insertedStyles: InsertedInjectionStyle[],
): Promise<InsertedInjectionStyle[]> {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.frameId !== 0 || !sender.url) return insertedStyles;
  const desired: InsertedInjectionStyle[] = getInjectionsForPageUrl(await getEffectivePageInjections(), sender.url)
    .filter((injection) => injection.kind === 'css' && isRunAtReached(injection.runAt, stage))
    .map((injection) => ({ injectionId: injection.id, css: injection.code }));
  // O documento certo (não o próximo, se a aba já navegou): documentId quando o navegador informa.
  const target: chrome.scripting.InjectionTarget = sender.documentId
    ? { tabId, documentIds: [sender.documentId] }
    : { tabId, frameIds: [0] };
  const kept: InsertedInjectionStyle[] = [];
  for (const style of insertedStyles) {
    if (desired.some((wanted) => isSameStyle(wanted, style))) {
      kept.push(style);
      continue;
    }
    await chrome.scripting.removeCSS({ target, css: style.css }).catch(() => undefined);
  }
  for (const style of desired) {
    if (kept.some((existing) => isSameStyle(existing, style))) continue;
    try {
      await chrome.scripting.insertCSS({ target, css: style.css });
      kept.push(style);
    } catch {
      // Página sem acesso ou documento que já saiu: segue sem o CSS.
    }
  }
  return kept;
}

/** Avisa o frame principal de cada aba que as injeções mudaram (ele pede o CSS de novo). */
async function sendInjectionsChangedToTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: INJECTION_PAGE_MATCHES });
  const message: RuntimeMessage = { type: 'pageInjectionsChanged' };
  await Promise.all(tabs.map((tab) => tab.id === undefined
    ? undefined
    : chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined)));
}

// ───────────────────────────── eventos ─────────────────────────────

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (message.type === 'syncPageInjectionStyles') {
    syncPageInjectionStyles(sender, message.stage, Array.isArray(message.insertedStyles) ? message.insertedStyles : [])
      .then(sendResponse, () => sendResponse(message.insertedStyles));
    return true; // resposta assíncrona
  }
  if (message.type === 'syncUserScripts') {
    syncUserScriptsWithInjections().then(async () => sendResponse({ available: await canRegisterUserScripts() }));
    return true;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!(STORAGE_KEYS.injections in changes || STORAGE_KEYS.groups in changes || STORAGE_KEYS.settings in changes)) return;
  void syncUserScriptsWithInjections();
  void sendInjectionsChangedToTabs();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.status === 'loading') void syncUserScriptsIfOutdated();
});

chrome.runtime.onInstalled.addListener(() => void syncUserScriptsWithInjections());
chrome.runtime.onStartup.addListener(() => void syncUserScriptsWithInjections());

watchOptionalPermissionChanges(({ permission, isGranted }) => {
  if (permission !== 'userScripts') return;
  void (isGranted ? syncUserScriptsWithInjections() : removeAllUserScripts());
});
