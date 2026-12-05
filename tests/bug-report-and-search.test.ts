import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BUG_REPORT_FILE_NAMES, BUG_REPORT_MARKDOWN_LIST_LIMIT, DEFAULT_BUG_REPORT_INCLUSIONS, buildBugReportConsoleText, buildBugReportMarkdown,
  buildBugReportZipEntries, convertSessionNetworkToExchanges, escapeMarkdownTableCell, formatMarkdownInlineCode, getFailedRequests,
  maskBugReportData, type BugReportData,
} from '../src/shared/bug-report';
import { setCurrentLanguage } from '../src/shared/i18n';
import { REDACTED_VALUE } from '../src/shared/sensitive-data';
import { getSessionUserActions } from '../src/shared/session-actions';
import type { SessionDomEvent } from '../src/shared/session-recording';
import {
  DEFAULT_TRAFFIC_SEARCH_LIMITS, createTrafficSearchMatcher, findTrafficSearchHits, getTrafficSearchSnippet, isTrafficSearchQueryReady,
  runTrafficSearch, searchCapturedExchange, type TrafficSearchMatcher, type TrafficSearchResult,
} from '../src/shared/traffic-search';
import type { CapturedExchange, CapturedExchangeBodies } from '../src/shared/types';
import { NETWORK_FAILURE_ERROR } from '../src/shared/types';
import { buildZipArchive, getCrc32 } from '../src/shared/zip';

const START = 1_733_000_000_000;

beforeEach(() => setCurrentLanguage('pt-BR'));

function makeExchange(partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'x1', tabId: 7, source: 'page', resourceType: 'fetch', startedAt: START, durationMs: 40,
    request: { url: 'https://api.test/pedidos?page=1', method: 'GET', headers: [{ name: 'Accept', value: 'application/json' }], hasBody: false },
    response: {
      status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }], mimeType: 'application/json',
      hasBody: true, isBinary: false, bodyTruncated: false,
    },
    ...partial,
  };
}

