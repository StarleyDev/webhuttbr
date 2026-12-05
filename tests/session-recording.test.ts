import { describe, expect, it } from 'vitest';
import { REDACTED_VALUE } from '../src/shared/sensitive-data';
import {
  SESSION_BODY_LIMIT, SESSION_CONSOLE_TEXT_LIMIT, SESSION_MAX_BYTES, SESSION_MAX_DURATION_MS,
  addSessionBatchToMeta, buildSessionExportFile, buildSessionPlayerHtml, convertConsoleMessageToSessionEntry,
  convertExchangeToSessionEntry, createEmptySessionBatch, escapeInlineScript, findLastSessionEntryAtOffset,
  finishSessionMeta, getExceededSessionLimit, getSessionBatchSize, getSessionDomMaskOptions, getSessionTimeOffset,
  getSessionTimelineStart, isSessionNearLimit, mergeSessionBatches, parseSessionExportFile, removeSessionEventsAfter,
  serializeJsonForHtmlScript, type SessionBatch, type SessionData, type SessionMeta,
} from '../src/shared/session-recording';
import type { CapturedExchange } from '../src/shared/types';

const START = 1_733_000_000_000;

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1', tabId: 7, title: 'Loja', url: 'https://loja.test/', startedAt: START, durationMs: 0, sizeBytes: 0,
    domEventCount: 0, networkCount: 0, consoleCount: 0, isMasked: false, ...partial,
  };
}

function makeExchange(partial: Partial<CapturedExchange> = {}): Omit<CapturedExchange, 'tabId'> {
  return {
    id: 'x1', source: 'page', resourceType: 'fetch', startedAt: START + 1500, durationMs: 40,
    request: { url: 'https://api.test/cliente?cpf=12345678909&token=abc', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer abc.def' }], hasBody: true },
    response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }], mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false },
    ...partial,
  };
}

describe('sessão — limites', () => {
  it('para por duração ao chegar em 10 min e por tamanho ao passar do máximo', () => {
    expect(getExceededSessionLimit(START, START + SESSION_MAX_DURATION_MS - 1, 0)).toBeUndefined();
    expect(getExceededSessionLimit(START, START + SESSION_MAX_DURATION_MS, 0)).toBe('duration');
    expect(getExceededSessionLimit(START, START + 1000, SESSION_MAX_BYTES)).toBeUndefined();
    expect(getExceededSessionLimit(START, START + 1000, SESSION_MAX_BYTES + 1)).toBe('size');
    // As duas estouradas: a duração tem preferência.
    expect(getExceededSessionLimit(START, START + SESSION_MAX_DURATION_MS, SESSION_MAX_BYTES + 1)).toBe('duration');
  });

  it('avisa a partir de 80% de qualquer um dos limites', () => {
    expect(isSessionNearLimit(SESSION_MAX_DURATION_MS * 0.79, 0)).toBe(false);
    expect(isSessionNearLimit(SESSION_MAX_DURATION_MS * 0.8, 0)).toBe(true);
    expect(isSessionNearLimit(0, SESSION_MAX_BYTES * 0.8)).toBe(true);
  });

  it('corta do lote o que passou do fim permitido', () => {
    const batch: SessionBatch = {
      dom: [{ type: 3, timestamp: START + 10 }, { type: 3, timestamp: START + SESSION_MAX_DURATION_MS + 5 }],
      network: [{ ...convertExchangeToSessionEntry(makeExchange({ startedAt: START + SESSION_MAX_DURATION_MS + 1 }), {}, false) }],
      console: [{ at: START + 20, level: 'log', source: 'console', text: 'ok' }],
    };
    const trimmed = removeSessionEventsAfter(batch, START + SESSION_MAX_DURATION_MS);
    expect(trimmed.dom).toHaveLength(1);
    expect(trimmed.network).toHaveLength(0);
    expect(trimmed.console).toHaveLength(1);
  });

  it('soma tamanho, contagens e duração a cada lote; ao parar, a duração nunca passa do limite', () => {
    const batch: SessionBatch = {
      dom: [{ type: 4, timestamp: START }, { type: 2, timestamp: START + 300 }],
      network: [convertExchangeToSessionEntry(makeExchange(), {}, false)],
      console: [{ at: START + 2000, level: 'error', source: 'console', text: 'falhou' }],
    };
    const size = getSessionBatchSize(batch);
    const meta = addSessionBatchToMeta(makeMeta(), batch, size);
    expect(meta).toMatchObject({ sizeBytes: size, domEventCount: 2, networkCount: 1, consoleCount: 1, durationMs: 2000 });
    expect(finishSessionMeta(meta, START + 2500, 'user')).toMatchObject({ endedAt: START + 2500, durationMs: 2500, stopReason: 'user' });
    expect(finishSessionMeta(meta, START + SESSION_MAX_DURATION_MS + 9000, 'duration').durationMs).toBe(SESSION_MAX_DURATION_MS);
  });
});

