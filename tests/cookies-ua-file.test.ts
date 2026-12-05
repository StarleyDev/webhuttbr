import { describe, expect, it } from 'vitest';
import { decodeBase64ToBytes, encodeBytesToBase64, encodeTextToBase64 } from '../src/shared/base64';
import { createDefaultBodyAction } from '../src/shared/body-action-switch';
import { applyBodyAction, mergeResponseHeaders } from '../src/shared/body-transform';
import {
  applyCookieOperations,
  applyCookieOperationsToHeaders,
  buildDocumentCookieAssignments,
  buildSetCookieHeaders,
  buildSetCookieValue,
  isSameCookieHost,
  parseCookieHeader,
} from '../src/shared/cookies';
import { FILE_BODY_MAX_BYTES, describeFileBody, getBase64ByteLength, isBase64Text } from '../src/shared/file-body';
import { applyRequestChanges, createEmptyRequestChanges, hasRequestChanges, isRequestHeaderListChanged } from '../src/shared/request-transform';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import { renderRuleTemplates } from '../src/shared/template';
import type { BodyAction, Rule } from '../src/shared/types';
import { USER_AGENT_PRESETS, applyUserAgentToHeaders, getUserAgentPresetId } from '../src/shared/user-agent';

const fileAction = (text: string, mimeType = 'application/javascript', name = 'app.js'): Extract<BodyAction, { type: 'file' }> =>
  ({ type: 'file', name, mimeType, dataBase64: encodeTextToBase64(text) });

describe('cookies enviados', () => {
  it('lê o header Cookie e aplica set/remove mantendo os outros', () => {
    expect(parseCookieHeader('a=1; b=x=y;  c=')).toEqual([
      { name: 'a', value: '1' }, { name: 'b', value: 'x=y' }, { name: 'c', value: '' },
    ]);
    expect(applyCookieOperations('a=1; b=2; c=3', [
      { op: 'set', name: 'b', value: 'novo' },
      { op: 'remove', name: 'c', value: '' },
      { op: 'set', name: 'd', value: '4' },
      { op: 'set', name: '  ', value: 'ignorado' },
    ])).toBe('a=1; b=novo; d=4');
  });

  it('nome de cookie diferencia caixa (como o navegador)', () => {
    expect(applyCookieOperations('Sid=1; sid=2', [{ op: 'remove', name: 'sid', value: '' }])).toBe('Sid=1');
  });

  it('monta o header na lista e tira o header quando não sobra cookie', () => {
    const headers = [{ name: 'cookie', value: 'a=1' }, { name: 'Accept', value: '*/*' }];
    expect(applyCookieOperationsToHeaders(headers, [{ op: 'set', name: 'b', value: '2' }]))
      .toEqual([{ name: 'Accept', value: '*/*' }, { name: 'Cookie', value: 'a=1; b=2' }]);
    expect(applyCookieOperationsToHeaders(headers, [{ op: 'remove', name: 'a', value: '' }]))
      .toEqual([{ name: 'Accept', value: '*/*' }]);
    // Sem operação preenchida, a lista é a mesma.
    expect(applyCookieOperationsToHeaders(headers, [{ op: 'set', name: '', value: 'x' }])).toBe(headers);
  });

  it('no motor página vira document.cookie (set grava, remove expira) só no mesmo host', () => {
    expect(buildDocumentCookieAssignments([
      { op: 'set', name: ' sid ', value: 'abc' }, { op: 'remove', name: 'old', value: '' }, { op: 'set', name: '', value: 'x' },
    ])).toEqual(['sid=abc; Path=/', 'old=; Path=/; Max-Age=0']);
    expect(isSameCookieHost('https://loja.test/api', 'https://loja.test/pagina')).toBe(true);
    expect(isSameCookieHost('https://api.loja.test/x', 'https://loja.test/')).toBe(false);
    expect(isSameCookieHost('nao é url', 'https://loja.test/')).toBe(false);
  });
});

describe('cookies gravados pela resposta (Set-Cookie)', () => {
  it('monta o Set-Cookie com path padrão, validade e SameSite (None ganha Secure)', () => {
    expect(buildSetCookieValue({ name: 'sid', value: 'abc' })).toBe('sid=abc; Path=/');
    expect(buildSetCookieValue({ name: 'sid', value: 'abc', path: '/api', maxAge: 60, sameSite: 'Lax' }))
      .toBe('sid=abc; Path=/api; Max-Age=60; SameSite=Lax');
    expect(buildSetCookieValue({ name: 'x', value: '1', sameSite: 'None' })).toBe('x=1; Path=/; SameSite=None; Secure');
  });

  it('um header por cookie, ignorando linha sem nome', () => {
    const rule = createEmptyRule({ response: { headers: [], body: { type: 'none' }, setCookies: [{ name: 'a', value: '1' }, { name: ' ', value: '2' }, { name: 'b', value: '3', maxAge: 0 }] } });
    expect(buildSetCookieHeaders(rule)).toEqual([
      { name: 'Set-Cookie', value: 'a=1; Path=/' },
      { name: 'Set-Cookie', value: 'b=3; Path=/; Max-Age=0' },
    ]);
  });
});

