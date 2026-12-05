import { describe, expect, it } from 'vitest';
import {
  buildCurlCommand, buildWindowsCmdCurlCommand, isWindowsCmdCurl, parseCurlCommand, parseCurlCommandWithWarnings, quoteForPosixShell,
  quoteForWindowsCmd, splitShellArguments,
} from '../src/shared/curl-parser';
import { buildRulePartialFromCurlRequest, guessMockContentType, normalizeMockStatus } from '../src/shared/curl-to-rule';
import {
  REQUEST_SNIPPET_FORMATS, buildAxiosSnippet, buildFetchSnippet, buildHttpieCommand, buildPowerShellCommand, buildRequestSnippet,
  quoteForPowerShell,
} from '../src/shared/request-snippets';
import { maskCurlRequest } from '../src/shared/sensitive-data';
import type { CurlRequest } from '../src/shared/types';

/** Formato bash do Chrome (Copy as cURL), com ANSI-C para o que tem caractere especial. */
const CHROME_BASH = `curl 'https://api.exemplo.com/v1/pedidos?page=2&q=a%20b' \\
  -H 'accept: application/json, text/plain, */*' \\
  -H 'accept-language: pt-BR,pt;q=0.9' \\
  -H 'content-type: application/json' \\
  -b 'sessao=abc123; tema=escuro' \\
  -H 'origin: https://app.exemplo.com' \\
  -H 'user-agent: Mozilla/5.0 (X11; Linux x86_64)' \\
  --data-raw $'{"nome":"Caf\\u00e9 d\\'Ávila","obs":"linha1\\nlinha2","ok":true}' \\
  --compressed`;

/** O mesmo pedido no formato cmd do Chrome (Copy as cURL (cmd)). */
const CHROME_CMD = 'curl ^"https://api.exemplo.com/v1/pedidos?page=2^&q=a^%^20b^" ^\n'
  + '  -H ^"accept: application/json, text/plain, */*^" ^\n'
  + '  -H ^"content-type: application/json^" ^\n'
  + '  -b ^"sessao=abc123; tema=escuro^" ^\n'
  + '  --data-raw ^"^{^\\^"nome^\\^":^\\^"Caf^é d\'^Ávila^\\^",^\\^"obs^\\^":^\\^"linha1^\n\nlinha2^\\^",^\\^"ok^\\^":true^}^" ^\n'
  + '  --compressed';

const EXPECTED_BODY = '{"nome":"Café d\'Ávila","obs":"linha1\nlinha2","ok":true}';

describe('parseCurlCommand — formatos do Chrome', () => {
  it('bash: $\'...\' com \\u, \\n e \\\' dentro; -b vira Cookie; --compressed é ignorado', () => {
    const request = parseCurlCommand(CHROME_BASH);
    expect(request.url).toBe('https://api.exemplo.com/v1/pedidos?page=2&q=a%20b');
    expect(request.method).toBe('POST');
    expect(request.body).toBe(EXPECTED_BODY);
    expect(request.headers).toContainEqual({ name: 'Cookie', value: 'sessao=abc123; tema=escuro' });
    expect(request.headers).toContainEqual({ name: 'content-type', value: 'application/json' });
    expect(request.headers.filter((h) => h.name.toLowerCase() === 'content-type')).toHaveLength(1);
  });

  it('cmd do Windows: ^", ^\\^", %^, ^& e a quebra de linha dentro do valor', () => {
    expect(isWindowsCmdCurl(CHROME_CMD)).toBe(true);
    const request = parseCurlCommand(CHROME_CMD);
    expect(request.url).toBe('https://api.exemplo.com/v1/pedidos?page=2&q=a%20b');
    expect(request.body).toBe(EXPECTED_BODY);
    expect(request.headers).toContainEqual({ name: 'Cookie', value: 'sessao=abc123; tema=escuro' });
  });

  it('cmd antigo (aspas comuns com ^\\^" dentro) e curl.exe', () => {
    const request = parseCurlCommand('curl.exe "https://x.com/a" -H "Accept: */*" --data-binary "^{^\\^"a^\\^":1^}"');
    expect(request).toMatchObject({ url: 'https://x.com/a', method: 'POST', body: '{"a":1}' });
  });

  it('bash com ^" literal num valor entre aspas simples não é confundido com cmd', () => {
    expect(isWindowsCmdCurl(`curl 'https://x.com' --data-raw '^"x'`)).toBe(false);
    expect(parseCurlCommand(`curl 'https://x.com' --data-raw '^"x'`).body).toBe('^"x');
  });

  it('continuação de linha com \\r\\n (colado do Windows num terminal bash)', () => {
    expect(splitShellArguments('curl \\\r\n  -H "a: b" \\\r\n  https://x.com')).toEqual(['curl', '-H', 'a: b', 'https://x.com']);
  });
});

