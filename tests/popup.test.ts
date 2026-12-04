import { describe, expect, it } from 'vitest';
import {
  createQuickTabRule, formatElapsedClock, getEnvironmentPillLabel, getNextEnvironmentId, getRecentTabHits,
  getRuleHeadlineBadge, getRuleMethodLabel, getShortUrlPath, isExchangeInListenSession, isExtensionAllowedOnUrl,
  isProductionEnvironmentName, removeHighDelaysFromRule,
} from '../src/shared/popup-model';
import { createEmptyRule } from '../src/shared/storage';
import type { Environment, HitLogEntry, ListenState } from '../src/shared/types';

const environments: Environment[] = [
  { id: 'dev', name: 'Dev', variables: [] },
  { id: 'hml', name: 'Homologação', variables: [] },
];

describe('pílula de ambiente', () => {
  it('cicla pela lista e passa por "nenhum" depois do último', () => {
    expect(getNextEnvironmentId(environments, undefined)).toBe('dev');
    expect(getNextEnvironmentId(environments, 'dev')).toBe('hml');
    expect(getNextEnvironmentId(environments, 'hml')).toBeUndefined();
  });

  it('ativo apagado conta como nenhum; lista vazia fica em nenhum', () => {
    expect(getNextEnvironmentId(environments, 'apagado')).toBe('dev');
    expect(getNextEnvironmentId([], undefined)).toBeUndefined();
  });

  it('texto curto em maiúsculas e produção pelo nome', () => {
    expect(getEnvironmentPillLabel('Dev')).toBe('DEV');
    expect(getEnvironmentPillLabel('Homologação')).toBe('HOMOL…');
    expect(isProductionEnvironmentName('Produção')).toBe(true);
    expect(isProductionEnvironmentName('PRD-prod')).toBe(true);
    expect(isProductionEnvironmentName('Homologação')).toBe(false);
  });
});

describe('selo da regra no popup', () => {
  it('atraso alto vence o modo; depois falha, mock, JSON e "altera"', () => {
    expect(getRuleHeadlineBadge(createEmptyRule({ mode: 'mock', delayMs: 2500 }))).toEqual({ kind: 'delay', delayMs: 2500 });
    expect(getRuleHeadlineBadge(createEmptyRule({ mode: 'fail', delayMs: 999 }))).toEqual({ kind: 'fail' });
    expect(getRuleHeadlineBadge(createEmptyRule({ mode: 'mock' }))).toEqual({ kind: 'mock' });
    expect(getRuleHeadlineBadge(createEmptyRule({
      response: { headers: [], body: { type: 'jsonPatch', operations: [] } },
    }))).toEqual({ kind: 'json' });
    expect(getRuleHeadlineBadge(createEmptyRule())).toEqual({ kind: 'modify' });
  });

  it('atraso alto num passo da sequência também aparece', () => {
    const rule = createEmptyRule({
      sequence: { loop: false, steps: [{ mode: 'modify', body: { type: 'none' }, delayMs: 3000 }] },
    });
    expect(getRuleHeadlineBadge(rule)).toEqual({ kind: 'delay', delayMs: 3000 });
  });

  it('método e caminho curtos', () => {
    expect(getRuleMethodLabel([])).toBe('*');
    expect(getRuleMethodLabel(['POST'])).toBe('POST');
    expect(getRuleMethodLabel(['GET', 'POST', 'PUT'])).toBe('GET+2');
    expect(getShortUrlPath('https://exemplo.com/api/v1/usuarios?page=2')).toBe('/api/v1/usuarios?page=2');
    expect(getShortUrlPath('/api/login')).toBe('/api/login');
  });
});