describe('User-Agent', () => {
  it('presets têm id único e texto de navegador', () => {
    expect(new Set(USER_AGENT_PRESETS.map((p) => p.id)).size).toBe(USER_AGENT_PRESETS.length);
    expect(USER_AGENT_PRESETS.map((p) => p.id)).toEqual(['iphoneSafari', 'androidChrome', 'googlebot', 'ie11']);
    for (const preset of USER_AGENT_PRESETS) expect(preset.userAgent).toMatch(/^Mozilla\/5\.0 /);
    expect(USER_AGENT_PRESETS.find((p) => p.id === 'ie11')?.userAgent).toContain('Trident/7.0');
  });

  it('reconhece o preset pelo texto (vazio = do navegador; outro = personalizado)', () => {
    expect(getUserAgentPresetId(undefined)).toBe('none');
    expect(getUserAgentPresetId('  ')).toBe('none');
    expect(getUserAgentPresetId(USER_AGENT_PRESETS[2].userAgent)).toBe('googlebot');
    expect(getUserAgentPresetId('MeuBot/1.0')).toBe('custom');
  });

  it('troca o header e tira os Sec-CH-UA', () => {
    const headers = [
      { name: 'user-agent', value: 'Chrome' }, { name: 'sec-ch-ua', value: '"Chromium"' },
      { name: 'Sec-CH-UA-Mobile', value: '?0' }, { name: 'Accept', value: '*/*' },
    ];
    expect(applyUserAgentToHeaders(headers, 'Googlebot')).toEqual([{ name: 'Accept', value: '*/*' }, { name: 'User-Agent', value: 'Googlebot' }]);
    expect(applyUserAgentToHeaders(headers, ' ')).toBe(headers);
  });
});

describe('alterações de requisição com cookie e User-Agent', () => {
  const rule = createEmptyRule({ match: { url: '/api', matchType: 'contains', methods: [] } });

  it('contam como alteração e mexem nos headers', () => {
    const changes = { ...createEmptyRequestChanges(), cookies: [{ op: 'set' as const, name: 'sid', value: 'x' }], userAgent: 'Bot/1' };
    expect(hasRequestChanges(changes)).toBe(true);
    expect(isRequestHeaderListChanged(changes)).toBe(true);
    expect(hasRequestChanges({ ...createEmptyRequestChanges(), cookies: [{ op: 'set', name: ' ', value: '' }], userAgent: '' })).toBe(false);
    const changed = applyRequestChanges(rule, changes, {
      url: 'https://a.test/api', headers: [{ name: 'Cookie', value: 'a=1' }, { name: 'User-Agent', value: 'Chrome' }],
    });
    expect(changed.headers).toEqual([{ name: 'Cookie', value: 'a=1; sid=x' }, { name: 'User-Agent', value: 'Bot/1' }]);
  });

  it('variáveis {{…}} chegam nos cookies e no User-Agent e não somem da regra', () => {
    const templated: Rule = createEmptyRule({
      templatesEnabled: true,
      request: { ...createEmptyRequestChanges(), cookies: [{ op: 'set', name: 'id', value: '{{query.id}}' }], userAgent: 'Bot {{hit}}' },
      response: { headers: [], body: { type: 'none' }, setCookies: [{ name: 'n', value: '{{hit}}' }] },
    });
    const rendered = renderRuleTemplates(templated, { url: 'https://a.test/?id=7', method: 'GET', headers: [], hitCount: 2 });
    expect(rendered.request?.cookies).toEqual([{ op: 'set', name: 'id', value: '7' }]);
    expect(rendered.request?.userAgent).toBe('Bot 2');
    expect(rendered.response.setCookies).toEqual([{ name: 'n', value: '2' }]);
  });
});

describe('base64 ↔ bytes', () => {
  it('ida e volta com binário (todos os 256 valores) e acima de um bloco de 32 KB', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 31) % 256);
    const base64 = encodeBytesToBase64(bytes);
    expect(isBase64Text(base64)).toBe(true);
    expect(getBase64ByteLength(base64)).toBe(bytes.length);
    expect(decodeBase64ToBytes(base64)).toEqual(bytes);
  });

  it('tamanho com padding e texto que não é base64', () => {
    expect(getBase64ByteLength(encodeTextToBase64('a'))).toBe(1);
    expect(getBase64ByteLength(encodeTextToBase64('ab'))).toBe(2);
    expect(getBase64ByteLength('')).toBe(0);
    expect(isBase64Text('abc')).toBe(false);
    expect(isBase64Text('ab!=')).toBe(false);
  });
});

