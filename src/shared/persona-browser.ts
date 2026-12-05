/**
 * Personas na aba: ler o estado atual do site (cookies pelo chrome.cookies, inclusive HttpOnly;
 * localStorage e sessionStorage pelo chrome.scripting na página) e aplicar uma persona salva
 * (limpa o estado atual, grava o salvo e recarrega a aba).
 *
 * Os cookies precisam da permissão opcional `cookies` (pedida no painel/popup antes de chamar).
 * IndexedDB, Cache Storage e cookies particionados (CHIPS) ficam de fora.
 */
import {
  type PersonaCookie, type PersonaState, type PersonaStorageEntry, type SitePersona,
  buildCookieSetDetails, convertBrowserCookieToPersonaCookie, getCookieUrl, getPersonaHost, getPersonaOrigin, isCookieSentToHost,
} from './personas';

/** Erro que a interface traduz: o código vira a chave do i18n. */
export class PersonaError extends Error {
  constructor(readonly code: 'notWebPage' | 'otherOrigin' | 'noCookiesPermission' | 'scriptFailed') {
    super(code);
  }
}

/** Store de cookies da aba (a aba anônima usa outro). undefined = o padrão. */
async function getCookieStoreIdForTab(tabId: number): Promise<string | undefined> {
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    return stores.find((store) => store.tabIds.includes(tabId))?.id;
  } catch {
    return undefined;
  }
}

async function getSiteCookies(host: string, storeId: string | undefined): Promise<chrome.cookies.Cookie[]> {
  const cookies = await chrome.cookies.getAll(storeId ? { storeId } : {});
  return cookies.filter((cookie) => isCookieSentToHost(cookie, host));
}

function assertCookiesApiAvailable(): void {
  // Sem a permissão opcional, chrome.cookies nem existe.
  if (!chrome.cookies?.getAll) throw new PersonaError('noCookiesPermission');
}

/** Roda na página (mundo isolado da extensão: o storage é o mesmo da origem). */
function readPageStorage(): { local: [string, string][]; session: [string, string][] } {
  const readEntries = (storage: Storage): [string, string][] => {
    const entries: [string, string][] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) entries.push([key, storage.getItem(key) ?? '']);
    }
    return entries;
  };
  return { local: readEntries(localStorage), session: readEntries(sessionStorage) };
}

/** Roda na página: troca todo o localStorage/sessionStorage pelos itens da persona. */
function writePageStorage(local: [string, string][], session: [string, string][]): boolean {
  localStorage.clear();
  sessionStorage.clear();
  for (const [key, value] of local) localStorage.setItem(key, value);
  for (const [key, value] of session) sessionStorage.setItem(key, value);
  return true;
}

function toPairs(entries: PersonaStorageEntry[]): [string, string][] {
  return entries.map((entry) => [entry.key, entry.value]);
}

async function getTabOrigin(tabId: number): Promise<string> {
  const tab = await chrome.tabs.get(tabId);
  const origin = getPersonaOrigin(tab.url);
  if (!origin) throw new PersonaError('notWebPage');
  return origin;
}

/** Estado atual do site aberto na aba (frame principal). */
export async function getPersonaStateFromTab(tabId: number): Promise<PersonaState> {
  assertCookiesApiAvailable();
  const origin = await getTabOrigin(tabId);
  const storeId = await getCookieStoreIdForTab(tabId);
  const cookies = (await getSiteCookies(getPersonaHost(origin), storeId)).map(convertBrowserCookieToPersonaCookie);
  let storage: ReturnType<typeof readPageStorage> | undefined;
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: readPageStorage });
    storage = result?.result as ReturnType<typeof readPageStorage> | undefined;
  } catch {
    throw new PersonaError('scriptFailed');
  }
  if (!storage) throw new PersonaError('scriptFailed');
  return {
    origin, cookies,
    localStorage: storage.local.map(([key, value]) => ({ key, value })),
    sessionStorage: storage.session.map(([key, value]) => ({ key, value })),
  };
}

async function removeCookie(cookie: PersonaCookie, storeId: string | undefined): Promise<void> {
  try {
    await chrome.cookies.remove({ url: getCookieUrl(cookie), name: cookie.name, ...(storeId ? { storeId } : {}) });
  } catch {
    // Cookie que já sumiu (ou de outro esquema): segue com os outros.
  }
}

/**
 * Entra na persona: apaga os cookies e o storage atuais do site, grava os salvos e recarrega a aba.
 * Devolve quantos cookies o navegador recusou (ex.: Secure num site http que não é localhost).
 */
export async function applyPersonaToTab(persona: SitePersona, tabId: number): Promise<{ rejectedCookies: number }> {
  assertCookiesApiAvailable();
  const origin = await getTabOrigin(tabId);
  if (origin !== persona.origin) throw new PersonaError('otherOrigin');
  const storeId = await getCookieStoreIdForTab(tabId);
  const current = await getSiteCookies(getPersonaHost(origin), storeId);
  await Promise.all(current.map((cookie) => removeCookie(convertBrowserCookieToPersonaCookie(cookie), storeId)));
  let rejectedCookies = 0;
  for (const cookie of persona.cookies) {
    try {
      if (!await chrome.cookies.set(buildCookieSetDetails(cookie, storeId))) rejectedCookies++;
    } catch {
      rejectedCookies++;
    }
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, func: writePageStorage, args: [toPairs(persona.localStorage), toPairs(persona.sessionStorage)],
    });
  } catch {
    throw new PersonaError('scriptFailed');
  }
  await chrome.tabs.reload(tabId);
  return { rejectedCookies };
}