describe('zerar atrasos altos', () => {
  it('zera os ≥1000 ms da regra e dos passos, mantém os menores', () => {
    const rule = createEmptyRule({
      delayMs: 2500,
      sequence: {
        loop: true,
        steps: [
          { mode: 'mock', body: { type: 'none' }, delayMs: 300 },
          { mode: 'fail', body: { type: 'none' }, delayMs: 1000 },
        ],
      },
    });
    const cleared = removeHighDelaysFromRule(rule);
    expect(cleared.delayMs).toBe(0);
    expect(cleared.sequence?.steps.map((step) => step.delayMs)).toEqual([300, 0]);
    expect(cleared.sequence?.loop).toBe(true);
    expect(rule.delayMs).toBe(2500); // não altera a original
  });

  it('regra sem sequência continua sem sequência', () => {
    expect(removeHighDelaysFromRule(createEmptyRule({ delayMs: 500 }))).not.toHaveProperty('sequence');
    expect(removeHighDelaysFromRule(createEmptyRule({ delayMs: 500 })).delayMs).toBe(500);
  });
});

describe('regra rápida da aba', () => {
  it('cria mock ativo, escopo aba, motor página, padrão "contém"', () => {
    const rule = createQuickTabRule({
      method: 'POST', path: ' /api/login ', status: 401, delayMs: 1200,
      tab: { id: 7, title: 'Login', url: 'https://exemplo.com/login' },
    });
    expect(rule).toMatchObject({
      enabled: true,
      engine: 'page',
      mode: 'mock',
      delayMs: 1200,
      scope: { type: 'tab', tabId: 7, tabTitle: 'Login', tabUrl: 'https://exemplo.com/login' },
      match: { url: '/api/login', matchType: 'contains', methods: ['POST'] },
      response: { status: 401, body: { type: 'replace', content: '{"status":401}' } },
    });
    expect(rule.name).toBe('POST /api/login → 401');
  });

  it('sem método vale para qualquer um; atraso inválido vira 0', () => {
    const rule = createQuickTabRule({ method: '', path: '/x', status: 200, delayMs: Number.NaN, tab: { id: 1 } });
    expect(rule.match.methods).toEqual([]);
    expect(rule.delayMs).toBe(0);
    expect(rule.response.body).toEqual({ type: 'replace', content: '{}' });
  });
});

describe('escuta e feed', () => {
  const state: ListenState = { active: true, engine: 'page', scope: { type: 'tab', tabId: 3 }, startedAt: 1000 };

  it('relógio mm:ss', () => {
    expect(formatElapsedClock(0)).toBe('00:00');
    expect(formatElapsedClock(65_400)).toBe('01:05');
    expect(formatElapsedClock(3_725_000)).toBe('62:05');
    expect(formatElapsedClock(-5)).toBe('00:00');
  });

  it('conta só as trocas da aba da escuta depois do início', () => {
    expect(isExchangeInListenSession({ tabId: 3, startedAt: 1500 }, state)).toBe(true);
    expect(isExchangeInListenSession({ tabId: 4, startedAt: 1500 }, state)).toBe(false);
    expect(isExchangeInListenSession({ tabId: 3, startedAt: 500 }, state)).toBe(false);
    expect(isExchangeInListenSession({ tabId: 4, startedAt: 1500 }, { ...state, scope: { type: 'global' } })).toBe(true);
    expect(isExchangeInListenSession({ tabId: 3, startedAt: 1500 }, { ...state, active: false })).toBe(false);
  });

  it('feed da aba: mais nova primeiro, com limite', () => {
    const hit = (at: number, tabId: number): HitLogEntry => ({
      at, tabId, ruleId: 'r', ruleName: 'r', engine: 'page', method: 'GET', url: '/a', status: 200,
    });
    const hits = [hit(1, 3), hit(2, 9), hit(3, 3), hit(4, 3)];
    expect(getRecentTabHits(hits, 3, 2).map((h) => h.at)).toEqual([4, 3]);
  });

  it('páginas onde a extensão não age', () => {
    expect(isExtensionAllowedOnUrl('https://exemplo.com')).toBe(true);
    expect(isExtensionAllowedOnUrl('file:///tmp/a.html')).toBe(true);
    expect(isExtensionAllowedOnUrl('chrome://extensions')).toBe(false);
    expect(isExtensionAllowedOnUrl('https://chromewebstore.google.com/detail/x')).toBe(false);
    expect(isExtensionAllowedOnUrl(undefined)).toBe(false);
  });
});