describe('sessão — sincronização com o vídeo', () => {
  it('o zero do player é o primeiro evento do DOM (ou o início da sessão, sem vídeo)', () => {
    const dom = [{ type: 2, timestamp: START + 800 }, { type: 4, timestamp: START + 500 }];
    expect(getSessionTimelineStart({ dom, meta: makeMeta() })).toBe(START + 500);
    expect(getSessionTimelineStart({ dom: [], meta: makeMeta() })).toBe(START);
  });

  it('posição no vídeo é o horário menos o zero, nunca negativa', () => {
    expect(getSessionTimeOffset(START + 1500, START + 500)).toBe(1000);
    expect(getSessionTimeOffset(START + 100, START + 500)).toBe(0);
  });

  it('acha a última entrada que já aconteceu no tempo do vídeo', () => {
    const offsets = [0, 1000, 1000, 2500, 4000];
    expect(findLastSessionEntryAtOffset(offsets, -1)).toBe(-1);
    expect(findLastSessionEntryAtOffset(offsets, 0)).toBe(0);
    expect(findLastSessionEntryAtOffset(offsets, 1000)).toBe(2);
    expect(findLastSessionEntryAtOffset(offsets, 3999)).toBe(3);
    expect(findLastSessionEntryAtOffset(offsets, 10_000)).toBe(4);
    expect(findLastSessionEntryAtOffset([], 10)).toBe(-1);
  });

  it('junta os lotes de navegações diferentes em ordem de horário', () => {
    const merged = mergeSessionBatches([
      { dom: [{ type: 2, timestamp: START + 5000 }], network: [], console: [{ at: START + 4000, level: 'log', source: 'console', text: 'b' }] },
      { dom: [{ type: 4, timestamp: START + 100 }], network: [], console: [{ at: START + 50, level: 'log', source: 'console', text: 'a' }] },
    ]);
    expect(merged.dom.map((e) => e.timestamp)).toEqual([START + 100, START + 5000]);
    expect(merged.console.map((e) => e.text)).toEqual(['a', 'b']);
  });
});

describe('sessão — mascaramento', () => {
  it('senha é sempre mascarada no DOM; com a LGPD, todos os inputs e textos com CPF/token', () => {
    const plain = getSessionDomMaskOptions(false);
    expect(plain).toEqual({ maskAllInputs: false, maskInputOptions: { password: true } });
    const masked = getSessionDomMaskOptions(true);
    expect(masked.maskAllInputs).toBe(true);
    expect(masked.maskInputOptions.password).toBe(true);
    expect(masked.maskTextSelector).toBe('*');
    expect(masked.maskTextFn?.('CPF 123.456.789-09 do cliente')).toBe('CPF 123.***.***-09 do cliente');
    expect(masked.maskTextFn?.('Bem-vindo, Ana')).toBe('Bem-vindo, Ana');
  });

  it('rede: com a LGPD, URL, headers de credencial e bodies mascarados', () => {
    const entry = convertExchangeToSessionEntry(makeExchange(), { requestBody: '{"senha":"123"}', responseBody: '{"cpf":"12345678909"}' }, true);
    expect(entry.url).toBe(`https://api.test/cliente?cpf=123.***.***-09&token=${REDACTED_VALUE}`);
    expect(entry.requestHeaders).toEqual([{ name: 'Authorization', value: REDACTED_VALUE }]);
    expect(entry.requestBody).toBe(`{"senha":"${REDACTED_VALUE}"}`);
    expect(entry.responseBody).toBe('{"cpf":"123.***.***-09"}');
    expect(entry.status).toBe(200);
  });

  it('rede: sem a LGPD, fica como veio; body longo é cortado no limite da sessão', () => {
    const long = 'a'.repeat(SESSION_BODY_LIMIT + 10);
    const entry = convertExchangeToSessionEntry(makeExchange(), { responseBody: long }, false);
    expect(entry.url).toContain('cpf=12345678909');
    expect(entry.requestHeaders[0].value).toBe('Bearer abc.def');
    expect(entry.responseBody).toHaveLength(SESSION_BODY_LIMIT);
    expect(entry.bodyTruncated).toBe(true);
  });

  it('console: texto cortado e, com a LGPD, mascarado', () => {
    const entry = { at: START, level: 'error' as const, source: 'console' as const, text: 'token=abc cpf 123.456.789-09' };
    expect(convertConsoleMessageToSessionEntry(entry, true).text).toBe(`token=${REDACTED_VALUE} cpf 123.***.***-09`);
    expect(convertConsoleMessageToSessionEntry(entry, false).text).toBe(entry.text);
    const long = { ...entry, text: 'x'.repeat(SESSION_CONSOLE_TEXT_LIMIT + 5) };
    expect(convertConsoleMessageToSessionEntry(long, false).text).toHaveLength(SESSION_CONSOLE_TEXT_LIMIT);
  });
});

describe('sessão — exportação', () => {
  const data: SessionData = { meta: makeMeta(), ...createEmptySessionBatch() };

  it('o arquivo exportado volta pelo leitor; outro JSON não', () => {
    const file = JSON.parse(JSON.stringify(buildSessionExportFile(data)));
    expect(parseSessionExportFile(file)).toEqual(data);
    expect(parseSessionExportFile({ format: 'webhuttbr-rules', rules: [] })).toBeUndefined();
    expect(parseSessionExportFile(null)).toBeUndefined();
  });

  it('JSON dentro de <script> não fecha a tag nem abre comentário', () => {
    const json = serializeJsonForHtmlScript({ text: '</script><script>alert(1)</script><!--' });
    expect(json).not.toContain('<');
    expect(JSON.parse(json)).toEqual({ text: '</script><script>alert(1)</script><!--' });
    expect(escapeInlineScript('var a = "</script>";')).toBe('var a = "<\\/script>";');
  });

  it('o HTML leva o player e o CSS inline, sem nenhum script ou estilo de fora', () => {
    const html = buildSessionPlayerHtml({
      data: { ...data, console: [{ at: START, level: 'log', source: 'console', text: '</script>' }] },
      title: 'Sessão <1>', language: 'pt-BR', labels: { network: 'Rede' }, css: 'body{color:red}', playerScript: 'window.ok = "</script>";',
    });
    expect(html).toContain('<title>Sessão &lt;1&gt;</title>');
    expect(html).toContain('<style>body{color:red}</style>');
    expect(html).toContain('window.ok = "<\\/script>";');
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/<link[^>]+href=/);
    // Só os 3 <script> do arquivo (dados, textos e player): o "</script>" do console não fecha nenhum.
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });
});
