import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_SYNC_QUOTA, SYNC_DATA_PREFIX, SYNC_TOMBSTONE_MAX_AGE_MS, canWriteBrowserSync, decodeSyncText, encodeSyncText,
  getBrowserSyncConflictWinner, getSyncDataKey, getSyncItemBytes, getSyncMetaKey, getSyncMetas, planBrowserSyncWrite, type BrowserSyncMeta,
} from '../src/shared/browser-sync';
import { runBrowserSync } from '../src/shared/browser-sync-engine';
import { STORAGE_KEYS } from '../src/shared/storage';
import type { Rule, RuleGroup } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: crypto.randomUUID(), name: 'regra', enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '/api/data', matchType: 'contains', methods: [] }, mode: 'mock',
    response: { status: 200, headers: [], body: { type: 'replace', content: '{"ok":true}' } }, delayMs: 0, createdAt: 1, updatedAt: 2,
    ...partial,
  };
}

function makeGroup(partial: Partial<RuleGroup> = {}): RuleGroup {
  return { id: crypto.randomUUID(), name: 'Grupo', enabled: true, collapsed: false, createdAt: 10, ...partial };
}

/** Texto difícil de comprimir (aleatório), para testar pedaços e cota. */
function makeRandomText(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
}

describe('pedaços e compressão', () => {
  it('ida e volta com gzip; cada item cabe nos 8 KB (chave + JSON do valor)', async () => {
    const text = JSON.stringify({ rules: Array.from({ length: 300 }, (_, i) => ({ name: `regra ${i}`, url: '/api/item' })) });
    const encoded = await encodeSyncText('group:abc', text);
    expect(encoded.encoding).toBe('gzip');
    const items = Object.fromEntries(encoded.chunks.map((chunk, i) => [getSyncDataKey('group:abc', i), chunk]));
    for (const [key, value] of Object.entries(items)) expect(getSyncItemBytes(key, value)).toBeLessThanOrEqual(BROWSER_SYNC_QUOTA.itemBytes);
    const meta: BrowserSyncMeta = { hash: 'h', updatedAt: 1, chunks: encoded.chunks.length, encoding: encoded.encoding };
    expect(await decodeSyncText(meta, 'group:abc', items)).toBe(text);
  });

  it('texto grande e aleatório vira vários pedaços (sem compressão quando ela não ajuda)', async () => {
    const text = makeRandomText(20_000);
    const encoded = await encodeSyncText('ungrouped', text);
    expect(encoded.chunks.length).toBeGreaterThan(2);
    const items = Object.fromEntries(encoded.chunks.map((chunk, i) => [getSyncDataKey('ungrouped', i), chunk]));
    const meta: BrowserSyncMeta = { hash: 'h', updatedAt: 1, chunks: encoded.chunks.length, encoding: encoded.encoding };
    expect(await decodeSyncText(meta, 'ungrouped', items)).toBe(text);
  });

  it('pedaço faltando ou corrompido: undefined (nunca vira "vazio")', async () => {
    const encoded = await encodeSyncText('ungrouped', makeRandomText(20_000));
    const meta: BrowserSyncMeta = { hash: 'h', updatedAt: 1, chunks: encoded.chunks.length, encoding: encoded.encoding };
    const items = Object.fromEntries(encoded.chunks.map((chunk, i) => [getSyncDataKey('ungrouped', i), chunk]));
    expect(await decodeSyncText(meta, 'ungrouped', { ...items, [getSyncDataKey('ungrouped', 0)]: '!!não é base64!!' })).toBeUndefined();
    delete items[getSyncDataKey('ungrouped', 1)];
    expect(await decodeSyncText(meta, 'ungrouped', items)).toBeUndefined();
  });

  it('meta inválida é ignorada', () => {
    const metas = getSyncMetas({
      [getSyncMetaKey('a')]: { hash: 'x', updatedAt: 1, chunks: 1, encoding: 'gzip' },
      [getSyncMetaKey('b')]: { hash: 'x', updatedAt: 'ontem', chunks: 1, encoding: 'gzip' },
      [getSyncMetaKey('c')]: { hash: 'x', updatedAt: 1, chunks: 0, encoding: 'gzip' },
      [getSyncMetaKey('d')]: { deleted: true, updatedAt: 5 },
    });
    expect([...metas.keys()]).toEqual(['a', 'd']);
  });
});

