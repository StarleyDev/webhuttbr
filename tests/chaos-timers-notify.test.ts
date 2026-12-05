import { describe, expect, it } from 'vitest';
import {
  buildAssertionNotificationId, parseAssertionNotificationId, registerAssertionFailure, takeDueGroupedAssertionFailures,
  clampAssertionNotifyInterval, type AssertionNotifyState,
} from '../src/shared/assertion-notify';
import {
  createEmptyAutoDisableTimers, formatAutoDisableRemaining, getAutoDisableExpiry, getExpiredAutoDisableTargets, getNextAutoDisableExpiry,
  parseAutoDisableMinutes, removeStaleAutoDisableTimers, sanitizeAutoDisableTimers, setAutoDisableExpiry,
} from '../src/shared/auto-disable';
import {
  createDefaultChaosConfig, getChaosConfigError, getChaosForEngineOnTab, isChaosTargetingTab, sanitizeChaosConfig, addHitToChaosStats, createEmptyChaosStats,
} from '../src/shared/chaos';
import {
  type ChaosSettings, buildChaosRule, createChaosPicker, createSeededRandom, getChaosKindFromRuleId, hashChaosSeed, isChaosRuleId,
  isUrlExceptedFromChaos, pickChaosOverMatchedRule, rollChaosOutcome,
} from '../src/shared/chaos-roll';
import { buildMapRemoteRules } from '../src/shared/map-remote';
import { applyBodyAction } from '../src/shared/body-transform';
import { buildPageRulesPayload } from '../src/shared/page-rules';
import { DEFAULT_LISTEN_STATE } from '../src/shared/storage';

const settings = (partial: Partial<ChaosSettings> = {}): ChaosSettings => ({
  failurePercent: 20, serverErrorPercent: 20, tooManyRequestsPercent: 10, truncatePercent: 10, delayPercent: 30,
  delayMinMs: 100, delayMaxMs: 500, seed: 'bug-123', exceptions: ['/auth'], ...partial,
});

