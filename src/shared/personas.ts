/**
 * Personas: o estado salvo de um site (cookies, localStorage e sessionStorage) para trocar de
 * usuário de teste num clique ("admin", "cliente novo", "carrinho cheio").
 *
 * Aqui fica a parte sem chrome.*: tipos, serialização (exportar/importar), quais cookies são do
 * site e como montar o pedido do chrome.cookies.set. Ler e aplicar na aba: persona-browser.ts.
 * Tudo fica só no navegador (chrome.storage.local); a exportação leva sessões e tokens.
 */
import { STORAGE_KEYS } from './storage';

/** Cookie como o chrome.cookies devolve, só com o que é preciso para gravar de novo. */
export interface PersonaCookie {
  name: string;
  value: string;
  /** Como o navegador guarda: `.exemplo.com` (vale nos subdomínios) ou `app.exemplo.com`. */
  domain: string;
  /** Sem atributo Domain: só o host exato. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: chrome.cookies.SameSiteStatus;
  /** Segundos desde 1970. Ausente = cookie de sessão. */
  expirationDate?: number;
}

/** Item do localStorage/sessionStorage. */
export interface PersonaStorageEntry {
  key: string;
  value: string;
}

export interface SitePersona {
  id: string;
  name: string;
  /** Origem do site (`https://app.exemplo.com`): a persona só se aplica a abas dessa origem. */
  origin: string;
  cookies: PersonaCookie[];
  localStorage: PersonaStorageEntry[];
  sessionStorage: PersonaStorageEntry[];
  createdAt: number;
  updatedAt: number;
}

/** Estado capturado de uma aba (sem nome nem id). */
export type PersonaState = Pick<SitePersona, 'origin' | 'cookies' | 'localStorage' | 'sessionStorage'>;

/** Arquivo de exportação das personas. */
export interface PersonasExportFile {
  format: typeof PERSONAS_EXPORT_FORMAT;
  version: 1;
  exportedAt: string;
  personas: SitePersona[];
}

export const PERSONAS_EXPORT_FORMAT = 'webhuttbr-personas';

const SAME_SITE_VALUES: readonly chrome.cookies.SameSiteStatus[] = ['no_restriction', 'lax', 'strict', 'unspecified'];

/** Origem http(s) da URL (`https://app.exemplo.com:8443`); undefined para outras páginas. */
export function getPersonaOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Host da origem, sem porta (cookies não separam por porta). */
export function getPersonaHost(origin: string): string {
  return new URL(origin).hostname;
}

/** O navegador manda este cookie para o host? (domínio igual ou pai, respeitando o hostOnly; qualquer caminho.) */
export function isCookieSentToHost(cookie: Pick<PersonaCookie, 'domain' | 'hostOnly'>, host: string): boolean {
  const domain = cookie.domain.replace(/^\./, '').toLowerCase();
  const target = host.toLowerCase();
  if (cookie.hostOnly) return domain === target;
  return domain === target || target.endsWith(`.${domain}`);
}

