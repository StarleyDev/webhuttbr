import { describe, expect, it } from 'vitest';
import { decodeBase64ToBytes } from '../src/shared/base64';
import {
  BREAKPOINT_DEFAULT_TIMEOUT_SECONDS,
  buildContinueRequestParams,
  buildEditedResponse,
  createBreakpointEditDraft,
  getBreakpointPauseId,
  getBreakpointRequestEditErrors,
  getBreakpointResponseEditErrors,
  getBreakpointSecondsLeft,
  getBreakpointTimeoutMs,
  isBreakpointActive,
  parseBreakpointPauseId,
} from '../src/shared/breakpoint-edit';
import { convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { getRuleHazards } from '../src/shared/rule-hazards';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import {
  buildThrottleChunkPlan,
  createThrottledStreamFromBytes,
  getThrottleBytesPerSecond,
  getThrottleChunkBytes,
  getThrottleDurationMs,
  isThrottleActive,
} from '../src/shared/throttle';
import type { BreakpointPause, BreakpointRequestData, BreakpointResponseData, Rule } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return { ...createEmptyRule(), name: 'r', match: { url: '/api', matchType: 'contains', methods: [] }, ...partial };
}

describe('limite de banda: pedaços e ritmo', () => {
  it('kbps em kilobits: 50 kbps = 6250 bytes/s, pedaços de 625 bytes a cada 100 ms', () => {
    expect(getThrottleBytesPerSecond(50)).toBe(6250);
    expect(getThrottleChunkBytes(50)).toBe(625);
    expect(getThrottleChunkBytes(0.001)).toBe(1);
  });

  it('~20 KB a 50 kbps leva ~3,2 s', () => {
    expect(getThrottleDurationMs(20_000, 50)).toBe(3200);
    expect(getThrottleDurationMs(0, 50)).toBe(0);
    expect(getThrottleDurationMs(1000, 0)).toBe(0);
  });

  it('plano cobre o body inteiro, em ordem, e o último sai no tempo total', () => {
    const plan = buildThrottleChunkPlan(20_000, 50);
    expect(plan).toHaveLength(32);
    expect(plan.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(20_000);
    expect(plan[0]).toEqual({ offset: 0, length: 625, atMs: 100 });
    expect(plan.at(-1)!.atMs).toBe(3200);
    plan.forEach((chunk, i) => { if (i > 0) expect(chunk.atMs).toBeGreaterThan(plan[i - 1].atMs); });
  });

  it('último pedaço menor sai proporcional ao que falta', () => {
    const plan = buildThrottleChunkPlan(1000, 50);
    expect(plan.map((c) => c.length)).toEqual([625, 375]);
    expect(plan.at(-1)!.atMs).toBe(160);
    expect(buildThrottleChunkPlan(0, 50)).toEqual([]);
  });

  it('isThrottleActive só com número positivo', () => {
    expect(isThrottleActive(50)).toBe(true);
    expect(isThrottleActive(0)).toBe(false);
    expect(isThrottleActive(undefined)).toBe(false);
    expect(isThrottleActive(Number.NaN)).toBe(false);
  });

  it('stream entrega os mesmos bytes, em vários pedaços, no ritmo pedido', async () => {
    const bytes = new Uint8Array(2500).map((_, i) => i % 251);
    const startedAt = Date.now();
    const reader = createThrottledStreamFromBytes(bytes.buffer, 80).getReader(); // 10 000 B/s → 0,25 s
    const pieces: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pieces.push(value);
    }
    const elapsed = Date.now() - startedAt;
    const joined = new Uint8Array(pieces.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const piece of pieces) { joined.set(piece, offset); offset += piece.byteLength; }
    expect(pieces.length).toBe(3);
    expect([...joined]).toEqual([...bytes]);
    expect(elapsed).toBeGreaterThanOrEqual(230);
  });
});