describe('parseCurlCommand — opções', () => {
  it('-X depois do body manda no método; -d várias vezes junta com &', () => {
    const request = parseCurlCommand(`curl https://x.com/f -d a=1 -d 'b=2 3' -X PUT`);
    expect(request).toMatchObject({ method: 'PUT', body: 'a=1&b=2 3' });
    expect(request.headers).toEqual([{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }]);
  });

  it('--data-binary preserva quebras e bytes de controle; octal e \\x em $\'...\'', () => {
    const request = parseCurlCommand(`curl https://x.com/bin -H 'Content-Type: application/octet-stream' --data-binary $'\\x00\\001A\\nB'`);
    expect(request.body).toBe('\x00\x01A\nB');
  });

  it('--data-urlencode codifica o valor; -G leva os dados para a query', () => {
    const request = parseCurlCommand(`curl -G https://x.com/busca --data-urlencode 'q=café com leite' -d page=1`);
    expect(request).toMatchObject({ method: 'GET', url: 'https://x.com/busca?q=caf%C3%A9%20com%20leite&page=1', body: undefined });
  });

  it('--url-query, --oauth2-bearer, -r e -e', () => {
    const request = parseCurlCommand(`curl 'https://x.com/a?x=1' --url-query y=2 --oauth2-bearer tok -r 0-99 -e https://ref.com`);
    expect(request.url).toBe('https://x.com/a?x=1&y=2');
    expect(request.headers).toEqual([
      { name: 'Authorization', value: 'Bearer tok' },
      { name: 'Range', value: 'bytes=0-99' },
      { name: 'Referer', value: 'https://ref.com' },
    ]);
  });

  it('-u em UTF-8; vários -b viram um Cookie; "Nome;" é header vazio e "Nome:" não entra', () => {
    const request = parseCurlCommand(`curl -u 'joão:sé' -b a=1 -b 'b=2' -H 'X-Vazio;' -H 'X-Remove:' https://x.com`);
    expect(request.headers).toEqual([
      { name: 'Authorization', value: 'Basic ' + Buffer.from('joão:sé').toString('base64') },
      { name: 'X-Vazio', value: '' },
      { name: 'Cookie', value: 'a=1; b=2' },
    ]);
  });

  it('opções com valor que não mudam a requisição não roubam a URL', () => {
    const request = parseCurlCommand(`curl --retry-delay 2 --max-redirs 3 -o /dev/null -w '%{http_code}' --proxy-user u:p https://x.com/ok -sSL`);
    expect(request.url).toBe('https://x.com/ok');
  });

  it('avisa o que lê de arquivo e as URLs extras (e deixa de fora)', () => {
    const result = parseCurlCommandWithWarnings(`curl https://x.com/a https://x.com/b -d @corpo.json -b cookies.txt -F 'foto=@a.png' -F nome=ana -H @headers.txt`);
    expect(result.warnings.sort()).toEqual(['cookieFile', 'dataFile', 'extraUrls', 'formFile', 'headerFile']);
    expect(result.request.url).toBe('https://x.com/a');
    expect(result.request.body).toContain('name="nome"');
    expect(result.request.body).not.toContain('foto');
    expect(result.request.headers.some((h) => h.name === 'Cookie')).toBe(false);
  });

  it('--data-raw com @ no começo é texto, não arquivo', () => {
    expect(parseCurlCommandWithWarnings(`curl https://x.com --data-raw '@ana'`)).toMatchObject({ request: { body: '@ana' }, warnings: [] });
  });

  it('--json marca JSON e manda POST', () => {
    const request = parseCurlCommand(`curl --json '{"a":1}' https://x.com`);
    expect(request.method).toBe('POST');
    expect(request.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }, { name: 'Accept', value: 'application/json' }]);
  });
});