describe('resposta com arquivo local', () => {
  it('ação padrão vazia e texto decodificado (UTF-8)', () => {
    expect(createDefaultBodyAction('file')).toEqual({ type: 'file', name: '', mimeType: '', dataBase64: '' });
    expect(applyBodyAction('original', fileAction('console.log("olá")'))).toBe('console.log("olá")');
  });

  it('Content-Type do arquivo substitui o original; header da regra vence', () => {
    const rule = createEmptyRule({ response: { headers: [], body: fileAction('{}', 'application/json') } });
    const merged = mergeResponseHeaders([{ name: 'content-type', value: 'text/html' }, { name: 'Content-Length', value: '9' }], rule, { bodyChanged: true });
    expect(merged).toEqual([{ name: 'Content-Type', value: 'application/json' }]);
    const withOverride = createEmptyRule({ response: { headers: [{ name: 'Content-Type', value: 'text/plain' }], body: fileAction('{}', 'application/json') } });
    expect(mergeResponseHeaders([], withOverride, { bodyChanged: true })).toEqual([{ name: 'Content-Type', value: 'text/plain' }]);
    const noType = createEmptyRule({ response: { headers: [], body: fileAction('x', '') } });
    expect(mergeResponseHeaders([], noType, { bodyChanged: true })).toEqual([{ name: 'Content-Type', value: 'application/octet-stream' }]);
  });

  it('Log mostra o texto do arquivo de texto e só nome/tamanho do binário', () => {
    expect(describeFileBody(fileAction('{"a":1}', 'application/json'))).toBe('{"a":1}');
    const image = { type: 'file' as const, name: 'logo.png', mimeType: 'image/png', dataBase64: encodeBytesToBase64(new Uint8Array([137, 80, 78, 71])) };
    expect(describeFileBody(image)).toBe('[logo.png · 4 bytes · image/png]');
  });

  it('validação: arquivo obrigatório, limite de tamanho e só no body da resposta', () => {
    const empty = createEmptyRule({ name: 'r', match: { url: '/x', matchType: 'contains', methods: [] }, response: { headers: [], body: createDefaultBodyAction('file') } });
    expect(getRuleValidationErrors(empty)).toHaveLength(1);
    const big = { type: 'file' as const, name: 'big.js', mimeType: 'text/javascript', dataBase64: 'A'.repeat(Math.ceil((FILE_BODY_MAX_BYTES + 3) / 3) * 4) };
    expect(getRuleValidationErrors({ ...empty, response: { headers: [], body: big } })).toHaveLength(1);
    expect(getRuleValidationErrors({ ...empty, response: { headers: [], body: fileAction('ok') } })).toEqual([]);
    expect(getRuleValidationErrors({ ...empty, response: { headers: [], body: { type: 'none' } }, request: { ...createEmptyRequestChanges(), body: fileAction('x') } }))
      .toHaveLength(1);
  });
});

describe('importação de JSON com os campos novos', () => {
  const base = { name: 'r', match: { url: '/api', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'none' } } };

  it('aceita arquivo, cookies e User-Agent válidos', () => {
    const rule = convertImportedDataToRule({
      ...base,
      request: { redirectUrl: '', headers: [], queryParams: [], body: { type: 'none' }, cookies: [{ op: 'remove', name: 'sid' }], userAgent: ' Bot/1 ' },
      response: {
        headers: [],
        body: { type: 'file', name: 'a.json', mimeType: 'application/json', dataBase64: encodeTextToBase64('{}') },
        setCookies: [{ name: 'x', value: '1', path: '/', maxAge: 10, sameSite: 'Strict' }, { name: '', value: 'sem nome' }],
      },
    });
    expect(rule?.request?.cookies).toEqual([{ op: 'remove', name: 'sid', value: '' }]);
    expect(rule?.request?.userAgent).toBe('Bot/1');
    expect(rule?.response.body.type).toBe('file');
    expect(rule?.response.setCookies).toEqual([{ name: 'x', value: '1', path: '/', maxAge: 10, sameSite: 'Strict' }]);
  });

  it('recusa campo malformado em vez de levar para o motor', () => {
    const withBody = (body: unknown) => ({ ...base, response: { headers: [], body } });
    expect(convertImportedDataToRule(withBody({ type: 'file', name: 'a', mimeType: '', dataBase64: 'não base64!' }))).toBeUndefined();
    expect(convertImportedDataToRule(withBody({ type: 'file', name: 'a', dataBase64: '' }))).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, response: { ...base.response, setCookies: [{ name: 'x', value: '1', sameSite: 'Talvez' }] } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, response: { ...base.response, setCookies: [{ name: 'x y', value: '1' }] } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, request: { cookies: 'sid=1' } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, request: { userAgent: 42 } })).toBeUndefined();
  });

  it('regra antiga, sem os campos novos, continua igual', () => {
    const rule = convertImportedDataToRule({ ...base, request: { redirectUrl: '', headers: [], queryParams: [], body: { type: 'none' } } });
    expect(rule?.request).toEqual({ redirectUrl: '', headers: [], queryParams: [], body: { type: 'none' } });
    expect(rule?.response).toEqual({ headers: [], body: { type: 'none' } });
  });
});