describe('breakpoint: montagem da edição', () => {
  const original: BreakpointRequestData = {
    method: 'POST', url: 'https://api.test/x', headers: [{ name: 'Content-Type', value: 'application/json' }], body: '{"a":1}',
  };

  it('continuar sem mexer: só o requestId', () => {
    expect(buildContinueRequestParams('r1', original, structuredClone(original))).toEqual({ requestId: 'r1' });
  });

  it('só vai o que mudou: método, URL, headers (sem linhas vazias) e body em base64', () => {
    const params = buildContinueRequestParams('r1', original, {
      method: 'put ', url: ' https://api.test/y', body: '{"a":2}',
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: ' X-Novo ', value: '1' }, { name: '', value: 'x' }],
    });
    expect(params).toMatchObject({
      requestId: 'r1', method: 'PUT', url: 'https://api.test/y',
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'X-Novo', value: '1' }],
    });
    expect(new TextDecoder().decode(decodeBase64ToBytes(params.postData as string))).toBe('{"a":2}');
  });

  it('resposta com body editado perde content-length/encoding; status e headers do usuário', () => {
    const response: BreakpointResponseData = {
      status: 200, body: '{"ok":true}', isBodyEditable: true,
      headers: [{ name: 'Content-Length', value: '11' }, { name: 'Content-Type', value: 'application/json' }],
    };
    const edited = buildEditedResponse(response, { ...response, status: 503, body: '{"ok":false}' }, 'b3JpZ2luYWw=');
    expect(edited.status).toBe(503);
    expect(edited.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }]);
    expect(new TextDecoder().decode(decodeBase64ToBytes(edited.bodyBase64!))).toBe('{"ok":false}');
    expect(edited.bodyText).toBe('{"ok":false}');
  });

  it('body não editável (binário) mantém o original e os headers de tamanho', () => {
    const response: BreakpointResponseData = { status: 200, body: '', isBodyEditable: false, headers: [{ name: 'Content-Length', value: '8' }] };
    const edited = buildEditedResponse(response, { ...response, body: 'ignorado', status: 201 }, 'b3JpZ2luYWw=');
    expect(edited.bodyBase64).toBe('b3JpZ2luYWw=');
    expect(edited.headers).toEqual([{ name: 'Content-Length', value: '8' }]);
    expect(edited.bodyText).toBeUndefined();
  });

  it('rascunho da edição é uma cópia (editar não muda a pausa)', () => {
    const pause: BreakpointPause = {
      id: '7:abc', tabId: 7, stage: 'response', ruleId: 'r', ruleName: 'r', pausedAt: 0, expiresAt: 60_000,
      request: original, response: { status: 200, headers: [{ name: 'A', value: '1' }], body: 'x', isBodyEditable: true },
    };
    const draft = createBreakpointEditDraft(pause);
    draft.request.headers[0].value = 'mudou';
    draft.response!.headers.push({ name: 'B', value: '2' });
    expect(pause.request.headers[0].value).toBe('application/json');
    expect(pause.response!.headers).toHaveLength(1);
  });

  it('validação da edição: método, URL, status e nome de header', () => {
    expect(getBreakpointRequestEditErrors(original)).toEqual([]);
    expect(getBreakpointRequestEditErrors({ ...original, method: 'GE T', url: 'javascript:alert(1)' })).toHaveLength(2);
    expect(getBreakpointRequestEditErrors({ ...original, headers: [{ name: 'Nome inválido', value: '' }] })).toHaveLength(1);
    const response: BreakpointResponseData = { status: 200, headers: [], body: '', isBodyEditable: true };
    expect(getBreakpointResponseEditErrors(response)).toEqual([]);
    expect(getBreakpointResponseEditErrors({ ...response, status: 99 })).toHaveLength(1);
    expect(getBreakpointResponseEditErrors({ ...response, status: Number.NaN })).toHaveLength(1);
  });

  it('id da pausa, tempo padrão e contador', () => {
    expect(parseBreakpointPauseId(getBreakpointPauseId(12, 'interception-job-3.0'))).toEqual({ tabId: 12, requestId: 'interception-job-3.0' });
    expect(parseBreakpointPauseId('lixo')).toBeUndefined();
    expect(getBreakpointTimeoutMs({ onRequest: true, onResponse: false })).toBe(BREAKPOINT_DEFAULT_TIMEOUT_SECONDS * 1000);
    expect(getBreakpointTimeoutMs({ onRequest: true, onResponse: false, timeoutSeconds: 5 })).toBe(5000);
    expect(getBreakpointSecondsLeft({ expiresAt: 10_500 }, 1000)).toBe(10);
    expect(getBreakpointSecondsLeft({ expiresAt: 0 }, 1000)).toBe(0);
    expect(isBreakpointActive({ onRequest: false, onResponse: false })).toBe(false);
    expect(isBreakpointActive(undefined)).toBe(false);
  });
});

describe('regra: validação, importação, aviso e payload', () => {
  it('limite de banda e tempo da pausa fora da faixa não salvam', () => {
    expect(getRuleValidationErrors(makeRule({ response: { headers: [], body: { type: 'none' }, throttleKbps: 50 } }))).toEqual([]);
    expect(getRuleValidationErrors(makeRule({ response: { headers: [], body: { type: 'none' }, throttleKbps: 0.5 } }))).toHaveLength(1);
    expect(getRuleValidationErrors(makeRule({ breakpoint: { onRequest: true, onResponse: false, timeoutSeconds: 0 } }))).toHaveLength(1);
    expect(getRuleValidationErrors(makeRule({ breakpoint: { onRequest: true, onResponse: true, timeoutSeconds: 30 } }))).toEqual([]);
  });

  it('importação valida campo a campo', () => {
    const base = { name: 'x', match: { url: '/a' }, response: { headers: [], body: { type: 'none' } } };
    const imported = convertImportedDataToRule({ ...base, engine: 'cdp', breakpoint: { onResponse: true, timeoutSeconds: 10 }, response: { ...base.response, throttleKbps: 200 } });
    expect(imported?.breakpoint).toEqual({ onRequest: false, onResponse: true, timeoutSeconds: 10 });
    expect(imported?.response.throttleKbps).toBe(200);
    expect(convertImportedDataToRule({ ...base, breakpoint: { onRequest: 'sim' } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, response: { ...base.response, throttleKbps: '50' } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, breakpoint: { onRequest: false, onResponse: false } })?.breakpoint).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, mode: 'fail', response: { ...base.response, throttleKbps: 50 } })?.response.throttleKbps).toBeUndefined();
  });

  it('limite baixo (< 1000 kbps) entra no aviso de regras arriscadas; 4G não', () => {
    const slow = makeRule({ id: 'lento', response: { headers: [], body: { type: 'none' }, throttleKbps: 50 } });
    const fast = makeRule({ id: 'rapido', response: { headers: [], body: { type: 'none' }, throttleKbps: 1500 } });
    const hazards = getRuleHazards([slow, fast]);
    expect(hazards).toEqual([{ ruleId: 'lento', ruleName: 'r', kind: 'lowBandwidth', throttleKbps: 50 }]);
    expect(getRuleHazards([{ ...slow, enabled: false }])).toEqual([]);
  });

  it('motor página recebe o limite de banda, mas não o breakpoint (só CDP)', () => {
    const rule = makeRule({ breakpoint: { onRequest: true, onResponse: true }, response: { headers: [], body: { type: 'none' }, throttleKbps: 50 } });
    const payload = convertRuleToPageEngineRule(rule) as Partial<Rule>;
    expect(payload.response?.throttleKbps).toBe(50);
    expect(payload.breakpoint).toBeUndefined();
  });
});