/** Cookie do chrome.cookies → o que a persona guarda. */
export function convertBrowserCookieToPersonaCookie(cookie: chrome.cookies.Cookie): PersonaCookie {
  return {
    name: cookie.name, value: cookie.value, domain: cookie.domain, hostOnly: cookie.hostOnly, path: cookie.path || '/',
    secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
    ...(cookie.session || cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
  };
}

/** URL que o chrome.cookies usa para gravar/apagar o cookie (esquema pelo `secure`, host do domínio, caminho). */
export function getCookieUrl(cookie: Pick<PersonaCookie, 'domain' | 'path' | 'secure'>): string {
  return `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path || '/'}`;
}

/**
 * Pedido do chrome.cookies.set para gravar o cookie salvo. Cookie que já venceu volta como cookie de
 * sessão (gravar com a data vencida só apagaria; a persona serve para entrar de novo depois).
 */
export function buildCookieSetDetails(cookie: PersonaCookie, storeId: string | undefined, now = Date.now()): chrome.cookies.SetDetails {
  const isExpired = cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= now;
  return {
    url: getCookieUrl(cookie), name: cookie.name, value: cookie.value, path: cookie.path || '/',
    secure: cookie.secure, httpOnly: cookie.httpOnly,
    // SameSite=None sem Secure o navegador recusa: fica sem atributo (padrão do navegador).
    sameSite: cookie.sameSite === 'no_restriction' && !cookie.secure ? 'unspecified' : cookie.sameSite,
    ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
    ...(cookie.expirationDate !== undefined && !isExpired ? { expirationDate: cookie.expirationDate } : {}),
    ...(storeId ? { storeId } : {}),
  };
}

/** Resumo para a lista: "3 cookies · 5 localStorage · 1 sessionStorage". */
export function getPersonaCounts(persona: Pick<SitePersona, 'cookies' | 'localStorage' | 'sessionStorage'>): {
  cookies: number; localStorage: number; sessionStorage: number;
} {
  return { cookies: persona.cookies.length, localStorage: persona.localStorage.length, sessionStorage: persona.sessionStorage.length };
}

/** Personas da origem, na ordem da lista. */
export function getPersonasForOrigin(personas: SitePersona[], origin: string | undefined): SitePersona[] {
  return origin ? personas.filter((persona) => persona.origin === origin) : [];
}

export function createPersona(name: string, state: PersonaState, now = Date.now()): SitePersona {
  return { id: crypto.randomUUID(), name, ...state, createdAt: now, updatedAt: now };
}

// ───────────────────────────── exportar / importar ─────────────────────────────

export function buildPersonasExport(personas: SitePersona[], now = new Date()): PersonasExportFile {
  return { format: PERSONAS_EXPORT_FORMAT, version: 1, exportedAt: now.toISOString(), personas };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function convertImportedCookie(value: unknown): PersonaCookie | undefined {
  if (!isRecord(value) || !isString(value.name) || !isString(value.value) || !isString(value.domain) || !value.domain.trim()) return undefined;
  const sameSite = SAME_SITE_VALUES.includes(value.sameSite as chrome.cookies.SameSiteStatus)
    ? value.sameSite as chrome.cookies.SameSiteStatus : 'unspecified';
  const expirationDate = typeof value.expirationDate === 'number' && Number.isFinite(value.expirationDate) ? value.expirationDate : undefined;
  return {
    name: value.name, value: value.value, domain: value.domain.trim(), hostOnly: value.hostOnly === true,
    path: isString(value.path) && value.path.startsWith('/') ? value.path : '/',
    secure: value.secure === true, httpOnly: value.httpOnly === true, sameSite,
    ...(expirationDate === undefined ? {} : { expirationDate }),
  };
}

function convertImportedStorageEntries(value: unknown): PersonaStorageEntry[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter((entry): entry is PersonaStorageEntry => isRecord(entry) && isString(entry.key) && isString(entry.value))
    .map((entry) => ({ key: entry.key, value: entry.value }));
  return entries.length === value.length ? entries : undefined;
}

/** Persona importada, campo a campo. Ganha id novo (importar duas vezes não sobrescreve). undefined = inválida. */
export function convertImportedDataToPersona(value: unknown, now = Date.now()): SitePersona | undefined {
  if (!isRecord(value) || !isString(value.name) || !value.name.trim() || !isString(value.origin)) return undefined;
  const origin = getPersonaOrigin(value.origin);
  if (!origin) return undefined;
  if (value.cookies !== undefined && !Array.isArray(value.cookies)) return undefined;
  const rawCookies = (value.cookies as unknown[] | undefined) ?? [];
  const cookies = rawCookies.map(convertImportedCookie);
  if (cookies.some((cookie) => !cookie)) return undefined;
  const localStorage = convertImportedStorageEntries(value.localStorage);
  const sessionStorage = convertImportedStorageEntries(value.sessionStorage);
  if (!localStorage || !sessionStorage) return undefined;
  const createdAt = typeof value.createdAt === 'number' ? value.createdAt : now;
  return {
    id: crypto.randomUUID(), name: value.name.trim(), origin, cookies: cookies as PersonaCookie[], localStorage, sessionStorage,
    createdAt, updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : createdAt,
  };
}

/** Lê o arquivo exportado (ou uma lista solta de personas). `skipped` = itens inválidos deixados de fora. */
export function convertImportedDataToPersonas(data: unknown, now = Date.now()): { personas: SitePersona[]; skipped: number } | undefined {
  const list = Array.isArray(data) ? data : isRecord(data) && data.format === PERSONAS_EXPORT_FORMAT && Array.isArray(data.personas) ? data.personas : undefined;
  if (!list) return undefined;
  const personas = list.map((item) => convertImportedDataToPersona(item, now)).filter((persona): persona is SitePersona => !!persona);
  return { personas, skipped: list.length - personas.length };
}

// ───────────────────────────── storage ─────────────────────────────

export async function getPersonas(): Promise<SitePersona[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.personas);
  return (data[STORAGE_KEYS.personas] as SitePersona[] | undefined) ?? [];
}

const PERSONAS_LOCK = 'webhutt.personas';

/** Lê, altera e grava as personas sob uma trava (painel e popup podem gravar ao mesmo tempo). */
export function updatePersonas(changePersonas: (personas: SitePersona[]) => SitePersona[]): Promise<SitePersona[]> {
  return navigator.locks.request(PERSONAS_LOCK, async () => {
    const next = changePersonas(await getPersonas());
    await chrome.storage.local.set({ [STORAGE_KEYS.personas]: next });
    return next;
  }) as unknown as Promise<SitePersona[]>;
}

export async function savePersona(persona: SitePersona): Promise<void> {
  await updatePersonas((personas) => {
    const index = personas.findIndex((item) => item.id === persona.id);
    return index >= 0 ? personas.map((item, i) => (i === index ? persona : item)) : [...personas, persona];
  });
}

export async function removePersona(personaId: string): Promise<void> {
  await updatePersonas((personas) => personas.filter((persona) => persona.id !== personaId));
}