describe('plano de escrita e cotas', () => {
  it('apaga pedaços que sobraram e lápides velhas; mantém o resto', () => {
    const now = SYNC_TOMBSTONE_MAX_AGE_MS + 10_000;
    const current = {
      [getSyncMetaKey('a')]: { hash: 'old', updatedAt: 1, chunks: 3, encoding: 'plain' },
      [getSyncDataKey('a', 0)]: 'x', [getSyncDataKey('a', 1)]: 'y', [getSyncDataKey('a', 2)]: 'z',
      [getSyncMetaKey('velha')]: { deleted: true, updatedAt: 1 },
      [getSyncDataKey('orfa', 0)]: 'w',
      'outra.extensao': 'fica',
    };
    const plan = planBrowserSyncWrite(current, [{ entityKey: 'a', hash: 'new', updatedAt: now, encoded: { encoding: 'plain', chunks: ['n'] } }], now);
    expect(plan.isOverQuota).toBe(false);
    expect(plan.set[getSyncMetaKey('a')]).toMatchObject({ hash: 'new', chunks: 1 });
    expect(plan.remove).toEqual([getSyncDataKey('a', 1), getSyncDataKey('a', 2), getSyncMetaKey('velha'), getSyncDataKey('orfa', 0)].sort());
  });

  it('lápide: meta com deleted e os pedaços saem', () => {
    const current = { [getSyncMetaKey('g')]: { hash: 'h', updatedAt: 1, chunks: 1, encoding: 'plain' }, [getSyncDataKey('g', 0)]: 'x' };
    const plan = planBrowserSyncWrite(current, [{ entityKey: 'g', updatedAt: 5 }], 5);
    expect(plan.set).toEqual({ [getSyncMetaKey('g')]: { deleted: true, updatedAt: 5 } });
    expect(plan.remove).toEqual([getSyncDataKey('g', 0)]);
  });

  it('passou de ~100 KB: não cabe (isOverQuota) e diz quanto ficaria', () => {
    const chunks = Array.from({ length: 14 }, () => 'a'.repeat(7_900));
    const plan = planBrowserSyncWrite({}, [{ entityKey: 'ungrouped', hash: 'h', updatedAt: 1, encoded: { encoding: 'plain', chunks } }], 1);
    expect(plan.isOverQuota).toBe(true);
    expect(plan.totalBytes).toBeGreaterThan(100_000);
  });

  it('limite de escritas por minuto e por hora', () => {
    const now = 10_000_000;
    expect(canWriteBrowserSync([], now)).toBe(true);
    expect(canWriteBrowserSync(Array.from({ length: 60 }, (_, i) => now - i * 100), now)).toBe(false);
    expect(canWriteBrowserSync(Array.from({ length: 900 }, (_, i) => now - 61_000 - i * 1000), now)).toBe(false);
    expect(canWriteBrowserSync(Array.from({ length: 50 }, (_, i) => now - 61_000 - i * 1000), now)).toBe(true);
  });

  it('conflito: vence a alteração mais recente; empate decide igual nos dois lados', () => {
    expect(getBrowserSyncConflictWinner({ hash: 'a', updatedAt: 2 }, { hash: 'b', updatedAt: 1 })).toBe('local');
    expect(getBrowserSyncConflictWinner({ hash: 'a', updatedAt: 1 }, { hash: 'b', updatedAt: 2 })).toBe('remote');
    expect(getBrowserSyncConflictWinner({ hash: 'a', updatedAt: 1 }, { hash: 'b', updatedAt: 1 })).toBe('remote');
    expect(getBrowserSyncConflictWinner({ hash: 'b', updatedAt: 1 }, { hash: 'a', updatedAt: 1 })).toBe('local');
  });
});

// ───────────── rodada completa com um chrome.storage.sync simulado (dois computadores) ─────────────

type Store = Record<string, unknown>;

