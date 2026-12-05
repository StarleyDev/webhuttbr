import { describe, expect, it } from 'vitest';
import {
  type PersonaCookie, type SitePersona, buildCookieSetDetails, buildPersonasExport, convertBrowserCookieToPersonaCookie,
  convertImportedDataToPersonas, createPersona, getCookieUrl, getPersonaOrigin, getPersonasForOrigin, isCookieSentToHost,
} from '../src/shared/personas';

const sessionCookie: PersonaCookie = {
  name: 'sid', value: 's%3Aabc.def', domain: 'app.exemplo.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'lax',
};
const parentCookie: PersonaCookie = {
  name: 'tenant', value: '42', domain: '.exemplo.com', hostOnly: false, path: '/app', secure: false, httpOnly: false, sameSite: 'unspecified',
  expirationDate: 4102444800,
};

function makePersona(partial: Partial<SitePersona> = {}): SitePersona {
  const persona = createPersona('admin', {
    origin: 'https://app.exemplo.com', cookies: [sessionCookie, parentCookie],
    localStorage: [{ key: 'token', value: 'eyJhbGciOi' }, { key: 'cart', value: '{"items":[1,2]}' }],
    sessionStorage: [{ key: 'step', value: '2' }],
  }, 1000);
  return { ...persona, ...partial };
}

describe('origem e cookies do site', () => {
  it('origem só de http(s)', () => {
    expect(getPersonaOrigin('https://app.exemplo.com:8443/x?y=1')).toBe('https://app.exemplo.com:8443');
    expect(getPersonaOrigin('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000');
    expect(getPersonaOrigin('chrome://extensions')).toBeUndefined();
    expect(getPersonaOrigin(undefined)).toBeUndefined();
  });

  it('cookie de host exato, de domínio pai e de outro site', () => {
    expect(isCookieSentToHost(sessionCookie, 'app.exemplo.com')).toBe(true);
    expect(isCookieSentToHost(sessionCookie, 'sub.app.exemplo.com')).toBe(false);
    expect(isCookieSentToHost(parentCookie, 'app.exemplo.com')).toBe(true);
    expect(isCookieSentToHost(parentCookie, 'exemplo.com')).toBe(true);
    expect(isCookieSentToHost(parentCookie, 'outroexemplo.com')).toBe(false);
    expect(isCookieSentToHost({ domain: 'outro.com', hostOnly: false }, 'app.exemplo.com')).toBe(false);
  });

  it('cookie do navegador vira cookie da persona (sessão sem data)', () => {
    const browserCookie = {
      ...sessionCookie, session: true, storeId: '0', expirationDate: undefined,
    } as chrome.cookies.Cookie;
    expect(convertBrowserCookieToPersonaCookie(browserCookie)).toEqual(sessionCookie);
    const persistent = { ...parentCookie, session: false, storeId: '0' } as chrome.cookies.Cookie;
    expect(convertBrowserCookieToPersonaCookie(persistent).expirationDate).toBe(4102444800);
  });

  it('pedido do chrome.cookies.set: host-only sem domain, pai com domain, vencido vira sessão', () => {
    expect(getCookieUrl(sessionCookie)).toBe('https://app.exemplo.com/');
    expect(getCookieUrl(parentCookie)).toBe('http://exemplo.com/app');
    expect(buildCookieSetDetails(sessionCookie, undefined)).toEqual({
      url: 'https://app.exemplo.com/', name: 'sid', value: 's%3Aabc.def', path: '/', secure: true, httpOnly: true, sameSite: 'lax',
    });
    expect(buildCookieSetDetails(parentCookie, '1', 0)).toMatchObject({ domain: '.exemplo.com', expirationDate: 4102444800, storeId: '1' });
    expect(buildCookieSetDetails({ ...parentCookie, expirationDate: 10 }, undefined, 20_000).expirationDate).toBeUndefined();
    expect(buildCookieSetDetails({ ...parentCookie, sameSite: 'no_restriction' }, undefined).sameSite).toBe('unspecified');
  });
});

describe('serialização (exportar e importar)', () => {
  it('exporta e importa de volta o mesmo conteúdo, com id novo', () => {
    const persona = makePersona();
    const file = JSON.parse(JSON.stringify(buildPersonasExport([persona], new Date('2026-12-04T10:00:00Z'))));
    expect(file).toMatchObject({ format: 'webhuttbr-personas', version: 1, exportedAt: '2026-12-04T10:00:00.000Z' });
    const imported = convertImportedDataToPersonas(file)!;
    expect(imported.skipped).toBe(0);
    expect(imported.personas).toHaveLength(1);
    const [copy] = imported.personas;
    expect(copy.id).not.toBe(persona.id);
    expect({ ...copy, id: persona.id }).toEqual(persona);
  });

  it('descarta itens inválidos campo a campo e normaliza o resto', () => {
    const imported = convertImportedDataToPersonas([
      { name: 'ok', origin: 'https://app.exemplo.com/qualquer/caminho', cookies: [{ name: 'a', value: '1', domain: 'app.exemplo.com', sameSite: 'xpto' }] },
      { name: '', origin: 'https://app.exemplo.com' },
      { name: 'sem origem', origin: 'ftp://x' },
      { name: 'cookie ruim', origin: 'https://x.com', cookies: [{ name: 'a' }] },
      { name: 'storage ruim', origin: 'https://x.com', localStorage: [{ key: 1, value: 'x' }] },
      'texto',
    ], 5)!;
    expect(imported.skipped).toBe(5);
    expect(imported.personas[0]).toMatchObject({
      name: 'ok', origin: 'https://app.exemplo.com', localStorage: [], sessionStorage: [], createdAt: 5,
      cookies: [{ name: 'a', value: '1', domain: 'app.exemplo.com', hostOnly: false, path: '/', secure: false, httpOnly: false, sameSite: 'unspecified' }],
    });
  });

  it('arquivo de outro formato é recusado', () => {
    expect(convertImportedDataToPersonas({ format: 'outro', personas: [] })).toBeUndefined();
    expect(convertImportedDataToPersonas(null)).toBeUndefined();
  });

  it('lista só as personas da origem da aba', () => {
    const personas = [makePersona(), makePersona({ origin: 'http://localhost:3000', name: 'local' })];
    expect(getPersonasForOrigin(personas, 'http://localhost:3000').map((persona) => persona.name)).toEqual(['local']);
    expect(getPersonasForOrigin(personas, undefined)).toEqual([]);
  });
});
