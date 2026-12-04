import { describe, expect, it } from 'vitest';
import { buildCurlCommand } from '../src/shared/curl-parser';
import { buildHarFromExchanges } from '../src/shared/har-export';
import {
  REDACTED_VALUE, isSensitiveHeaderName, maskCapturedExchange, maskCurlRequest, maskRuleCurl, maskSensitiveHeaders,
  maskSensitiveText, maskSensitiveUrl,
} from '../src/shared/sensitive-data';
import type { CapturedExchange, Rule } from '../src/shared/types';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJh';

describe('máscara LGPD — texto', () => {
  it('mascara CPF formatado e 11 dígitos soltos, mantendo o começo e o fim', () => {
    expect(maskSensitiveText('cpf 123.456.789-09')).toBe('cpf 123.***.***-09');
    expect(maskSensitiveText('{"cpf":"12345678909"}')).toBe('{"cpf":"123.***.***-09"}');
  });

  it('não mexe em números com mais ou menos de 11 dígitos', () => {
    expect(maskSensitiveText('id 1234567890 e ts 1733340000000')).toBe('id 1234567890 e ts 1733340000000');
  });

  it('mascara tokens Bearer e JWTs soltos', () => {
    expect(maskSensitiveText('Bearer abc.def-123')).toBe(`Bearer ${REDACTED_VALUE}`);
    expect(maskSensitiveText(`{"token_jwt":"${JWT}"}`)).toBe(`{"token_jwt":"${REDACTED_VALUE}"}`);
  });

  it('mascara campos de credencial em JSON, formulário e query', () => {
    expect(maskSensitiveText('{"password": "s3cr3t", "nome": "Ana"}')).toBe(`{"password": "${REDACTED_VALUE}", "nome": "Ana"}`);
    expect(maskSensitiveText('usuario=ana&senha=1234')).toBe(`usuario=ana&senha=${REDACTED_VALUE}`);
    expect(maskSensitiveUrl('https://api.x/y?access_token=abc&page=2')).toBe(`https://api.x/y?access_token=${REDACTED_VALUE}&page=2`);
    expect(maskSensitiveText('csrf_tokenizer=1')).toBe('csrf_tokenizer=1');
  });

  it('mascara CPF no caminho e na query da URL', () => {
    expect(maskSensitiveUrl('https://api.x/clientes/12345678909?cpf=987.654.321-00'))
      .toBe('https://api.x/clientes/123.***.***-09?cpf=987.***.***-00');
  });
});

describe('máscara LGPD — headers', () => {
  it('reconhece headers de credencial sem diferenciar maiúsculas', () => {
    expect(isSensitiveHeaderName(' Authorization ')).toBe(true);
    expect(isSensitiveHeaderName('X-API-Key')).toBe(true);
    expect(isSensitiveHeaderName('Content-Type')).toBe(false);
  });

  it('troca o valor dos headers sensíveis e mascara o texto dos outros', () => {
    expect(maskSensitiveHeaders([
      { name: 'Cookie', value: 'sessao=abc' },
      { name: 'X-Cliente', value: '123.456.789-09' },
      { name: 'Accept', value: 'application/json' },
    ])).toEqual([
      { name: 'Cookie', value: REDACTED_VALUE },
      { name: 'X-Cliente', value: '123.***.***-09' },
      { name: 'Accept', value: 'application/json' },
    ]);
  });
});

describe('máscara LGPD — cURL, regra e HAR', () => {
  const curl = {
    url: 'https://api.x/clientes?cpf=12345678909',
    method: 'POST',
    headers: [{ name: 'Authorization', value: `Bearer ${JWT}` }, { name: 'Content-Type', value: 'application/json' }],
    body: '{"cpf":"123.456.789-09"}',
  };

  it('mascara URL, headers e body do cURL sem alterar o original', () => {
    const command = buildCurlCommand(maskCurlRequest(curl));
    expect(command).toContain(`Authorization: ${REDACTED_VALUE}`);
    expect(command).toContain('cpf=123.***.***-09');
    expect(command).toContain('{"cpf":"123.***.***-09"}');
    expect(command).not.toContain(JWT);
    expect(curl.headers[0].value).toBe(`Bearer ${JWT}`);
  });

  it('na regra exportada só o cURL muda (casamento e resposta continuam iguais)', () => {
    const rule = { id: 'r1', match: { url: 'https://api.x/clientes/12345678909' }, curl } as unknown as Rule;
    const masked = maskRuleCurl(rule);
    expect(masked.match).toBe(rule.match);
    expect(masked.curl?.headers[0].value).toBe(REDACTED_VALUE);
    expect(maskRuleCurl({ id: 'r2' } as Rule)).toEqual({ id: 'r2' });
  });

  const exchange: CapturedExchange = {
    id: 'x1', tabId: 1, source: 'page', resourceType: 'fetch', startedAt: 0, durationMs: 5,
    request: { url: 'https://api.x/clientes?cpf=12345678909', method: 'GET', headers: [{ name: 'Authorization', value: 'Bearer abc' }], hasBody: false },
    response: {
      status: 200, statusText: 'OK', mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false,
      headers: [{ name: 'Set-Cookie', value: 'sessao=abc' }],
    },
  };
  const bodies = new Map([['x1', { id: 'x1', responseBody: '{"cpf":"12345678909"}' }]]);

  it('HAR com mask: URL, query, headers e body mascarados', () => {
    const har = JSON.stringify(buildHarFromExchanges([exchange], bodies, '1.0.0', { maskSensitiveData: true }));
    expect(har).not.toContain('12345678909');
    expect(har).not.toContain('Bearer abc');
    expect(har).not.toContain('sessao=abc');
    expect(har).toContain('123.***.***-09');
    expect(har).toContain(REDACTED_VALUE);
  });

  it('HAR sem mask sai original, e maskCapturedExchange não altera a gravação', () => {
    const har = JSON.stringify(buildHarFromExchanges([exchange], bodies, '1.0.0'));
    expect(har).toContain('12345678909');
    expect(har).toContain('Bearer abc');
    maskCapturedExchange(exchange);
    expect(exchange.request.headers[0].value).toBe('Bearer abc');
  });
});