describe('cURL de volta (bash e cmd)', () => {
  const tricky: CurlRequest = {
    url: "https://x.com/a?b='c'&d=%20&e=!x",
    method: 'PATCH',
    headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'X-Aspas', value: `it's "quoted" \\ ^ % & | < > $HOME` }],
    body: '{"texto":"linha 1\nlinha 2\ttab","zero":"\u0000","emoji":"😀","pct":"100%PATH%"}',
  };

  it('bash usa aspas simples, e $\'...\' quando há caractere de controle', () => {
    expect(quoteForPosixShell("it's")).toBe(`'it'\\''s'`);
    expect(quoteForPosixShell('a\nb\u0001')).toBe(`$'a\\nb\\u0001'`);
  });

  it('cmd escapa como o Chrome', () => {
    expect(quoteForWindowsCmd('a "b" 50%x\n')).toBe('^"a ^\\^"b^\\^" 50^%^x^\n\n^"');
  });

  it.each([
    ['bash', buildCurlCommand],
    ['cmd', buildWindowsCmdCurlCommand],
  ])('ida e volta pelo parser (%s) com aspas, escapes, quebras, binário e unicode', (_name, build) => {
    expect(parseCurlCommand(build(tricky))).toEqual(tricky);
  });

  it('GET sem body não leva -X', () => {
    expect(buildCurlCommand({ url: 'https://x.com', method: 'GET', headers: [] })).toBe(`curl 'https://x.com'`);
  });
});

describe('Copiar como: fetch, axios, HTTPie, PowerShell', () => {
  const jsonRequest: CurlRequest = {
    url: 'https://api.x.com/itens?id=1',
    method: 'POST',
    headers: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Authorization', value: 'Bearer "tok"' },
      { name: 'Cookie', value: 'a=1' },
      { name: 'Referer', value: 'https://app.x.com/' },
      { name: 'Content-Length', value: '12' },
      { name: ':authority', value: 'api.x.com' },
    ],
    body: '{"nome":"Zé","tags":["a"]}',
  };

  it('fetch roda e monta a mesma requisição (JSON como objeto; cookie → credentials; referer → referrer)', async () => {
    const code = buildFetchSnippet(jsonRequest);
    const calls: Array<[string, RequestInit]> = [];
    const fakeFetch = async (url: string, init: RequestInit) => { calls.push([url, init]); return {}; };
    await new Function('fetch', `return (async () => { ${code} })();`)(fakeFetch);
    const [url, init] = calls[0];
    expect(url).toBe(jsonRequest.url);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer "tok"' });
    expect(JSON.parse(init.body as string)).toEqual({ nome: 'Zé', tags: ['a'] });
    expect(init.referrer).toBe('https://app.x.com/');
    expect(init.credentials).toBe('include');
    expect(code).toContain('JSON.stringify({');
  });

  it('fetch de GET simples é uma linha; body que não é JSON vai como string', async () => {
    expect(buildFetchSnippet({ url: 'https://x.com', method: 'GET', headers: [] })).toBe('const response = await fetch("https://x.com");');
    const code = buildFetchSnippet({ url: 'https://x.com', method: 'PUT', headers: [], body: 'a=1&b="2"\n</script>' });
    const calls: Array<[string, RequestInit]> = [];
    await new Function('fetch', `return (async () => { ${code} })();`)(async (url: string, init: RequestInit) => { calls.push([url, init]); });
    expect(calls[0][1].body).toBe('a=1&b="2"\n</script>');
  });

  it('axios roda e monta a mesma requisição (cookie fica: no Node ele vale)', async () => {
    const code = buildAxiosSnippet(jsonRequest);
    const calls: unknown[] = [];
    await new Function('axios', `return (async () => { ${code} })();`)(async (config: unknown) => { calls.push(config); });
    expect(calls[0]).toEqual({
      method: 'post', url: jsonRequest.url,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer "tok"', Cookie: 'a=1', Referer: 'https://app.x.com/' },
      data: { nome: 'Zé', tags: ['a'] },
    });
  });

  it('HTTPie: --raw com o body, header vazio como "Nome;"', () => {
    const command = buildHttpieCommand({ url: "https://x.com/a?b='c'", method: 'POST', headers: [{ name: 'X-A', value: "it's" }, { name: 'X-Vazio', value: '' }], body: 'a\nb' });
    expect(command).toBe(`http --raw $'a\\nb' POST 'https://x.com/a?b='\\''c'\\''' \\\n  'X-A:it'\\''s' \\\n  'X-Vazio;'`);
    expect(splitShellArguments(command)).toEqual(['http', '--raw', 'a\nb', 'POST', "https://x.com/a?b='c'", "X-A:it's", 'X-Vazio;']);
  });

  it('PowerShell: aspas simples dobradas (inclusive as tipográficas), Content-Type e User-Agent nos parâmetros', () => {
    expect(quoteForPowerShell("d'Ávila ‘x’ $env:HOME")).toBe("'d''Ávila ‘‘x’’ $env:HOME'");
    const command = buildPowerShellCommand({
      url: 'https://x.com/a', method: 'POST', body: "{\"a\":\"it's\"}",
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'User-Agent', value: 'teste' }, { name: 'X-Id', value: '1' }],
    });
    expect(command).toBe([
      '$headers = @{',
      "  'X-Id' = '1'",
      '}',
      "$response = Invoke-WebRequest -UseBasicParsing -Uri 'https://x.com/a' `",
      "  -Method 'POST' `",
      '  -Headers $headers `',
      "  -ContentType 'application/json' `",
      "  -UserAgent 'teste' `",
      `  -Body '{"a":"it''s"}'`,
    ].join('\n'));
  });

  it('todos os formatos saem com a Máscara LGPD aplicada antes (sem o token original)', () => {
    const secret = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc';
    const request: CurlRequest = { url: 'https://x.com/c?cpf=12345678909', method: 'GET', headers: [{ name: 'Authorization', value: secret }] };
    for (const format of REQUEST_SNIPPET_FORMATS) {
      const text = buildRequestSnippet(maskCurlRequest(request), format.id);
      expect(text, format.id).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(text, format.id).not.toContain('12345678909');
    }
  });
});