function pickItems(store: Store, keys: string | string[] | null | undefined): Store {
  if (keys === null || keys === undefined) return structuredClone(store);
  const list = Array.isArray(keys) ? keys : [keys];
  return structuredClone(Object.fromEntries(list.filter((key) => key in store).map((key) => [key, store[key]])));
}

function createArea(store: () => Store) {
  return {
    get: vi.fn(async (keys?: string | string[] | null) => pickItems(store(), keys)),
    set: vi.fn(async (items: Store) => { Object.assign(store(), structuredClone(items)); }),
    remove: vi.fn(async (keys: string | string[]) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete store()[key]; }),
    getBytesInUse: vi.fn(async () => Object.entries(store()).reduce((total, [key, value]) => total + getSyncItemBytes(key, value), 0)),
  };
}

describe('rodada de sincronização (dois computadores, um sync)', () => {
  let syncStore: Store;
  let computerA: Store;
  let computerB: Store;
  let current: Store;
  const onComputer = (store: Store) => { current = store; };
  const getLocal = <T>(key: string) => current[key] as T;

  beforeEach(() => {
    syncStore = {};
    computerA = { [STORAGE_KEYS.browserSyncSettings]: { enabled: true } };
    computerB = { [STORAGE_KEYS.browserSyncSettings]: { enabled: true } };
    current = computerA;
    vi.stubGlobal('chrome', { storage: { local: createArea(() => current), sync: createArea(() => syncStore) } });
  });

  it('A publica; B recebe regras, grupo e ambiente; segredo e cURL não viajam', async () => {
    const group = makeGroup({ name: 'Pix', variables: [{ name: 'token', value: 'segredo' }] });
    computerA[STORAGE_KEYS.groups] = [group];
    computerA[STORAGE_KEYS.rules] = [makeRule({ name: 'pix', groupId: group.id, curl: { url: 'u', method: 'GET', headers: [{ name: 'Cookie', value: 'sid=9' }] } })];
    computerA[STORAGE_KEYS.environments] = [{ id: 'dev', name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://dev' }] }];
    expect((await runBrowserSync()).state).toBe('synced');
    expect(JSON.stringify(syncStore)).not.toContain('segredo');

    onComputer(computerB);
    const status = await runBrowserSync();
    expect(status.state).toBe('synced');
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules).map((r) => [r.name, r.groupId, r.curl])).toEqual([['pix', group.id, undefined]]);
    expect(getLocal<RuleGroup[]>(STORAGE_KEYS.groups)[0]).toMatchObject({ id: group.id, name: 'Pix' });
    expect(getLocal<RuleGroup[]>(STORAGE_KEYS.groups)[0].variables).toBeUndefined();
    expect(getLocal<unknown[]>(STORAGE_KEYS.environments)).toHaveLength(1);
    expect(status.bytesInUse).toBeGreaterThan(0);

    // Sem mudança: a próxima rodada não grava nada.
    const writes = (chrome.storage.sync.set as ReturnType<typeof vi.fn>).mock.calls.length;
    await runBrowserSync();
    expect((chrome.storage.sync.set as ReturnType<typeof vi.fn>).mock.calls.length).toBe(writes);
  });

  it('primeira vez nos dois: junta as regras sem grupo (ninguém apaga as do outro)', async () => {
    computerA[STORAGE_KEYS.rules] = [makeRule({ name: 'de A' })];
    await runBrowserSync();
    onComputer(computerB);
    computerB[STORAGE_KEYS.rules] = [makeRule({ name: 'de B' })];
    await runBrowserSync();
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules).map((r) => r.name).sort()).toEqual(['de A', 'de B']);
    onComputer(computerA);
    await runBrowserSync();
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules).map((r) => r.name).sort()).toEqual(['de A', 'de B']);
  });

  it('conflito no mesmo grupo: vence a alteração mais recente', async () => {
    const group = makeGroup();
    const rule = makeRule({ id: 'r', name: 'original', groupId: group.id });
    computerA[STORAGE_KEYS.groups] = [group];
    computerA[STORAGE_KEYS.rules] = [rule];
    await runBrowserSync();
    onComputer(computerB);
    await runBrowserSync();

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      onComputer(computerA);
      computerA[STORAGE_KEYS.rules] = [{ ...rule, name: 'mudou em A' }];
      await runBrowserSync();
      // B mudou depois (mais recente), sem ter visto a de A.
      vi.setSystemTime(2_000_000);
      onComputer(computerB);
      computerB[STORAGE_KEYS.rules] = [{ ...rule, name: 'mudou em B' }];
      await runBrowserSync();
      expect(getLocal<Rule[]>(STORAGE_KEYS.rules)[0].name).toBe('mudou em B');
      onComputer(computerA);
      await runBrowserSync();
      expect(getLocal<Rule[]>(STORAGE_KEYS.rules)[0].name).toBe('mudou em B');
    } finally {
      vi.useRealTimers();
    }
  });

  it('grupo apagado em A some em B (lápide); B não apaga o que mudou depois', async () => {
    const group = makeGroup();
    computerA[STORAGE_KEYS.groups] = [group];
    computerA[STORAGE_KEYS.rules] = [makeRule({ groupId: group.id })];
    await runBrowserSync();
    onComputer(computerB);
    await runBrowserSync();
    onComputer(computerA);
    computerA[STORAGE_KEYS.groups] = [];
    computerA[STORAGE_KEYS.rules] = [];
    await runBrowserSync();
    expect(syncStore[getSyncMetaKey(`group:${group.id}`)]).toMatchObject({ deleted: true });
    onComputer(computerB);
    await runBrowserSync();
    expect(getLocal<RuleGroup[]>(STORAGE_KEYS.groups)).toEqual([]);
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules)).toEqual([]);
  });

  it('sync vazio ou corrompido nunca apaga dados locais', async () => {
    const group = makeGroup();
    computerA[STORAGE_KEYS.groups] = [group];
    computerA[STORAGE_KEYS.rules] = [makeRule({ groupId: group.id }), makeRule({ name: 'solta' })];
    await runBrowserSync();
    // Corrompe um pedaço e apaga a meta de outro.
    const dataKey = Object.keys(syncStore).find((key) => key.startsWith(`${SYNC_DATA_PREFIX}group:`)) as string;
    syncStore[dataKey] = 'não é base64 de gzip!';
    (syncStore[getSyncMetaKey(`group:${group.id}`)] as BrowserSyncMeta).hash = 'outro';
    delete syncStore[getSyncMetaKey('ungrouped')];
    const status = await runBrowserSync();
    expect(status.state).toBe('pending');
    expect(status.unreadableCount).toBe(1);
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules)).toHaveLength(2);
    expect(getLocal<RuleGroup[]>(STORAGE_KEYS.groups)).toHaveLength(1);
    // O "sem grupo" que sumiu do sync volta a ser publicado.
    expect(syncStore[getSyncMetaKey('ungrouped')]).toBeDefined();

    // Sync zerado (ex.: apagado à mão): publica tudo de novo, sem apagar nada aqui.
    for (const key of Object.keys(syncStore)) delete syncStore[key];
    expect((await runBrowserSync()).state).toBe('synced');
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules)).toHaveLength(2);
    expect(Object.keys(syncStore).length).toBeGreaterThan(0);
  });

  it('não cabe na cota: nada é gravado, estado "quota" com o uso; os dados locais ficam', async () => {
    computerA[STORAGE_KEYS.rules] = Array.from({ length: 4 }, (_, i) => makeRule({
      name: `grande ${i}`, response: { headers: [], body: { type: 'replace', content: makeRandomText(40_000) } },
    }));
    const status = await runBrowserSync();
    expect(status.state).toBe('quota');
    expect(status.bytesInUse).toBeGreaterThan(BROWSER_SYNC_QUOTA.totalBytes);
    expect(Object.keys(syncStore)).toEqual([]);
    expect(getLocal<Rule[]>(STORAGE_KEYS.rules)).toHaveLength(4);
  });

  it('desligado: não lê nem grava o sync', async () => {
    computerA[STORAGE_KEYS.browserSyncSettings] = { enabled: false };
    computerA[STORAGE_KEYS.rules] = [makeRule()];
    expect((await runBrowserSync()).state).toBe('off');
    expect(syncStore).toEqual({});
  });
});