describe('modo caos: sorteio', () => {
  it('gerador com semente repete a sequência; sementes diferentes, outra', () => {
    const a = createSeededRandom(hashChaosSeed('x'));
    const b = createSeededRandom(hashChaosSeed('x'));
    const c = createSeededRandom(hashChaosSeed('y'));
    const seqA = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(seqA);
    expect([c(), c(), c()]).not.toEqual(seqA);
    expect(seqA.every((n) => n >= 0 && n < 1)).toBe(true);
  });

  it('mesma semente e mesma sequência de chamadas = mesmas falhas (mesmo com outra ordem entre URLs)', () => {
    const urls = Array.from({ length: 40 }, (_, i) => `https://api.test/items/${i % 7}`);
    const describe = (rule: ReturnType<ReturnType<typeof createChaosPicker>>) => (rule ? `${rule.id}:${rule.response.status ?? ''}:${rule.delayMs}` : '-');
    const first = createChaosPicker(settings(), 'page');
    const second = createChaosPicker(settings(), 'page');
    const runA = urls.map((url) => describe(first('GET', url)));
    const runB = urls.map((url) => describe(second('GET', url)));
    expect(runB).toEqual(runA);
    // Outra ordem entre URLs diferentes: cada (URL, ocorrência) dá o mesmo resultado.
    const third = createChaosPicker(settings(), 'page');
    const reversedByUrl = new Map<string, string[]>();
    for (const url of [...urls].sort()) reversedByUrl.set(url, [...(reversedByUrl.get(url) ?? []), describe(third('GET', url))]);
    const expectedByUrl = new Map<string, string[]>();
    urls.forEach((url, index) => expectedByUrl.set(url, [...(expectedByUrl.get(url) ?? []), runA[index]]));
    expect(reversedByUrl).toEqual(expectedByUrl);
    // Só caminho+query entram na semente: outro host/porta, mesmo resultado.
    const otherHost = createChaosPicker(settings(), 'cdp');
    expect(urls.map((url) => describe(otherHost('GET', url.replace('https://api.test', 'http://localhost:4000'))))).toEqual(runA.map((text) => text));
    // Outra semente muda o resultado.
    const other = createChaosPicker(settings({ seed: 'outra' }), 'page');
    expect(urls.map((url) => describe(other('GET', url)))).not.toEqual(runA);
  });

  it('faixas exclusivas respeitam os %: 100% de falha sempre falha; 0% nunca', () => {
    const always = settings({ failurePercent: 100, serverErrorPercent: 0, tooManyRequestsPercent: 0, truncatePercent: 0, delayPercent: 0 });
    const never = settings({ failurePercent: 0, serverErrorPercent: 0, tooManyRequestsPercent: 0, truncatePercent: 0, delayPercent: 0 });
    for (let i = 0; i < 50; i++) {
      expect(rollChaosOutcome(always, Math.random)?.kind).toBe('failure');
      expect(rollChaosOutcome(never, Math.random)).toBeUndefined();
    }
  });

  it('distribuição aproximada com muitas chamadas (semente fixa)', () => {
    const random = createSeededRandom(42);
    const counts: Record<string, number> = {};
    for (let i = 0; i < 10_000; i++) {
      const kind = rollChaosOutcome(settings({ delayPercent: 0 }), random)?.kind ?? 'none';
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    expect(counts.failure / 10_000).toBeCloseTo(0.2, 1);
    expect(counts.serverError / 10_000).toBeCloseTo(0.2, 1);
    expect(counts.tooManyRequests / 10_000).toBeCloseTo(0.1, 1);
    expect(counts.none / 10_000).toBeCloseTo(0.4, 1);
  });

  it('atraso fica dentro da faixa; 5xx sorteia entre 500/502/503/504', () => {
    const random = createSeededRandom(7);
    for (let i = 0; i < 300; i++) {
      const outcome = rollChaosOutcome(settings({ delayPercent: 100, failurePercent: 0, serverErrorPercent: 100, tooManyRequestsPercent: 0, truncatePercent: 0 }), random)!;
      expect(outcome.delayMs).toBeGreaterThanOrEqual(100);
      expect(outcome.delayMs).toBeLessThanOrEqual(500);
      expect([500, 502, 503, 504]).toContain(outcome.status);
    }
  });

  it('exceções: texto contido e curinga', () => {
    expect(isUrlExceptedFromChaos('https://x.test/auth/login', ['/auth'])).toBe(true);
    expect(isUrlExceptedFromChaos('https://x.test/api/oauth/token', ['*/oauth/*'])).toBe(true);
    expect(isUrlExceptedFromChaos('https://x.test/api/users', ['/auth', '*/oauth/*', ' '])).toBe(false);
    const picker = createChaosPicker(settings({ failurePercent: 100, serverErrorPercent: 0, tooManyRequestsPercent: 0, truncatePercent: 0 }), 'page');
    expect(picker('GET', 'https://x.test/auth/me')).toBeUndefined();
    expect(picker('GET', 'https://x.test/api/me')?.mode).toBe('fail');
  });

  it('regra temporária: falha, mock 5xx/429, truncada (corta o fim) e só atraso', () => {
    expect(buildChaosRule({ kind: 'failure', delayMs: 0 }, 'page')).toMatchObject({ mode: 'fail', failureReason: 'failed' });
    const serverError = buildChaosRule({ kind: 'serverError', status: 503, delayMs: 10 }, 'cdp');
    expect(serverError).toMatchObject({ mode: 'mock', engine: 'cdp', delayMs: 10, response: { status: 503 } });
    const tooMany = buildChaosRule({ kind: 'tooManyRequests', status: 429, delayMs: 0 }, 'page');
    expect(tooMany.response.headers.some((h) => h.name === 'Retry-After')).toBe(true);
    const truncated = buildChaosRule({ kind: 'truncate', truncateChars: 5, delayMs: 0 }, 'page');
    expect(applyBodyAction('{"user":{"name":"Ana"}}', truncated.response.body)).toBe('{"user":{"name":"A');
    const delayOnly = buildChaosRule({ kind: 'delay', delayMs: 300 }, 'page');
    expect(delayOnly).toMatchObject({ mode: 'modify', delayMs: 300 });
    expect(delayOnly.response.headers[0].name).toBe('X-WebHuttBr-Chaos');
    expect(isChaosRuleId(delayOnly.id)).toBe(true);
    expect(getChaosKindFromRuleId(serverError.id)).toBe('serverError');
    expect(getChaosKindFromRuleId('regra-comum')).toBeUndefined();
  });
});

describe('modo caos × regras e Map Remote', () => {
  const mapRemote = buildMapRemoteRules([{ id: 'm1', enabled: true, engine: 'page', source: 'api.prod.test', target: 'api.staging.test' } as never])[0];
  const userRule = { id: 'regra-do-usuario', request: undefined };
  const failure = buildChaosRule({ kind: 'failure', delayMs: 0 }, 'page');
  const delay = buildChaosRule({ kind: 'delay', delayMs: 200 }, 'page');

  it('regra do usuário vence: o caos nem sorteia', () => {
    let isPicked = false;
    expect(pickChaosOverMatchedRule(userRule, () => { isPicked = true; return failure; })).toBe(userRule);
    expect(isPicked).toBe(false);
  });

  it('só o Map Remote casou: falha do caos vale; atraso/truncada seguem para o host mapeado; sem sorteio vale o Map Remote', () => {
    expect(mapRemote?.request?.redirectUrl).toBeTruthy();
    expect(pickChaosOverMatchedRule(mapRemote, () => failure)).toBe(failure);
    const merged = pickChaosOverMatchedRule(mapRemote, () => delay);
    expect(merged).toMatchObject({ id: delay.id, delayMs: 200, request: mapRemote.request });
    expect(pickChaosOverMatchedRule(mapRemote, () => undefined)).toBe(mapRemote);
    expect(pickChaosOverMatchedRule(mapRemote, undefined)).toBe(mapRemote);
    expect(pickChaosOverMatchedRule(undefined, () => delay)).toBe(delay);
  });
});

describe('modo caos: configuração e escopo', () => {
  it('valida %, faixa de atraso, aba e domínios', () => {
    const base = { ...createDefaultChaosConfig(), target: { type: 'tab' as const, tabId: 3 } };
    expect(getChaosConfigError(base)).toBeUndefined();
    expect(getChaosConfigError({ ...base, failurePercent: 60, serverErrorPercent: 50 })).toBe('percentSum');
    expect(getChaosConfigError({ ...base, delayPercent: 120 })).toBe('percentRange');
    expect(getChaosConfigError({ ...base, delayMinMs: 900, delayMaxMs: 100 })).toBe('delayRange');
    expect(getChaosConfigError({ ...base, target: { type: 'tab', tabId: -1 } })).toBe('noTab');
    expect(getChaosConfigError({ ...base, target: { type: 'domains', patterns: [] } })).toBe('noDomains');
    expect(getChaosConfigError({ ...base, target: { type: 'domains', patterns: ['api.test'] } })).toBeUndefined();
  });

  it('vale só na aba ou nos domínios escolhidos, e só no motor escolhido', () => {
    const onTab = { ...createDefaultChaosConfig(), enabled: true, target: { type: 'tab' as const, tabId: 5 } };
    expect(isChaosTargetingTab(onTab, 5, undefined)).toBe(true);
    expect(isChaosTargetingTab(onTab, 6, undefined)).toBe(false);
    expect(isChaosTargetingTab({ ...onTab, enabled: false }, 5, undefined)).toBe(false);
    const onDomain = { ...onTab, target: { type: 'domains' as const, patterns: ['*.meusite.com'] } };
    expect(isChaosTargetingTab(onDomain, 9, 'https://app.meusite.com/x')).toBe(true);
    expect(isChaosTargetingTab(onDomain, 9, 'https://outro.com/')).toBe(false);
    expect(getChaosForEngineOnTab(onTab, 'cdp', 5, undefined)).toBeUndefined();
    expect(getChaosForEngineOnTab(onTab, 'page', 5, undefined)).toBe(onTab);
  });

  it('payload do motor página leva o caos só na aba alvo (zero custo nas outras)', () => {
    const chaos = { ...createDefaultChaosConfig(), enabled: true, target: { type: 'tab' as const, tabId: 5 } };
    const onTarget = buildPageRulesPayload(5, [], { enabled: true }, DEFAULT_LISTEN_STATE, 'https://a.test/', chaos);
    const elsewhere = buildPageRulesPayload(6, [], { enabled: true }, DEFAULT_LISTEN_STATE, 'https://a.test/', chaos);
    expect(onTarget.chaos?.failurePercent).toBe(chaos.failurePercent);
    expect(onTarget.chaos && 'target' in onTarget.chaos).toBe(false);
    expect(elsewhere.chaos).toBeUndefined();
    expect(buildPageRulesPayload(5, [], { enabled: true }, DEFAULT_LISTEN_STATE, 'https://a.test/', { ...chaos, engine: 'cdp' }).chaos).toBeUndefined();
  });

  it('configuração lida do storage completa campos que faltam; contador soma por tipo', () => {
    const sanitized = sanitizeChaosConfig({ enabled: true, failurePercent: 50, target: { type: 'domains', patterns: ['a.test', 3] } });
    expect(sanitized).toMatchObject({ enabled: true, failurePercent: 50, engine: 'page', target: { type: 'domains', patterns: ['a.test'] } });
    expect(sanitizeChaosConfig(undefined).enabled).toBe(false);
    const stats = addHitToChaosStats(addHitToChaosStats(createEmptyChaosStats(1), 'failure'), 'failure');
    expect(stats.total).toBe(2);
    expect(stats.byKind.failure).toBe(2);
  });
});

describe('ligar por X minutos', () => {
  it('grava, lê, vence e agenda o próximo prazo', () => {
    let timers = createEmptyAutoDisableTimers();
    timers = setAutoDisableExpiry(timers, { kind: 'rule', id: 'r1' }, 1_000);
    timers = setAutoDisableExpiry(timers, { kind: 'group', id: 'g1' }, 5_000);
    timers = setAutoDisableExpiry(timers, { kind: 'chaos' }, 3_000);
    expect(getAutoDisableExpiry(timers, { kind: 'rule', id: 'r1' })).toBe(1_000);
    expect(getNextAutoDisableExpiry(timers)).toBe(1_000);
    expect(getExpiredAutoDisableTargets(timers, 999)).toEqual([]);
    expect(getExpiredAutoDisableTargets(timers, 3_000)).toEqual([{ kind: 'rule', id: 'r1' }, { kind: 'chaos' }]);
    const cleared = setAutoDisableExpiry(setAutoDisableExpiry(timers, { kind: 'rule', id: 'r1' }, undefined), { kind: 'chaos' }, undefined);
    expect(cleared).toEqual({ rules: {}, groups: { g1: 5_000 } });
    expect(getNextAutoDisableExpiry(createEmptyAutoDisableTimers())).toBeUndefined();
  });

  it('tira prazos de alvos desligados à mão ou apagados', () => {
    const timers = { rules: { a: 10, b: 20 }, groups: { g: 30 }, chaos: 40 };
    expect(removeStaleAutoDisableTimers(timers, new Set(['a']), new Set(), false)).toEqual({ rules: { a: 10 }, groups: {} });
  });

  it('tempo restante e minutos personalizados', () => {
    expect(formatAutoDisableRemaining(60_000 * 12, 0)).toBe('12 min');
    expect(formatAutoDisableRemaining(11 * 60_000 + 1, 0)).toBe('12 min');
    expect(formatAutoDisableRemaining(45_000, 0)).toBe('45 s');
    expect(formatAutoDisableRemaining(90 * 60_000, 0)).toBe('1 h 30 min');
    expect(formatAutoDisableRemaining(0, 5)).toBe('0 s');
    expect(parseAutoDisableMinutes('15')).toBe(15);
    expect(parseAutoDisableMinutes('2,5')).toBe(3);
    expect(parseAutoDisableMinutes('0')).toBeUndefined();
    expect(parseAutoDisableMinutes('abc')).toBeUndefined();
    expect(parseAutoDisableMinutes('99999')).toBeUndefined();
  });

  it('prazos lidos do storage ignoram lixo', () => {
    expect(sanitizeAutoDisableTimers({ rules: { a: 1, b: 'x' }, groups: null, chaos: 'y' })).toEqual({ rules: { a: 1 }, groups: {} });
  });
});

describe('notificação de asserção: agrupamento', () => {
  it('1ª falha notifica; as seguintes na janela agrupam; no fim da janela sai uma com a contagem', () => {
    const interval = 60_000;
    let state: AssertionNotifyState = {};
    let result = registerAssertionFailure(state, 'a1', 'ex1', 0, interval);
    expect(result.decision).toEqual({ action: 'notify', count: 1, exchangeId: 'ex1' });
    state = result.state;
    result = registerAssertionFailure(state, 'a1', 'ex2', 10_000, interval);
    expect(result.decision).toEqual({ action: 'group', flushAt: 60_000 });
    state = result.state;
    result = registerAssertionFailure(state, 'a1', 'ex3', 20_000, interval);
    state = result.state;
    // Outra asserção tem a própria janela.
    expect(registerAssertionFailure(state, 'a2', 'ex4', 20_000, interval).decision.action).toBe('notify');
    expect(takeDueGroupedAssertionFailures(state, 59_999, interval).due).toEqual([]);
    const flushed = takeDueGroupedAssertionFailures(state, 60_000, interval);
    expect(flushed.due).toEqual([{ assertionId: 'a1', count: 2, exchangeId: 'ex3' }]);
    // Depois do agrupado, a próxima falha só notifica depois de outra janela.
    expect(registerAssertionFailure(flushed.state, 'a1', 'ex5', 70_000, interval).decision.action).toBe('group');
    expect(registerAssertionFailure(flushed.state, 'a1', 'ex5', 120_000, interval).decision).toEqual({ action: 'notify', count: 1, exchangeId: 'ex5' });
  });

  it('agrupadas que não saíram (worker dormiu) entram na contagem da próxima notificação', () => {
    const state: AssertionNotifyState = { a1: { lastNotifiedAt: 0, pendingCount: 3, pendingExchangeId: 'old' } };
    expect(registerAssertionFailure(state, 'a1', 'new', 61_000, 60_000).decision).toEqual({ action: 'notify', count: 4, exchangeId: 'new' });
  });

  it('id da notificação leva a asserção e a troca; intervalo tem limites', () => {
    const id = buildAssertionNotificationId('a1', 'ex9', 123);
    expect(parseAssertionNotificationId(id)).toEqual({ assertionId: 'a1', exchangeId: 'ex9' });
    expect(parseAssertionNotificationId(buildAssertionNotificationId('a1', undefined, 1))).toEqual({ assertionId: 'a1' });
    expect(parseAssertionNotificationId('outra-coisa')).toBeUndefined();
    expect(clampAssertionNotifyInterval(1)).toBe(5);
    expect(clampAssertionNotifyInterval(99_999)).toBe(3600);
    expect(clampAssertionNotifyInterval(Number.NaN)).toBe(60);
  });
});