function makeReportData(partial: Partial<BugReportData> = {}): BugReportData {
  const failing = makeExchange({
    id: 'x2', request: { url: 'https://api.test/checkout?cpf=12345678909', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer abc.def' }], hasBody: true },
    response: { status: 500, statusText: 'Internal Server Error', headers: [], mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false },
  });
  const exchanges = [makeExchange(), failing];
  return {
    summary: 'Total zera com cupom',
    expected: 'Total com desconto',
    obtained: 'Total R$ 0,00',
    steps: '1. Abrir https://loja.test/\nClicar em botão "Aplicar"\n\n- Ver o total',
    environment: {
      pageUrl: 'https://loja.test/carrinho', pageTitle: 'Carrinho', browser: 'Brave 131.0.0.0', os: 'Linux 6.1 x86',
      extensionVersion: '0.3.2', isExtensionEnabled: true, activeEnvironmentName: 'Homologação',
      activeEnvironmentVariables: [{ name: 'baseUrl', value: 'https://hml.loja.test' }], generatedAt: START,
    },
    rules: [{ name: 'Cupom | 50%', groupName: 'Checkout', mode: 'modify', engine: 'CDP', urlPattern: '/checkout', matchType: 'contains' }],
    failedRequests: getFailedRequests(exchanges),
    assertionFailures: [{ assertionName: 'Checkout 2xx', method: 'POST', url: 'https://api.test/checkout', reasons: ['status 2xx — veio 500'] }],
    consoleEntries: [
      { at: START + 100, level: 'log', source: 'console', text: 'carregou' },
      { at: START + 200, level: 'error', source: 'console', text: 'TypeError: total is undefined' },
      { at: START + 300, level: 'error', source: 'rejection', text: 'falha no token=segredo' },
    ],
    consoleSource: 'session',
    exchanges,
    bodiesById: new Map([['x2', { id: 'x2', requestBody: '{"cpf":"123.456.789-09"}', responseBody: '{"erro":"boom"}' }]]),
    ...partial,
  };
}

// ───────────────────────────── ZIP ─────────────────────────────

function hasCommand(command: string): boolean {
  return spawnSync('which', [command]).status === 0;
}

describe('ZIP mínimo', () => {
  it('CRC-32 bate com o valor de referência', () => {
    expect(getCrc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(getCrc32(new Uint8Array())).toBe(0);
  });

  it('estrutura: assinaturas, nomes UTF-8 e diretório central com a contagem certa', async () => {
    const zip = await buildZipArchive([{ name: 'RELATÓRIO.md', data: 'olá' }, { name: 'b.bin', data: new Uint8Array([0, 1, 2]) }], { compress: false });
    const view = new DataView(zip.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true) & 0x0800).toBe(0x0800);
    const end = zip.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
    expect(view.getUint32(view.getUint32(end + 16, true), true)).toBe(0x02014b50);
  });

  const zipTool = hasCommand('unzip') ? 'unzip' : hasCommand('python3') ? 'python3' : undefined;
  it.skipIf(!zipTool).each([true, false])('arquivo válido (compress=%s): passa no teste de integridade e o conteúdo volta igual', async (compress) => {
    const markdown = `# Relatório\n\n${'linha repetida para comprimir bem\n'.repeat(200)}ação ✓`;
    const binary = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 256);
    const zip = await buildZipArchive([
      { name: 'RELATORIO.md', data: markdown, modifiedAt: new Date(2026, 11, 4, 10, 30, 20) },
      { name: 'pasta/print.png', data: binary },
      { name: 'vazio.txt', data: '' },
    ], { compress });
    const dir = mkdtempSync(path.join(tmpdir(), 'webhutt-zip-'));
    try {
      const file = path.join(dir, 'pacote.zip');
      writeFileSync(file, zip);
      if (zipTool === 'unzip') {
        const test = spawnSync('unzip', ['-t', file], { encoding: 'utf8' });
        expect(test.status, test.stdout + test.stderr).toBe(0);
        expect(test.stdout).toContain('No errors detected');
        expect(execFileSync('unzip', ['-p', file, 'RELATORIO.md'], { encoding: 'utf8' })).toBe(markdown);
        expect(new Uint8Array(execFileSync('unzip', ['-p', file, 'pasta/print.png']))).toEqual(binary);
        const listing = execFileSync('unzip', ['-v', file], { encoding: 'utf8' });
        expect(listing).toContain(compress ? 'Defl' : 'Stored');
      } else {
        const script = 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; sys.stdout.write(z.read("RELATORIO.md").decode())';
        expect(execFileSync('python3', ['-I', '-c', script, file], { encoding: 'utf8' })).toBe(markdown);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('com compressão, texto repetido fica menor que sem', async () => {
    const entries = [{ name: 'a.txt', data: 'abc'.repeat(5000) }];
    const stored = await buildZipArchive(entries, { compress: false });
    const deflated = await buildZipArchive(entries, { compress: true });
    expect(deflated.length).toBeLessThan(stored.length / 5);
  });
});

// ───────────────────────────── Markdown do relatório ─────────────────────────────

describe('relatório de bug: Markdown', () => {
  it('tem as seções na ordem, passos numerados, tabela de erros e regras ativas', () => {
    const markdown = buildBugReportMarkdown(makeReportData(), DEFAULT_BUG_REPORT_INCLUSIONS);
    const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(headings).toEqual([
      'Resumo', 'Passos para reproduzir', 'Resultado esperado', 'Resultado obtido', 'Ambiente', 'Requisições com erro (1)', 'Regras ativas (1)',
    ]);
    expect(markdown).toMatch(/^# Bug: Total zera com cupom$/m);
    expect(markdown).toContain('1. Abrir https://loja.test/\n2. Clicar em botão "Aplicar"\n3. Ver o total');
    expect(markdown).toContain('| POST | 500 Internal Server Error | https://api.test/checkout?cpf=12345678909 | 40 ms |');
    expect(markdown).toContain('- **Cupom \\| 50%** · grupo Checkout · modify · CDP · contains `/checkout`');
    expect(markdown).toContain('**Erros e avisos do console (2)**');
    expect(markdown).toContain('`TypeError: total is undefined`');
    expect(markdown).not.toContain('carregou'); // log comum não entra no Markdown
    expect(markdown).toContain('**Asserções com falha (1)**');
    expect(markdown).toContain('- **Ambiente ativo:** Homologação');
    expect(markdown).toContain('- **Navegador:** Brave 131.0.0.0');
    expect(markdown).not.toMatch(/\n{3,}/);
  });

  it('respeita as caixas desmarcadas e mostra o aviso de console não gravado', () => {
    const markdown = buildBugReportMarkdown(makeReportData({ consoleSource: 'none', consoleEntries: [] }), {
      ...DEFAULT_BUG_REPORT_INCLUSIONS, rules: false, failedRequests: false, environment: false, assertions: false,
    });
    expect(markdown).not.toContain('## Regras ativas');
    expect(markdown).not.toContain('## Requisições com erro');
    expect(markdown).not.toContain('Ambiente ativo');
    expect(markdown).not.toContain('Asserções com falha');
    expect(markdown).toContain('**Erros e avisos do console**\n\n_Console não gravado: a aba não estava gravando sessão._');
    expect(markdown).toContain('## Ambiente'); // URL, navegador e sistema vão sempre
  });

  it('campos vazios viram texto de exemplo e o título cai para a página', () => {
    const markdown = buildBugReportMarkdown(makeReportData({ summary: '', expected: '', obtained: ' ', steps: '' }), DEFAULT_BUG_REPORT_INCLUSIONS);
    expect(markdown).toMatch(/^# Bug: Carrinho$/m);
    expect(markdown).toContain('_Descreva o problema em uma ou duas frases._');
    expect(markdown).toContain('_Passos não informados._');
  });

  it('lista longa: corta no limite e avisa quantas ficaram no .zip', () => {
    const exchanges = Array.from({ length: BUG_REPORT_MARKDOWN_LIST_LIMIT + 5 }, (_, i) =>
      makeExchange({ id: `e${i}`, error: NETWORK_FAILURE_ERROR, response: undefined }));
    const failedRequests = getFailedRequests(exchanges);
    expect(failedRequests[0].error).toMatch(/^Falha de rede/);
    const markdown = buildBugReportMarkdown(makeReportData({ failedRequests, exchanges }), DEFAULT_BUG_REPORT_INCLUSIONS);
    expect(markdown).toContain('…e mais 5 (lista completa no .zip).');
  });

  it('em inglês, as seções mudam de idioma', () => {
    setCurrentLanguage('en');
    const markdown = buildBugReportMarkdown(makeReportData(), DEFAULT_BUG_REPORT_INCLUSIONS);
    expect(markdown).toContain('## Steps to reproduce');
    expect(markdown).toContain('## Failed requests (1)');
  });

  it('escapa célula de tabela e código inline com crase', () => {
    expect(escapeMarkdownTableCell('a|b\nc')).toBe('a\\|b c');
    expect(formatMarkdownInlineCode('x `y` z')).toBe('``x `y` z``');
    expect(formatMarkdownInlineCode('`a')).toBe('`` `a ``');
  });

  it('Máscara LGPD: CPF, Bearer e token somem do Markdown, do HAR e do console', () => {
    const data = maskBugReportData(makeReportData({ summary: 'CPF 123.456.789-09 não salva' }));
    const markdown = buildBugReportMarkdown(data, DEFAULT_BUG_REPORT_INCLUSIONS);
    expect(markdown).not.toContain('12345678909');
    expect(markdown).not.toContain('123.456.789-09');
    expect(markdown).toContain('123.***.***-09');
    expect(markdown).not.toContain('segredo');
    const entries = buildBugReportZipEntries(data, DEFAULT_BUG_REPORT_INCLUSIONS, { creatorVersion: '0.3.2' });
    const har = String(entries.find((entry) => entry.name === BUG_REPORT_FILE_NAMES.har)?.data);
    expect(har).not.toContain('abc.def');
    expect(har).toContain(REDACTED_VALUE);
    expect(har).not.toContain('123.456.789-09');
    expect(String(entries.find((entry) => entry.name === BUG_REPORT_FILE_NAMES.console)?.data)).not.toContain('segredo');
  });

  it('arquivos do .zip: RELATORIO.md primeiro, anexos conforme as caixas, e a lista de anexos no Markdown', () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const entries = buildBugReportZipEntries(makeReportData(), DEFAULT_BUG_REPORT_INCLUSIONS, {
      screenshotPng: png, rulesJson: [{ id: 'r1' }], creatorVersion: '0.3.2',
    });
    expect(entries.map((entry) => entry.name)).toEqual(['RELATORIO.md', 'trafego.har', 'print.png', 'console.txt', 'regras-ativas.json']);
    expect(String(entries[0].data)).toContain('## Anexos\n\n- `trafego.har`\n- `print.png`');
    const har = JSON.parse(String(entries[1].data));
    expect(har.log.entries).toHaveLength(2);
    expect(har.log.entries[1].response.content.text).toBe('{"erro":"boom"}');

    const withoutAttachments = buildBugReportZipEntries(makeReportData(), { ...DEFAULT_BUG_REPORT_INCLUSIONS, har: false, screenshot: false }, {
      screenshotPng: png, creatorVersion: '0.3.2',
    });
    expect(withoutAttachments.map((entry) => entry.name)).toEqual(['RELATORIO.md', 'console.txt']);
  });

  it('console.txt leva todas as mensagens com horário e nível', () => {
    const text = buildBugReportConsoleText(makeReportData().consoleEntries);
    expect(text.split('\n')).toHaveLength(3);
    expect(text).toContain('LOG: carregou');
    expect(text).toContain('REJECTION: falha no token=segredo');
  });

  it('rede da sessão vira requisições da Escuta (para o HAR sem Escuta)', () => {
    const { exchanges, bodiesById } = convertSessionNetworkToExchanges([
      { id: 'n1', source: 'page', resourceType: 'fetch', startedAt: START, method: 'GET', url: 'https://api.test/a', requestHeaders: [], status: 404, statusText: 'Not Found', responseBody: '{}' },
      { id: 'n2', source: 'cdp', resourceType: 'script', startedAt: START, method: 'GET', url: 'https://cdn.test/app.js', requestHeaders: [], error: 'net::ERR_FAILED' },
    ], 9);
    expect(exchanges[0]).toMatchObject({ tabId: 9, response: { status: 404, hasBody: true } });
    expect(exchanges[1].response).toBeUndefined();
    expect(bodiesById.get('n1')?.responseBody).toBe('{}');
    expect(getFailedRequests(exchanges).map((request) => request.status ?? request.error)).toEqual([404, 'net::ERR_FAILED']);
  });
});

// ───────────────────────────── passos da sessão ─────────────────────────────

describe('relatório de bug: passos tirados da sessão (rrweb)', () => {
  const snapshot: SessionDomEvent = {
    type: 2, timestamp: START + 10, data: {
      node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: 'html', childNodes: [
        { id: 3, type: 2, tagName: 'button', attributes: { id: 'acao' }, childNodes: [{ id: 4, type: 3, textContent: ' Salvar ' }] },
        { id: 5, type: 2, tagName: 'input', attributes: { type: 'text', placeholder: 'E-mail' } },
        { id: 6, type: 2, tagName: 'input', attributes: { type: 'checkbox', 'aria-label': 'Aceito os termos' } },
      ] }] },
    },
  };

  it('página aberta, cliques, digitação agrupada e caixa marcada', () => {
    const actions = getSessionUserActions([
      { type: 4, timestamp: START, data: { href: 'https://loja.test/cadastro' } },
      snapshot,
      { type: 3, timestamp: START + 20, data: { source: 5, id: 5, text: 'a' } },
      { type: 3, timestamp: START + 21, data: { source: 5, id: 5, text: 'ana@x.test' } },
      { type: 3, timestamp: START + 30, data: { source: 5, id: 6, text: 'on', isChecked: true } },
      { type: 3, timestamp: START + 40, data: { source: 2, type: 2, id: 3 } },
      { type: 3, timestamp: START + 41, data: { source: 2, type: 1, id: 3 } }, // mousedown não conta
      // Elemento novo (mutação) e clicado depois.
      { type: 3, timestamp: START + 50, data: { source: 0, adds: [{ parentId: 2, node: { id: 9, type: 2, tagName: 'a', attributes: { href: '/x' }, childNodes: [{ id: 10, type: 3, textContent: 'Voltar' }] } }] } },
      { type: 3, timestamp: START + 60, data: { source: 2, type: 2, id: 9 } },
      { type: 3, timestamp: START + 70, data: { source: 5, id: 5, text: '*****' } },
    ]);
    expect(actions.map((action) => action.text)).toEqual([
      'Abrir https://loja.test/cadastro',
      'Preencher campo "E-mail" com "ana@x.test"',
      'Marcar campo "Aceito os termos"',
      'Clicar em botão "Salvar"',
      'Clicar em link "Voltar"',
      'Preencher campo "E-mail"', // valor mascarado pelo rrweb não vai
    ]);
  });

  it('respeita o limite de passos e ignora clique em nó desconhecido sem quebrar', () => {
    const clicks = Array.from({ length: 10 }, (_, i): SessionDomEvent => ({ type: 3, timestamp: START + i, data: { source: 2, type: 2, id: 999 } }));
    const actions = getSessionUserActions(clicks, 4);
    expect(actions).toHaveLength(4);
    expect(actions[0].text).toBe('Clicar em um elemento da página');
  });
});

// ───────────────────────────── busca no conteúdo ─────────────────────────────

function getMatcher(text: string, options: { isRegex?: boolean; isCaseSensitive?: boolean } = {}): TrafficSearchMatcher {
  const created = createTrafficSearchMatcher({ text, isRegex: false, isCaseSensitive: false, ...options });
  if ('error' in created) throw new Error(created.error);
  return created.matcher;
}

describe('busca no conteúdo do tráfego', () => {
  it('texto comum é literal (sem caixa por padrão); regex e maiúsculas opcionais', () => {
    expect(getMatcher('a.b')('axb a.b A.B', 10)).toEqual([{ start: 4, end: 7 }, { start: 8, end: 11 }]);
    expect(getMatcher('A.B', { isCaseSensitive: true })('a.b A.B', 10)).toEqual([{ start: 4, end: 7 }]);
    expect(getMatcher('pedido-\\d+', { isRegex: true })('x pedido-48213 y', 10)).toEqual([{ start: 2, end: 14 }]);
    expect(getMatcher('x', {})('xxxx', 2)).toHaveLength(2);
  });

  it('regex inválida devolve o erro; casamento vazio não trava', () => {
    expect(createTrafficSearchMatcher({ text: '(', isRegex: true, isCaseSensitive: false })).toHaveProperty('error');
    expect(getMatcher('a*', { isRegex: true })('bab', 10)).toEqual([{ start: 1, end: 2 }]);
    expect(isTrafficSearchQueryReady({ text: ' a ', isRegex: false, isCaseSensitive: false })).toBe(false);
    expect(isTrafficSearchQueryReady({ text: 'ab', isRegex: false, isCaseSensitive: false })).toBe(true);
  });

  it('trecho com contexto, reticências e quebras de linha achatadas', () => {
    const text = `${'a'.repeat(60)}\n  ID-1\n${'b'.repeat(60)}`;
    const start = text.indexOf('ID-1');
    expect(getTrafficSearchSnippet(text, { start, end: start + 4 }, 5)).toEqual({ before: '…aa ', match: 'ID-1', after: ' bbbb…' });
  });

  it('diz onde casou: URL, header da requisição, bodies, header da resposta e mensagem de conexão', () => {
    const exchange = makeExchange({
      request: { url: 'https://api.test/pedidos/abc-123', method: 'POST', headers: [{ name: 'X-Pedido', value: 'abc-123' }], hasBody: true },
      response: {
        status: 201, statusText: 'Created', headers: [{ name: 'Location', value: '/pedidos/ABC-123' }], mimeType: 'application/json',
        hasBody: true, isBinary: false, bodyTruncated: false,
      },
    });
    const bodies: CapturedExchangeBodies = {
      id: 'x1', requestBody: '{"ref":"abc-123"}', responseBody: '{"id":"abc-123","outro":"abc-123"}',
      streamMessages: [{ direction: 'in', at: START, data: 'nada' }, { direction: 'in', at: START, data: 'abc-123 chegou' }],
    };
    const hits = findTrafficSearchHits(exchange, bodies, getMatcher('abc-123'));
    expect(hits.map((hit) => hit.location)).toEqual([
      { kind: 'url' }, { kind: 'requestHeader', name: 'X-Pedido' }, { kind: 'requestBody' },
      { kind: 'responseHeader', name: 'Location' }, { kind: 'responseBody' }, { kind: 'streamMessage', index: 1 },
    ]);
    expect(hits.find((hit) => hit.location.kind === 'responseBody')).toMatchObject({ count: 2, snippet: { match: 'abc-123' } });
    expect(findTrafficSearchHits(exchange, bodies, getMatcher('abc-123', { isCaseSensitive: true }))
      .some((hit) => hit.location.kind === 'responseHeader')).toBe(false);
  });

  it('body maior que o limite só é lido até o limite', () => {
    const exchange = makeExchange();
    const bodies = { id: 'x1', responseBody: `${'x'.repeat(100)}alvo` };
    const limits = { ...DEFAULT_TRAFFIC_SEARCH_LIMITS, maxFieldLength: 50 };
    expect(searchCapturedExchange(exchange, bodies, getMatcher('alvo'), limits)).toBeUndefined();
    expect(searchCapturedExchange(exchange, bodies, getMatcher('alvo'))?.hits[0].location).toEqual({ kind: 'responseBody' });
  });

  it('roda em lotes das mais novas para as mais antigas, lê bodies só de quem tem e para no limite', async () => {
    const exchanges = Array.from({ length: 10 }, (_, i) => makeExchange({
      id: `e${i}`, startedAt: START + i, request: { url: `https://api.test/${i}`, method: 'GET', headers: [], hasBody: false },
      response: i % 2 ? { status: 200, statusText: 'OK', headers: [], mimeType: 'text/plain', hasBody: true, isBinary: false, bodyTruncated: false } : undefined,
    }));
    const requestedIds: string[][] = [];
    const found: TrafficSearchResult[] = [];
    const progress: number[] = [];
    const outcome = await runTrafficSearch({
      exchanges,
      query: { text: 'segredo', isRegex: false, isCaseSensitive: false },
      batchSize: 3,
      limits: { ...DEFAULT_TRAFFIC_SEARCH_LIMITS, maxResults: 3 },
      getBodies: async (ids) => {
        requestedIds.push(ids);
        return new Map(ids.map((id) => [id, { id, responseBody: `body ${id} com segredo` }]));
      },
      onResults: (results) => found.push(...results),
      onProgress: (scanned) => progress.push(scanned),
    });
    expect(found.map((result) => result.exchangeId)).toEqual(['e9', 'e7', 'e5']);
    expect(requestedIds[0]).toEqual(['e9', 'e7']); // e8 não tem body gravado
    expect(outcome).toEqual({ scanned: 5, isLimitReached: true });
    expect(progress).toEqual([3, 5]);
  });

  it('cancelamento entre lotes e regex inválida rejeitada', async () => {
    const exchanges = Array.from({ length: 6 }, (_, i) => makeExchange({ id: `e${i}`, startedAt: START + i }));
    let batches = 0;
    const outcome = await runTrafficSearch({
      exchanges, query: { text: 'api', isRegex: false, isCaseSensitive: false }, batchSize: 2,
      getBodies: async () => { batches++; return new Map(); },
      onResults: () => undefined,
      isCancelled: () => batches >= 1,
    });
    expect(outcome.scanned).toBe(2);
    await expect(runTrafficSearch({
      exchanges, query: { text: '[', isRegex: true, isCaseSensitive: false }, getBodies: async () => new Map(), onResults: () => undefined,
    })).rejects.toThrow(SyntaxError);
  });
});
