import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HitLogEntry } from '../src/shared/types';

/** chrome.storage.session e chrome.action de mentira, contando as gravações do log. */
function stubChrome(): { store: Record<string, unknown>; writes: () => number } {
  const store: Record<string, unknown> = {};
  let writes = 0;
  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (items: Record<string, unknown>) => {
          writes++;
          Object.assign(store, structuredClone(items));
        },
      },
    },
    action: { setBadgeText: async () => undefined },
  });
  return { store, writes: () => writes };
}

function makeHit(index: number): HitLogEntry {
  return { at: index, tabId: 1, ruleId: `r${index % 3}`, ruleName: 'regra', engine: 'cdp', method: 'GET', url: `https://x.com/${index}`, status: 200 };
}

describe('saveRuleHit: gravação do log em lotes', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('poucos acertos são gravados na hora, um a um', async () => {
    const { store, writes } = stubChrome();
    const { saveRuleHit } = await import('../src/background/hit-log');
    for (let i = 0; i < 5; i++) {
      saveRuleHit(makeHit(i));
      await vi.advanceTimersByTimeAsync(0);
      expect((store['webhutt.hitLog'] as HitLogEntry[]).map((hit) => hit.at)).toEqual(Array.from({ length: i + 1 }, (_, n) => n));
    }
    expect(writes()).toBe(5);
  });

  it('numa rajada, todas as entradas chegam ao log, na ordem, com menos gravações', async () => {
    const { store, writes } = stubChrome();
    const { saveRuleHit } = await import('../src/background/hit-log');
    for (let i = 0; i < 1000; i++) {
      saveRuleHit(makeHit(i));
      await vi.advanceTimersByTimeAsync(2); // uma requisição a cada 2 ms
    }
    await vi.advanceTimersByTimeAsync(2000);
    const log = store['webhutt.hitLog'] as HitLogEntry[];
    // O log guarda as 300 mais recentes, como antes.
    expect(log.map((hit) => hit.at)).toEqual(Array.from({ length: 300 }, (_, n) => 700 + n));
    expect(writes()).toBeLessThan(40);
  });
});
