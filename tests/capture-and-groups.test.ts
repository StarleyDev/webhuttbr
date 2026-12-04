import { describe, expect, it } from 'vitest';
import { buildRulePartialFromExchange, convertHeaderObjectToEntries, isTextMimeType } from '../src/shared/capture-to-rule';
import { applyGroupStateToRules, buildPageRulesPayload, isListeningOnTab } from '../src/shared/page-rules';
import { createEmptyRule } from '../src/shared/storage';
import type { CapturedExchange, ListenState, RuleGroup } from '../src/shared/types';

function makeExchange(partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'x', tabId: 3, source: 'page', resourceType: 'fetch', startedAt: 1,
    request: { url: 'https://api.ex.com/v1/itens?page=2', method: 'POST', headers: [{ name: ':authority', value: 'api.ex.com' }, { name: 'Authorization', value: 'Bearer t' }], hasBody: true },
    response: {
      status: 201, statusText: 'Created', mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false,
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Content-Length', value: '9' }, { name: 'Set-Cookie', value: 'a=1' }],
    },
    ...partial,
  };
}

describe('buildRulePartialFromExchange', () => {
  const bodies = { id: 'x', requestBody: '{"q":1}', responseBody: '{"ok":true}' };

  it('modify: URL sem query, método, body real formatado e cURL sem pseudo-headers', () => {
    const partial = buildRulePartialFromExchange(makeExchange(), bodies, { mode: 'modify', scope: { type: 'global' } });
    expect(partial).toMatchObject({
      name: 'POST /v1/itens',
      engine: 'page',
      mode: 'modify',
      match: { url: 'https://api.ex.com/v1/itens', matchType: 'contains', methods: ['POST'] },
      response: { status: undefined, headers: [], body: { type: 'replace', content: '{\n  "ok": true\n}' } },
      curl: { url: 'https://api.ex.com/v1/itens?page=2', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer t' }], body: '{"q":1}' },
    });
  });

  it('mock: leva status e headers úteis, sem content-length/set-cookie', () => {
    const partial = buildRulePartialFromExchange(makeExchange(), bodies, { mode: 'mock', scope: { type: 'global' } });
    expect(partial.response?.status).toBe(201);
    expect(partial.response?.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }]);
  });

  it('documento gravado pelo CDP vira regra CDP; body truncado/binário não vai para a regra', () => {
    const document = makeExchange({ source: 'cdp', resourceType: 'document' });
    expect(buildRulePartialFromExchange(document, bodies, { mode: 'modify', scope: { type: 'global' } }).engine).toBe('cdp');
    const api = makeExchange({ source: 'cdp', resourceType: 'fetch' });
    expect(buildRulePartialFromExchange(api, bodies, { mode: 'modify', scope: { type: 'global' } }).engine).toBe('cdp');
    const truncated = makeExchange({ response: { ...makeExchange().response!, bodyTruncated: true } });
    expect(buildRulePartialFromExchange(truncated, bodies, { mode: 'modify', scope: { type: 'global' } }).response?.body).toEqual({ type: 'none' });
  });
});

describe('utilitários da escuta', () => {
  it('isTextMimeType', () => {
    expect(isTextMimeType('application/json; charset=utf-8')).toBe(true);
    expect(isTextMimeType('application/vnd.api+json')).toBe(true);
    expect(isTextMimeType('text/html')).toBe(true);
    expect(isTextMimeType('image/png')).toBe(false);
    expect(isTextMimeType('image/svg+xml')).toBe(true);
  });

  it('convertHeaderObjectToEntries separa headers repetidos', () => {
    expect(convertHeaderObjectToEntries({ 'set-cookie': 'a=1\nb=2', x: '1' })).toEqual([
      { name: 'set-cookie', value: 'a=1' }, { name: 'set-cookie', value: 'b=2' }, { name: 'x', value: '1' },
    ]);
  });

  it('isListeningOnTab respeita motor e escopo', () => {
    const tabState: ListenState = { active: true, engine: 'page', scope: { type: 'tab', tabId: 4 } };
    expect(isListeningOnTab(tabState, 4, 'page')).toBe(true);
    expect(isListeningOnTab(tabState, 5, 'page')).toBe(false);
    expect(isListeningOnTab(tabState, 4, 'cdp')).toBe(false);
    expect(isListeningOnTab({ ...tabState, active: false }, 4, 'page')).toBe(false);
    expect(isListeningOnTab({ ...tabState, scope: { type: 'global' } }, 99, 'page')).toBe(true);
  });
});

describe('grupos', () => {
  const groups: RuleGroup[] = [
    { id: 'on', name: 'ligado', enabled: true, collapsed: false, createdAt: 1 },
    { id: 'off', name: 'desligado', enabled: false, collapsed: false, createdAt: 1 },
  ];
  const inOn = createEmptyRule({ name: 'on', groupId: 'on' });
  const inOff = createEmptyRule({ name: 'off', groupId: 'off' });
  const loose = createEmptyRule({ name: 'solta' });
  const disabledInOn = createEmptyRule({ name: 'desligada', groupId: 'on', enabled: false });

  it('grupo desligado desliga as regras dele, sem mexer nas originais', () => {
    const effective = applyGroupStateToRules([inOn, inOff, loose, disabledInOn], groups);
    expect(effective.map((r) => r.enabled)).toEqual([true, false, true, false]);
    expect(inOff.enabled).toBe(true);
  });

  it('payload do motor página só leva regras efetivamente ativas', () => {
    const effective = applyGroupStateToRules([inOn, inOff, loose], groups);
    const payload = buildPageRulesPayload(1, effective, { enabled: true }, { active: true, engine: 'page', scope: { type: 'global' } });
    expect(payload.rules.map((r) => r.name)).toEqual(['on', 'solta']);
    expect(payload.capture).toBe(true);
  });
});