describe('cURL → regra', () => {
  const request: CurlRequest = { url: 'https://api.x.com/v1/itens?page=2', method: 'GET', headers: [{ name: 'Accept', value: '*/*' }] };

  it('regra que casa: URL sem query (contém) + método; não muda nada até editar', () => {
    const partial = buildRulePartialFromCurlRequest(request, { kind: 'match' });
    expect(partial).toMatchObject({
      name: 'GET /v1/itens', mode: 'modify', engine: 'page', scope: { type: 'global' },
      match: { url: 'https://api.x.com/v1/itens', matchType: 'contains', methods: ['GET'] },
      response: { status: undefined, headers: [], body: { type: 'none' } },
      curl: request,
    });
    expect(partial.curl).not.toBe(request);
  });

  it('mock: status, body e Content-Type adivinhado', () => {
    const partial = buildRulePartialFromCurlRequest(request, { kind: 'mock', mockStatus: 201, mockBody: '{"ok":true}' });
    expect(partial.mode).toBe('mock');
    expect(partial.response).toEqual({
      status: 201, headers: [{ name: 'Content-Type', value: 'application/json' }], body: { type: 'replace', content: '{"ok":true}' },
    });
    expect(buildRulePartialFromCurlRequest(request, { kind: 'mock', mockStatus: 9999 }).response)
      .toEqual({ status: 200, headers: [], body: { type: 'none' } });
  });

  it('adivinha o Content-Type e valida o status', () => {
    expect(guessMockContentType('[1,2]')).toBe('application/json');
    expect(guessMockContentType('{quebrado')).toBe('text/plain; charset=utf-8');
    expect(guessMockContentType('<!doctype html><p>x')).toBe('text/html; charset=utf-8');
    expect(guessMockContentType('<?xml version="1.0"?><a/>')).toBe('application/xml');
    expect(normalizeMockStatus(404)).toBe(404);
    expect(normalizeMockStatus(Number.NaN)).toBe(200);
    expect(normalizeMockStatus(99)).toBe(200);
  });
});
