import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCachedOptionalPermission, getOptionalPermissionStates, hasOptionalPermission, isRuleUsingScript, removeOptionalPermission,
  requestOptionalPermission, resetOptionalPermissionsForTests, watchOptionalPermissionChanges,
} from '../src/shared/optional-permissions';
import type { Rule } from '../src/shared/types';

type PermissionsListener = (permissions: { permissions?: string[] }) => void;

/** chrome.permissions falso: o conjunto concedido e os ouvintes de onAdded/onRemoved. */
function stubChromePermissions(initiallyGranted: string[] = []) {
  const granted = new Set(initiallyGranted);
  const added: PermissionsListener[] = [];
  const removed: PermissionsListener[] = [];
  const permissions = {
    contains: vi.fn(async ({ permissions: list }: { permissions: string[] }) => list.every((p) => granted.has(p))),
    request: vi.fn(async ({ permissions: list }: { permissions: string[] }) => {
      list.forEach((p) => granted.add(p));
      return true;
    }),
    remove: vi.fn(async ({ permissions: list }: { permissions: string[] }) => {
      list.forEach((p) => granted.delete(p));
      return true;
    }),
    onAdded: { addListener: (listener: PermissionsListener) => added.push(listener) },
    onRemoved: { addListener: (listener: PermissionsListener) => removed.push(listener) },
  };
  vi.stubGlobal('chrome', { permissions });
  return {
    permissions,
    /** Simula a mudança feita fora deste contexto (outra aba, chrome://extensions). */
    fireAdded: (list: string[]) => { list.forEach((p) => granted.add(p)); added.forEach((l) => l({ permissions: list })); },
    fireRemoved: (list: string[]) => { list.forEach((p) => granted.delete(p)); removed.forEach((l) => l({ permissions: list })); },
  };
}

describe('permissões opcionais', () => {
  beforeEach(() => resetOptionalPermissionsForTests());
  afterEach(() => vi.unstubAllGlobals());

  it('lê do navegador uma vez e depois usa o cache', async () => {
    const fake = stubChromePermissions(['offscreen']);
    expect(getCachedOptionalPermission('offscreen')).toBeUndefined();
    expect(await hasOptionalPermission('offscreen')).toBe(true);
    expect(await hasOptionalPermission('offscreen')).toBe(true);
    expect(fake.permissions.contains).toHaveBeenCalledTimes(1);
    expect(getCachedOptionalPermission('offscreen')).toBe(true);
    expect(await getOptionalPermissionStates()).toEqual({ offscreen: true, userScripts: false, cookies: false, webRequestAuthProvider: false, alarms: false, notifications: false });
  });

  it('senha do proxy: pede, confere e revoga webRequest junto com webRequestAuthProvider', async () => {
    const fake = stubChromePermissions(['webRequestAuthProvider']);
    // Só uma das duas concedida: não conta como concedida.
    expect(await hasOptionalPermission('webRequestAuthProvider')).toBe(false);
    expect(fake.permissions.contains).toHaveBeenCalledWith({ permissions: ['webRequest', 'webRequestAuthProvider'] });
    expect(await requestOptionalPermission('webRequestAuthProvider')).toBe(true);
    expect(fake.permissions.request).toHaveBeenCalledWith({ permissions: ['webRequest', 'webRequestAuthProvider'] });
    expect(await removeOptionalPermission('webRequestAuthProvider')).toBe(true);
    expect(fake.permissions.remove).toHaveBeenCalledWith({ permissions: ['webRequest', 'webRequestAuthProvider'] });
  });

  it('a leitura inicial não conta como mudança para os ouvintes', async () => {
    stubChromePermissions(['userScripts']);
    const changes = vi.fn();
    watchOptionalPermissionChanges(changes);
    await getOptionalPermissionStates();
    expect(changes).not.toHaveBeenCalled();
  });

  it('onAdded/onRemoved atualizam o cache e avisam (só permissões opcionais conhecidas)', async () => {
    const fake = stubChromePermissions();
    const changes = vi.fn();
    watchOptionalPermissionChanges(changes);
    expect(await hasOptionalPermission('userScripts')).toBe(false);
    fake.fireAdded(['userScripts', 'tabs']);
    expect(await hasOptionalPermission('userScripts')).toBe(true);
    expect(changes).toHaveBeenCalledWith({ permission: 'userScripts', isGranted: true });
    fake.fireRemoved(['userScripts']);
    expect(await hasOptionalPermission('userScripts')).toBe(false);
    expect(changes).toHaveBeenLastCalledWith({ permission: 'userScripts', isGranted: false });
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('pedir: concedida grava no cache; recusada ou com erro resolve false', async () => {
    const fake = stubChromePermissions();
    await hasOptionalPermission('offscreen');
    expect(await requestOptionalPermission('offscreen')).toBe(true);
    expect(getCachedOptionalPermission('offscreen')).toBe(true);
    fake.permissions.request.mockResolvedValueOnce(false);
    expect(await requestOptionalPermission('userScripts')).toBe(false);
    fake.permissions.request.mockRejectedValueOnce(new Error('sem gesto'));
    expect(await requestOptionalPermission('userScripts')).toBe(false);
    fake.permissions.request.mockImplementationOnce(() => { throw new Error('síncrono'); });
    expect(await requestOptionalPermission('userScripts')).toBe(false);
  });

  it('revogar tira do cache e avisa uma vez (o onRemoved que chega depois não repete)', async () => {
    const fake = stubChromePermissions(['offscreen']);
    const changes = vi.fn();
    watchOptionalPermissionChanges(changes);
    await hasOptionalPermission('offscreen');
    expect(await removeOptionalPermission('offscreen')).toBe(true);
    fake.fireRemoved(['offscreen']);
    expect(getCachedOptionalPermission('offscreen')).toBe(false);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('parar de ouvir', async () => {
    const fake = stubChromePermissions();
    const changes = vi.fn();
    const stop = watchOptionalPermissionChanges(changes);
    stop();
    fake.fireAdded(['offscreen']);
    expect(changes).not.toHaveBeenCalled();
  });

  it('sem chrome.permissions (erro do navegador): trata como sem permissão', async () => {
    vi.stubGlobal('chrome', { permissions: { contains: () => Promise.reject(new Error('x')) } });
    expect(await hasOptionalPermission('offscreen')).toBe(false);
  });

  it('isRuleUsingScript: body da resposta ou passo da sequência', () => {
    const base = { response: { headers: [], body: { type: 'none' } } } as unknown as Pick<Rule, 'response' | 'sequence'>;
    expect(isRuleUsingScript(base)).toBe(false);
    expect(isRuleUsingScript({ ...base, response: { headers: [], body: { type: 'script', code: 'return 1' } } } as typeof base)).toBe(true);
    expect(isRuleUsingScript({
      ...base, sequence: { steps: [{ body: { type: 'none' } }, { body: { type: 'script', code: 'return 1' } }] },
    } as unknown as typeof base)).toBe(true);
  });
});
