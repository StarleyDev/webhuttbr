// Teste ponta a ponta: carrega dist/ num Chromium (Brave/Chrome) real e confere os motores.
// Uso: npm run build && node scripts/e2e.mjs [caminho-do-navegador]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const browserPath = process.argv[2] ?? process.env.BROWSER_PATH ?? '/usr/bin/brave';
const extensionPath = path.resolve('dist');
const results = [];
const screenshotDir = process.env.SCREENSHOT_DIR ?? tmpdir();

function check(name, condition, detail = '') {
  results.push({ name, ok: !!condition });
  console.log(`${condition ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// Protobuf escrito à mão (sem dependência) para o servidor de gRPC-web.
const pbVarint = (value) => {
  const out = [];
  let rest = BigInt(value);
  while (rest >= 0x80n) { out.push(Number(rest & 0x7fn) | 0x80); rest >>= 7n; }
  out.push(Number(rest));
  return Buffer.from(out);
};
const pbField = (number, wireType, payload) =>
  Buffer.concat([pbVarint(number * 8 + wireType), wireType === 2 ? Buffer.concat([pbVarint(payload.length), payload]) : payload]);
const pbString = (number, text) => pbField(number, 2, Buffer.from(text));
const pbInt = (number, value) => pbField(number, 0, pbVarint(value));
const grpcFrame = (flag, payload) => {
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
};
// shop.v1.Product { id = 1; name = 2; price = 3 (Money { cents = 1; currency = 2 }); status = 7 }
const pbProduct = (id, name, cents, currency, status) =>
  Buffer.concat([pbString(1, id), pbString(2, name), pbField(3, 2, Buffer.concat([pbInt(1, cents), pbInt(2, currency)])), pbInt(7, status)]);
let grpcServerHits = 0;
/** Abre uma etapa do editor de regra (Quando, Requisição, Resposta, Sequência, Avançado): só a aberta aparece. */
async function openEditorStep(page, step) {
  await page.click(`.editor-steps [data-step="${step}"]`);
  await delay(80);
}

/**
 * Campo de código (CodeMirror, src/panel/code-field.ts): espera o editor montar (o bundle carrega sob
 * demanda) e usa a API do contêiner `[data-code-field]` para trocar o valor como uma digitação.
 */
async function waitForCodeField(page, selector) {
  await page.waitForFunction((sel) => !!document.querySelector(sel)?.querySelector('.cm-editor'), { timeout: 8000 }, selector);
}
async function setCodeFieldValue(page, selector, value) {
  await waitForCodeField(page, selector);
  await page.evaluate((sel, text) => {
    const field = document.querySelector(sel).webHuttBrCodeField;
    field.setValue('');
    field.insertTextAtCursor(text);
  }, selector, value);
}
async function getCodeFieldValue(page, selector) {
  return page.evaluate((sel) => document.querySelector(sel)?.webHuttBrCodeField?.getValue() ?? null, selector);
}

/** Escolhe o filtro da lista pelos chips (os extras ficam atrás de "+N filtros"). */
async function selectRuleListFilter(page, filter) {
  await page.evaluate((value) => {
    if (!document.querySelector(`#rule-filter-chips [data-filter="${value}"]`)) document.getElementById('rule-filter-more')?.click();
    document.querySelector(`#rule-filter-chips [data-filter="${value}"]`)?.click();
  }, filter);
  await delay(80);
}

// Conexões que chegaram ao servidor de verdade (o mock criado da escuta não pode conectar).
let wsRealConnections = 0;
let sseRealConnections = 0;
// CORS (API em localhost sem liberação), rastreador falso e página dos Testes da página (imagem e fonte contadas).
let corsPageFontHits = 0;
let corsTrackerHits = 0;
function handleCorsAndPageTestRoutes(req, res, url) {
  if (url.pathname === '/pt-page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="pt"><head><title>testes da página</title>'
      + '<style>@font-face { font-family: Teste; src: url(/pt/font.woff2); } h1 { font-family: Teste, sans-serif; }</style></head>'
      + '<body><h1 id="h">Salvar</h1><p id="p">Olá <b>mundo</b> 42</p><input id="campo" value="Campo">'
      + '<code id="codigo">codigo</code><img id="img" src="/pt/img.svg" alt="logo"></body></html>');
    return true;
  }
  if (url.pathname === '/pt/img.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="red"/></svg>');
    return true;
  }
  if (url.pathname === '/pt/font.woff2') {
    corsPageFontHits++;
    res.writeHead(200, { 'content-type': 'font/woff2' });
    res.end('nao-e-fonte');
    return true;
  }
  if (url.pathname === '/cors/api') {
    // API sem CORS nenhum: GET sem Access-Control-Allow-Origin, OPTIONS com 405.
    res.writeHead(req.method === 'OPTIONS' ? 405 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method }));
    return true;
  }
  if (url.pathname.startsWith('/tracker/')) {
    corsTrackerHits++;
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end('{"tracked":true}');
    return true;
  }
  return false;
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (handleCorsAndPageTestRoutes(req, res, url)) return;
  if (url.pathname === '/session-page') {
    // Página da gravação de sessão: senha, CPF no texto e um botão que faz fetch e console.error.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>sessão</title><h1>Cadastro</h1><p>CPF 123.456.789-09</p>'
      + '<input id="senha" type="password"><button id="acao">Salvar</button><button id="quebra">Quebrar</button><p id="saida"></p>'
      + '<script>document.getElementById("acao").onclick = async () => { const r = await fetch("/api/data?origem=sessao");'
      + ' document.getElementById("saida").textContent = (await r.json()).user.name; console.error("erro de teste da sessão", { codigo: 42 }); };'
      + ' document.getElementById("quebra").onclick = () => setTimeout(() => { throw new Error("erro nao tratado de teste"); });</script>');
  } else if (url.pathname === '/persona-page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>persona</title><h1>Loja</h1>');
  } else if (url.pathname === '/persona/login') {
    // Login de teste: cookie de sessão HttpOnly (o JS da página não vê) e um cookie comum.
    const user = url.searchParams.get('user') ?? 'anonimo';
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': [`sid=${user}; Path=/; HttpOnly`, 'theme=dark; Path=/'] });
    res.end(JSON.stringify({ user }));
  } else if (url.pathname === '/ff-page') {
    // Página com "SDKs" de flags: busca do LaunchDarkly (evalx), streaming SSE (put) e Unleash Frontend API.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>carregando</title><pre id="ld"></pre><pre id="un"></pre><pre id="ld-stream"></pre><script>'
      + 'Promise.all([fetch("/sdk/evalx/env-e2e/contexts/eyJrZXkiOiJhbmEifQ").then((r) => r.json()), fetch("/api/frontend?appName=e2e").then((r) => r.json())])'
      + '.then(([ld, un]) => { const find = (name) => un.toggles.find((t) => t.name === name);'
      + ' document.getElementById("ld").textContent = JSON.stringify({ checkout: ld["new-checkout"].value, banner: ld["banner.text"].value });'
      + ' document.getElementById("un").textContent = JSON.stringify({ newUi: find("new-ui") ? find("new-ui").enabled : false, dark: find("dark-mode") ? find("dark-mode").enabled : false });'
      + ' document.title = "pronto"; });'
      + 'const es = new EventSource("/eval/env-e2e/eyJrZXkiOiJhbmEifQ"); es.addEventListener("put", (e) => { document.getElementById("ld-stream").textContent = String(JSON.parse(e.data)["new-checkout"].value); es.close(); });'
      + '</script>');
  } else if (url.pathname.startsWith('/sdk/evalx/env-e2e/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      'new-checkout': { value: false, variation: 1, version: 42, flagVersion: 7, trackEvents: false, reason: { kind: 'FALLTHROUGH' } },
      'banner.text': { value: 'Bem-vindo', variation: 0, version: 42, flagVersion: 3 },
    }));
  } else if (url.pathname.startsWith('/eval/env-e2e/')) {
    // Streaming do LaunchDarkly: o `put` traz o mapa inteiro de flags.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`event: put\ndata: ${JSON.stringify({ 'new-checkout': { value: false, variation: 1, version: 42 } })}\n\n`);
    setTimeout(() => res.end(), 3000);
  } else if (url.pathname === '/api/frontend') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ toggles: [
      { name: 'new-ui', enabled: true, impressionData: false, impression_data: false, variant: { name: 'blue', enabled: true, feature_enabled: true } },
    ] }));
  } else if (url.pathname === '/analytics-page') {
    // Inspetor de analytics: página "com" GA4 (o caminho /g/collect vale em qualquer domínio, como no GTM do servidor).
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>analytics</title><h1>Loja</h1>');
  } else if (url.pathname === '/g/collect') {
    // Imita o coletor do GA4: 204; `en=erro_teste` responde 500 (disparo com falha).
    req.resume();
    req.on('end', () => {
      res.writeHead(url.searchParams.get('en') === 'erro_teste' ? 500 : 204, { 'access-control-allow-origin': '*' });
      res.end();
    });
  } else if (url.pathname === '/api/whoami') {
    // JWT: devolve o que o servidor recebeu no Authorization (payload decodificado, sem conferir assinatura).
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const [rawHeader, rawPayload, signature] = token.split('.');
    let decoded = null;
    try {
      decoded = { header: JSON.parse(Buffer.from(rawHeader, 'base64url').toString()), payload: JSON.parse(Buffer.from(rawPayload, 'base64url').toString()), signature };
    } catch { /* sem token */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ decoded, expired: decoded ? decoded.payload.exp * 1000 < Date.now() : null }));
  } else if (url.pathname === '/roteiro-page') {
    // Roteiros de teste: a página busca os dados ao carregar e mostra o banner se a API falhar.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>roteiro</title><div id="banner" hidden>Manutenção</div><script>'
      + 'fetch("/api/roteiro-dados?token=abc123").then((r) => { if (!r.ok) document.getElementById("banner").hidden = false; });</script>');
  } else if (url.pathname === '/api/roteiro-dados') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  } else if (url.pathname === '/page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>teste</title><h1 id="t">ORIGINAL</h1>');
  } else if (url.pathname === '/api/data') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ user: { name: 'Ana' }, price: 10 }));
  } else if (url.pathname === '/api/inspect' || url.pathname === '/api/v2/inspect') {
    // Devolve o que a requisição trouxe de fato (confere as alterações de requisição).
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        path: url.pathname, method: req.method, query: Object.fromEntries(url.searchParams),
        custom: req.headers['x-custom'] ?? null, removed: req.headers['x-remove'] ?? null, body,
      }));
    });
  } else if (url.pathname === '/api/status') {
    // Responde o status pedido (?code=500), para o "só alterar quando o servidor responder".
    const code = Number(url.searchParams.get('code') ?? 200);
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code }));
  } else if (url.pathname === '/sse-real') {
    // SSE de verdade para o modify de stream: uma mensagem padrão e uma com evento nomeado.
    sseRealConnections++;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: tick 1\n\n');
    res.write('event: preco\ndata: {"price":1}\n\n');
    setTimeout(() => res.end(), 5000);

  } else if (url.pathname.startsWith('/api/contrato/')) {
    // Contrato de JSON: ?v=2 muda o formato (campo some, tipo troca, null e campo novo).
    const id = Number(url.pathname.split('/').pop());
    const body = url.searchParams.get('v') === '2'
      ? { id: String(id), email: null, createdAt: '2024-05-02T11:00:00Z', tags: ['b'], address: { city: 'Natal' }, 'x-trace': 'def', novo: true }
      : { id, name: 'Ana', email: 'ana@exemplo.com', createdAt: '2024-05-01T10:00:00Z', tags: ['a'], address: { city: 'Recife' }, 'x-trace': 'abc' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  } else if (url.pathname === '/api/products') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items: [{ id: 1, stock: 0, price: 10 }, { id: 2, stock: 3, price: 5 }, { id: 3, stock: 1, price: 7 }] }));
  } else if (url.pathname === '/api/big') {
    // ~20 KB para o limite de banda (a 50 kbps leva ~3,2 s).
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('x'.repeat(20000));
  } else if (url.pathname === '/api/order') {
    // Relatório de bug e busca no conteúdo: o id do pedido só aparece no body da resposta.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ orderId: `pedido-e2e-${url.searchParams.get('kind')}-7731`, cliente: { cpf: '123.456.789-09' } }));
  } else if (url.pathname === '/api/echo') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, ua: req.headers['user-agent'], method: req.method }));
  } else if (url.pathname === '/script-page') {
    // Documento que carrega um .js e uma imagem (resposta com arquivo local no motor CDP).
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>script</title><div id="v">PRODUCAO</div><img id="logo" src="/static/logo.png"><script src="/static/app.js"></script>');
  } else if (url.pathname === '/static/app.js') {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end('window.__appVersion = "producao";');
  } else if (url.pathname === '/time-travel') {
    // Viagem no tempo: o primeiro script do <head> guarda o que viu (antes de qualquer outro).
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>viagem</title><script>window.__early = { now: Date.now(), created: new Date().getTime(),'
      + ' offset: new Date(Date.UTC(2030, 0, 15, 12)).getTimezoneOffset(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone,'
      + ' hours: new Date(Date.UTC(2030, 0, 15, 12)).getHours(), language: navigator.language, languages: navigator.languages.join(","),'
      + ' isDate: new Date() instanceof Date };</script></head><body><h1>viagem no tempo</h1></body></html>');
  } else if (url.pathname === '/api/accept-language') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ acceptLanguage: req.headers['accept-language'] ?? null }));
  } else if (url.pathname === '/grpc/shop.v1.ProductService/ListProducts') {
    // gRPC-web binário: duas mensagens (ListProductsResponse com um produto cada) e os trailers.
    grpcServerHits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
      res.end(Buffer.concat([
        grpcFrame(0, pbField(1, 2, pbProduct('p1', 'Café', 1990, 1, 2))),
        grpcFrame(0, pbField(1, 2, pbProduct('p2', 'Chá', 500, 2, 1))),
        grpcFrame(0x80, Buffer.from('grpc-status: 0\r\ngrpc-message: ok\r\n')),
      ]));
    });
  } else if (url.pathname === '/grpc/shop.v1.ProductService/GetProduct') {
    // gRPC-web texto: base64 em dois blocos (mensagem e trailers), grpc-status 5.
    grpcServerHits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/grpc-web-text+proto' });
      res.end(grpcFrame(0, pbProduct('p1', 'Café', 1990, 1, 2)).toString('base64')
        + grpcFrame(0x80, Buffer.from('grpc-status: 5\r\ngrpc-message: n%C3%A3o achou\r\n')).toString('base64'));
    });
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});
// WebSocket de verdade (handshake manual, sem dependência) para o modify de stream.
function sendWebSocketText(socket, text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  socket.write(Buffer.concat([header, payload]));
}
server.on('upgrade', (req, socket) => {
  socket.on('error', () => undefined);
  if (new URL(req.url, 'http://localhost').pathname !== '/ws-real') {
    socket.destroy();
    return;
  }
  wsRealConnections++;
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sendWebSocketText(socket, JSON.stringify({ price: 1, item: 'a' }));
  sendWebSocketText(socket, 'tick 2');
  // Frame de fechamento do cliente: responde e encerra.
  socket.on('data', (data) => {
    if ((data[0] & 0x0f) === 0x8) socket.end(Buffer.from([0x88, 0]));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const userDataDir = await mkdtemp(path.join(tmpdir(), 'webhutt-e2e-'));
const browser = await puppeteer.launch({
  executablePath: browserPath,
  headless: true,
  userDataDir,
  args: [
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Hosts de teste do proxy e do Map Remote (*.webhutt.test → 127.0.0.1): fora do bypass de loopback.
    '--host-resolver-rules=MAP *.webhutt.test 127.0.0.1',
  ],
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRule(partial) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(), name: 'regra', enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '', matchType: 'contains', methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: now, updatedAt: now,
    ...partial,
  };
}

try {
  const swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10000 },
  );
  const worker = await swTarget.worker();
  const extensionId = new URL(swTarget.url()).host;
  // O worker aparece antes de terminar de carregar: espera a API chrome existir antes do primeiro evaluate.
  for (let attempt = 0; attempt < 50 && !(await worker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local).catch(() => false)); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // As páginas da extensão no headless dizem en-US mesmo com --lang: fixa o português,
  // que é o idioma dos textos conferidos abaixo (a seção 16 testa a troca para inglês).
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));

  // A instalação abre o painel na boas-vindas. Fecha logo (pelo X, que grava a chave): as checagens
  // seguintes contam e reaproveitam abas do painel. A tela é testada na seção "Boas-vindas e cenários".
  let installWelcome = { found: false };
  for (let attempt = 0; attempt < 25 && !installWelcome.found; attempt++) {
    const welcomePage = (await browser.pages()).find((p) => p.url().includes('/panel.html'));
    if (welcomePage) {
      const isOpen = await welcomePage.waitForSelector('dialog.welcome-dialog[open]', { timeout: 3000 }).then(() => true).catch(() => false);
      if (isOpen) await welcomePage.click('#welcome-close');
      await delay(200);
      const dismissed = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.welcomeDismissed'))['webhutt.welcomeDismissed']);
      installWelcome = { found: true, isOpen, dismissed };
      await welcomePage.close();
    } else {
      await delay(200);
    }
  }
  check('instalação: abre o painel na boas-vindas; o X fecha e grava a chave', installWelcome.isOpen && installWelcome.dismissed === true,
    JSON.stringify(installWelcome));
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.welcomeDismissed': true }));
  const setRules = (rules) => worker.evaluate((r) => chrome.storage.local.set({ 'webhutt.rules': r }), rules);
  const getTabId = (urlPart) =>
    worker.evaluate(async (part) => (await chrome.tabs.query({})).find((t) => t.url?.includes(part))?.id, urlPart);
  const fetchJson = (page, url, init) => page.evaluate(async (u, i) => (await fetch(u, i)).json(), url, init);
  const xhrJson = (page, url) => page.evaluate((u) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', u);
    xhr.responseType = 'json';
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.response, header: xhr.getResponseHeader('x-webhuttbr') });
    xhr.onerror = reject;
    xhr.send();
  }), url);

  // ── 1. Motor página, regra global já existente no carregamento ──
  await setRules([
    makeRule({
      name: 'global jsonPatch',
      match: { url: '/api/data', matchType: 'contains', methods: ['GET'] },
      response: {
        headers: [{ name: 'X-WebHuttBr', value: 'ok' }],
        body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'user.name', value: '"Bia"' }, { op: 'set', path: 'price', value: '0' }] },
      },
    }),
    makeRule({
      name: 'mock',
      mode: 'mock',
      match: { url: '/api/inexistente', matchType: 'contains', methods: [] },
      response: { status: 201, headers: [], body: { type: 'replace', content: '{"mock":true}' } },
    }),
  ]);
  const pageA = await browser.newPage();
  await pageA.goto(`${origin}/page?aba=A`);

  // Requisição disparada já no carregamento (testa a espera pelas regras).
  const early = await pageA.evaluate(() => fetch('/api/data').then((r) => r.json()));
  check('page/fetch: jsonPatch aplicado', early.user.name === 'Bia' && early.price === 0, JSON.stringify(early));

  const xhr = await xhrJson(pageA, '/api/data');
  check('page/XHR: jsonPatch + header', xhr.body?.user?.name === 'Bia' && xhr.header === 'ok', JSON.stringify(xhr));

  const mockStatus = await pageA.evaluate(async () => {
    const r = await fetch('/api/inexistente');
    return { status: r.status, body: await r.json(), url: r.url };
  });
  check('page/fetch: mock sem chamar o servidor', mockStatus.status === 201 && mockStatus.body.mock === true, JSON.stringify(mockStatus));

  const untouched = await fetchJson(pageA, '/api/data', { method: 'POST' });
  check('page: método fora da regra não é alterado', untouched.user.name === 'Ana');

  // ── 2. Escopo por aba ──
  const pageB = await browser.newPage();
  await pageB.goto(`${origin}/page?aba=B`);
  const tabA = await getTabId('aba=A');
  const tabB = await getTabId('aba=B');
  await setRules([
    makeRule({
      name: 'só aba A',
      scope: { type: 'tab', tabId: tabA },
      match: { url: '/api/echo', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"aba":"A"}' } },
    }),
  ]);
  await delay(300); // atualização ao vivo via storage.onChanged
  const inA = await fetchJson(pageA, '/api/echo');
  const inB = await fetchJson(pageB, '/api/echo');
  check('escopo: regra de aba vale na aba A', inA.aba === 'A', JSON.stringify(inA));
  check('escopo: regra de aba não vale na aba B', inB.aba === undefined, JSON.stringify(inB));

  // Fechar a aba desvincula e desativa a regra.
  await pageA.close();
  await delay(400);
  const [orphan] = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']);
  check('escopo: aba fechada desativa a regra', orphan.enabled === false && orphan.scope.tabId === -1, JSON.stringify(orphan.scope));

  // ── 3. Motor CDP: documento HTML e fetch ──
  await setRules([
    makeRule({
      name: 'cdp html',
      engine: 'cdp',
      match: { url: `${origin}/page*`, matchType: 'wildcard', methods: [] },
      response: { headers: [], body: { type: 'regex', pattern: 'ORIGINAL', flags: 'g', replacement: 'ALTERADO-CDP' } },
    }),
    makeRule({
      name: 'cdp api',
      engine: 'cdp',
      match: { url: '/api/data', matchType: 'contains', methods: [] },
      response: { status: 418, headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '777' }] } },
    }),
    makeRule({
      name: 'cdp mock',
      engine: 'cdp',
      mode: 'mock',
      match: { url: '/api/mock-cdp', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"cdpMock":1}' } },
    }),
  ]);
  await delay(800); // reconciliação: debugger conecta nas abas
  const status = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']);
  check('cdp: debugger conectado na aba', status?.attachedTabIds?.includes(tabB), JSON.stringify(status));

  await pageB.reload();
  const h1 = await pageB.$eval('#t', (el) => el.textContent);
  check('cdp: HTML do documento alterado', h1 === 'ALTERADO-CDP', h1);

  const cdpApi = await pageB.evaluate(async () => {
    const r = await fetch('/api/data');
    return { status: r.status, body: await r.json() };
  });
  check('cdp: fetch com status e JSON alterados', cdpApi.status === 418 && cdpApi.body.price === 777, JSON.stringify(cdpApi));

  const cdpMock = await fetchJson(pageB, '/api/mock-cdp');
  check('cdp: mock na etapa Request', cdpMock.cdpMock === 1, JSON.stringify(cdpMock));

  const log = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
  check('log: acertos registrados', log.length >= 6, `${log.length} entradas`);

  // ── 4. Desligar geral desconecta o debugger e para o motor página ──
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.settings': { enabled: false } }));
  await delay(600);
  const statusOff = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']);
  check('desligado: debugger desconectado', statusOff.attachedTabIds.length === 0, JSON.stringify(statusOff));
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.settings': { enabled: true } }));

  // ── 18. GraphQL, limite de chamadas, falha de rede, alterar requisição, variáveis e HAR ──
  await setRules([
    makeRule({ name: 'gql A', mode: 'mock', match: { url: '/graphql', matchType: 'contains', methods: [], graphqlOperation: 'GetA' },
      response: { headers: [], body: { type: 'replace', content: '{"op":"A"}' } } }),
    makeRule({ name: 'gql B', mode: 'mock', match: { url: '/graphql', matchType: 'contains', methods: [], graphqlOperation: 'GetB' },
      response: { headers: [], body: { type: 'replace', content: '{"op":"B"}' } } }),
    makeRule({ name: 'instável', mode: 'mock', match: { url: '/api/flaky', matchType: 'contains', methods: [], hitLimit: 2 },
      response: { status: 500, headers: [], body: { type: 'replace', content: '{"erro":true}' } } }),
    makeRule({ name: 'estável', mode: 'mock', match: { url: '/api/flaky', matchType: 'contains', methods: [] },
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"ok":true}' } } }),
    makeRule({ name: 'fora do ar', mode: 'fail', failureReason: 'offline', match: { url: '/api/down', matchType: 'contains', methods: [] } }),
    makeRule({ name: 'pendurada', mode: 'fail', failureReason: 'hang', match: { url: '/api/hang', matchType: 'contains', methods: [] } }),
    makeRule({
      name: 'altera requisição',
      match: { url: '/api/inspect', matchType: 'regex', methods: [] },
      request: {
        redirectUrl: '/api/v2/inspect',
        headers: [{ op: 'set', name: 'X-Custom', value: '{{query.id}}' }, { op: 'remove', name: 'X-Remove', value: '' }],
        queryParams: [{ op: 'set', name: 'page', value: '2' }],
        body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'qtd', value: '3' }] },
      },
      templatesEnabled: true,
    }),
    makeRule({
      name: 'variáveis', mode: 'mock', templatesEnabled: true,
      match: { url: '/api/tpl', matchType: 'contains', methods: [] },
      response: { headers: [{ name: 'X-Id', value: '{{query.id}}' }], body: { type: 'replace', content: '{"id":"{{query.id}}","n":{{hit}},"m":"{{request.method}}","nome":"{{body.nome}}"}' } },
    }),
  ]);
  const pageF = await browser.newPage();
  await pageF.goto(`${origin}/page?aba=F`);
  await delay(300);
  const gql = await pageF.evaluate(async () => {
    const post = (operationName) => fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName, query: `query ${operationName} { x }` }) }).then((r) => r.json());
    const xhr = await new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open('POST', '/graphql');
      request.onload = () => resolve(JSON.parse(request.responseText));
      request.send(JSON.stringify({ query: 'query GetA { x }' }));
    });
    return { b: await post('GetB'), a: await post('GetA'), other: await fetch('/graphql', { method: 'POST', body: '{"operationName":"Outra"}' }).then((r) => r.status), xhr };
  });
  check('page: GraphQL casa cada operação no mesmo /graphql', gql.a.op === 'A' && gql.b.op === 'B' && gql.xhr.op === 'A' && gql.other === 404, JSON.stringify(gql));

  const flaky = await pageF.evaluate(async () => {
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await fetch('/api/flaky')).status);
    return statuses;
  });
  check('page: limite de chamadas (2× 500, depois a próxima regra)', flaky.join() === '500,500,200', flaky.join());

  const failures = await pageF.evaluate(async () => {
    const fetchError = await fetch('/api/down').then(() => 'respondeu', (e) => `${e.name}: ${e.message}`);
    const xhrEvent = await new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open('GET', '/api/down');
      request.onerror = () => resolve(`error ${request.status}`);
      request.onload = () => resolve('load');
      request.send();
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const started = Date.now();
    const hang = await fetch('/api/hang', { signal: controller.signal }).then(() => 'respondeu', (e) => e.name);
    return { fetchError, xhrEvent, hang, waited: Date.now() - started };
  });
  check('page: falha de rede no fetch e no XHR', failures.fetchError === 'TypeError: Failed to fetch' && failures.xhrEvent === 'error 0', JSON.stringify(failures));
  check('page: "nunca responde" até a página cancelar', failures.hang === 'AbortError' && failures.waited >= 250, JSON.stringify(failures));

  const changedRequest = await pageF.evaluate(async () => {
    const response = await fetch('/api/inspect?id=7&page=1', { method: 'POST', headers: { 'X-Remove': 'sim' }, body: '{"qtd":1}' });
    const xhr = await new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open('POST', '/api/inspect?id=8');
      request.setRequestHeader('X-Remove', 'sim');
      request.onload = () => resolve({ body: JSON.parse(request.responseText), url: request.responseURL });
      request.send('{"qtd":1}');
    });
    return { body: await response.json(), url: response.url, xhr };
  });
  const inspected = changedRequest.body;
  check('page: requisição redirecionada, com headers, query e body alterados',
    inspected.path === '/api/v2/inspect' && inspected.custom === '7' && inspected.removed === null
      && inspected.query.page === '2' && inspected.body === '{"qtd":3}' && changedRequest.url.includes('/api/inspect?id=7'),
    JSON.stringify(changedRequest));
  check('page/XHR: requisição alterada; responseURL continua a original', changedRequest.xhr.body.path === '/api/v2/inspect' && changedRequest.xhr.body.custom === '8' && changedRequest.xhr.body.body === '{"qtd":3}' && changedRequest.xhr.url.includes('/api/inspect?id=8'), JSON.stringify(changedRequest.xhr));

  const templated = await pageF.evaluate(async () => {
    const first = await fetch('/api/tpl?id=9', { method: 'POST', body: '{"nome":"Ana"}' });
    const second = await fetch('/api/tpl?id=10');
    return { first: await first.json(), header: first.headers.get('x-id'), second: await second.json() };
  });
  check('page: mock dinâmico com variáveis', templated.first.id === '9' && templated.first.n === 1 && templated.first.m === 'POST'
    && templated.first.nome === 'Ana' && templated.header === '9' && templated.second.n === 2 && templated.second.id === '10', JSON.stringify(templated));

  // Mesmas funcionalidades pelo motor CDP (pausa na etapa Request).
  await setRules([
    makeRule({ name: 'cdp gql', engine: 'cdp', mode: 'mock', match: { url: '/graphql', matchType: 'contains', methods: [], graphqlOperation: 'GetB' },
      response: { headers: [], body: { type: 'replace', content: '{"op":"B-cdp"}' } } }),
    makeRule({ name: 'cdp instável', engine: 'cdp', mode: 'fail', failureReason: 'refused', match: { url: '/api/flaky', matchType: 'contains', methods: [], hitLimit: 1 } }),
    makeRule({
      name: 'cdp altera requisição', engine: 'cdp',
      match: { url: '/api/inspect', matchType: 'contains', methods: [] },
      request: {
        redirectUrl: `${origin}/api/v2/inspect?veio=cdp`,
        headers: [{ op: 'set', name: 'X-Custom', value: 'cdp' }, { op: 'remove', name: 'X-Remove', value: '' }],
        queryParams: [],
        body: { type: 'replace', content: 'novo-body' },
      },
      response: { headers: [{ name: 'X-Alterada', value: 'sim' }], body: { type: 'none' } },
    }),
  ]);
  await delay(800);
  const cdpFeatures = await pageB.evaluate(async () => {
    const gqlB = await fetch('/graphql', { method: 'POST', body: '{"operationName":"GetB"}' }).then((r) => r.json());
    const flakyFirst = await fetch('/api/flaky').then(() => 'respondeu', (e) => e.name);
    const flakySecond = await fetch('/api/flaky').then((r) => r.status, (e) => e.name);
    const response = await fetch('/api/inspect', { method: 'POST', headers: { 'X-Remove': 'sim' }, body: 'velho' });
    return { gqlB, flakyFirst, flakySecond, inspect: await response.json(), changedHeader: response.headers.get('x-alterada') };
  });
  check('cdp: GraphQL pelo postData', cdpFeatures.gqlB.op === 'B-cdp', JSON.stringify(cdpFeatures.gqlB));
  check('cdp: falha na 1ª chamada, depois o servidor', cdpFeatures.flakyFirst === 'TypeError' && cdpFeatures.flakySecond === 404, JSON.stringify(cdpFeatures));
  check('cdp: requisição redirecionada com headers e body trocados, resposta também alterada',
    cdpFeatures.inspect.path === '/api/v2/inspect' && cdpFeatures.inspect.query.veio === 'cdp' && cdpFeatures.inspect.custom === 'cdp'
      && cdpFeatures.inspect.removed === null && cdpFeatures.inspect.body === 'novo-body' && cdpFeatures.changedHeader === 'sim',
    JSON.stringify(cdpFeatures.inspect));

  // ── 19. Sequência de respostas, condições de header/query, "só alterar quando", variáveis do grupo e log antes × depois ──
  const envGroup = { id: crypto.randomUUID(), name: 'Dev', enabled: true, collapsed: false, createdAt: Date.now(), variables: [{ name: 'baseUrl', value: 'http://dev.local' }] };
  await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': g }), [envGroup]);
  await setRules([
    makeRule({
      name: 'sequência', mode: 'mock', match: { url: '/api/seq', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"n":1}' } },
      sequence: { loop: false, steps: [
        { mode: 'fail', failureReason: 'failed', body: { type: 'none' }, delayMs: 0 },
        { mode: 'mock', status: 503, body: { type: 'replace', content: '{"n":3}' }, delayMs: 0 },
      ] },
    }),
    makeRule({ name: 'tenant', mode: 'mock', match: { url: '/api/echo', matchType: 'contains', methods: [], requestHeaders: [{ name: 'x-tenant', value: 'acme*' }] },
      response: { headers: [], body: { type: 'replace', content: '{"tenant":true}' } } }),
    makeRule({ name: 'página 2', mode: 'mock', match: { url: '/api/lista', matchType: 'contains', methods: [], queryParams: [{ name: 'page', value: '2' }] },
      response: { headers: [], body: { type: 'replace', content: '{"pagina":2}' } } }),
    makeRule({ name: 'só 5xx', match: { url: '/api/status', matchType: 'contains', methods: [] },
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"amigavel":true}' }, whenStatus: '5xx' } }),
    makeRule({ name: 'variável do grupo', groupId: envGroup.id, mode: 'mock', templatesEnabled: true, match: { url: '/api/env', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"base":"{{vars.baseUrl}}"}' } } }),
  ]);
  await pageF.reload();
  await delay(300);
  const extras = await pageF.evaluate(async () => {
    const seq = [];
    for (let i = 0; i < 4; i++) {
      seq.push(await fetch('/api/seq').then(async (r) => `${r.status}:${(await r.json()).n}`, (e) => e.name));
    }
    const seqXhr = await new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open('GET', '/api/seq');
      request.onload = () => resolve(request.status);
      request.send();
    });
    const tenant = await fetch('/api/echo', { headers: { 'X-Tenant': 'acme-sp' } }).then((r) => r.json());
    const noTenant = await fetch('/api/echo').then((r) => r.json());
    const page2 = await fetch('/api/lista?page=2').then((r) => r.status === 200 ? r.json() : r.status);
    const page20 = await fetch('/api/lista?page=20').then((r) => r.status);
    const status500 = await fetch('/api/status?code=500').then(async (r) => ({ status: r.status, body: await r.json() }));
    const status201 = await fetch('/api/status?code=201').then(async (r) => ({ status: r.status, body: await r.json() }));
    const env = await fetch('/api/env').then((r) => r.json());
    return { seq, seqXhr, tenant, noTenant, page2, page20, status500, status201, env };
  });
  check('page: sequência (1ª mock, 2ª falha, 3ª 503, depois repete a última)', extras.seq.join() === '200:1,TypeError,503:3,503:3' && extras.seqXhr === 503, JSON.stringify(extras.seq));
  check('page: condição de header com curinga', extras.tenant.tenant === true && extras.noTenant.tenant === undefined, JSON.stringify([extras.tenant, extras.noTenant]));
  check('page: condição de query (page=2 casa, page=20 não)', extras.page2.pagina === 2 && extras.page20 === 404, JSON.stringify([extras.page2, extras.page20]));
  check('page: "só alterar quando" troca só o 5xx', extras.status500.status === 200 && extras.status500.body.amigavel === true
    && extras.status201.status === 201 && extras.status201.body.code === 201, JSON.stringify([extras.status500, extras.status201]));
  check('page: variável do grupo {{vars.baseUrl}}', extras.env.base === 'http://dev.local', JSON.stringify(extras.env));
  await delay(300);
  const extrasLog = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
  const friendlyHits = extrasLog.filter((hit) => hit.ruleName === 'só 5xx');
  check('log: antes × depois do "só 5xx" (e o 201 fora do filtro não entra)',
    friendlyHits.length === 1 && friendlyHits[0].change?.originalStatus === 500 && friendlyHits[0].change.originalBody === '{"code":500}'
      && friendlyHits[0].change.finalBody === '{"amigavel":true}', JSON.stringify(friendlyHits));

  // Os mesmos recursos pelo motor CDP: a sequência com mock força a pausa na etapa Request.
  await setRules([
    makeRule({
      name: 'cdp sequência', engine: 'cdp', match: { url: '/api/data', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '1' }] } },
      sequence: { loop: true, steps: [{ mode: 'mock', status: 201, body: { type: 'replace', content: '{"price":2}' }, delayMs: 0 }] },
    }),
    makeRule({ name: 'cdp tenant', engine: 'cdp', mode: 'mock', match: { url: '/api/echo', matchType: 'contains', methods: [], requestHeaders: [{ name: 'X-Tenant', value: '' }] },
      response: { headers: [], body: { type: 'replace', content: '{"tenant":"cdp"}' } } }),
    makeRule({ name: 'cdp só 5xx', engine: 'cdp', match: { url: '/api/status', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"amigavel":"cdp"}' }, whenStatus: '500, 502-504' } }),
  ]);
  await delay(800);
  const cdpExtras = await pageB.evaluate(async () => {
    const prices = [];
    for (let i = 0; i < 3; i++) prices.push(await fetch('/api/data').then(async (r) => `${r.status}:${(await r.json()).price}`));
    const tenant = await fetch('/api/echo', { headers: { 'X-Tenant': 'x' } }).then((r) => r.json());
    const noTenant = await fetch('/api/echo').then((r) => r.json());
    const s503 = await fetch('/api/status?code=503').then((r) => r.json());
    const s501 = await fetch('/api/status?code=501').then((r) => r.json());
    return { prices, tenant, noTenant, s503, s501 };
  });
  check('cdp: sequência alternando alterar e mock (loop)', cdpExtras.prices.join() === '200:1,201:2,200:1', cdpExtras.prices.join());
  check('cdp: condição de header', cdpExtras.tenant.tenant === 'cdp' && cdpExtras.noTenant.tenant === undefined, JSON.stringify([cdpExtras.tenant, cdpExtras.noTenant]));
  check('cdp: "só alterar quando" respeita a lista de status', cdpExtras.s503.amigavel === 'cdp' && cdpExtras.s501.code === 501, JSON.stringify([cdpExtras.s503, cdpExtras.s501]));
  // Interface: Log expande o antes × depois; editor com sequência, regex e campos JSON abre sem erros.
  const extrasPanel = await browser.newPage();
  await extrasPanel.setViewport({ width: 1400, height: 1000 });
  const extrasPanelErrors = [];
  extrasPanel.on('pageerror', (e) => extrasPanelErrors.push(e.message));
  await extrasPanel.goto(`chrome-extension://${extensionId}/panel.html?view=log`);
  await delay(400);
  await extrasPanel.click('table.log tr.has-change');
  await delay(300);
  const diffLines = await extrasPanel.$$eval('.log-change pre.diff > div', (lines) => lines.map((line) => line.className));
  check('UI/log: linha abre a comparação linha a linha', diffLines.includes('diff-added') && diffLines.includes('diff-removed'), diffLines.join());
  await extrasPanel.screenshot({ path: path.join(screenshotDir, 'log-diff.png') });
  const editorRule = makeRule({
    name: 'editor completo', match: { url: '/api/data', matchType: 'contains', methods: [], requestHeaders: [{ name: 'X-A', value: '1' }], probability: 50 },
    response: { headers: [], body: { type: 'regex', pattern: 'Ana', flags: 'g', replacement: 'Bia' }, whenStatus: '5xx' },
    sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'a', value: '1' }] }, delayMs: 0 }] },
  });
  await setRules([editorRule]);
  await extrasPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${editorRule.id}`);
  await delay(500);
  const editorState = await extrasPanel.evaluate(() => ({
    steps: document.querySelectorAll('.sequence-step').length,
    whenStatus: [...document.querySelectorAll('input')].some((input) => input.value === '5xx'),
    regexStatus: document.querySelector('.grid-3 + .small')?.textContent ?? '',
  }));
  check('UI/editor: sequência, "só alterar quando" e teste de regex aparecem', editorState.steps === 1 && editorState.whenStatus && editorState.regexStatus !== '', JSON.stringify(editorState));
  await extrasPanel.screenshot({ path: path.join(screenshotDir, 'editor-recursos-novos.png'), fullPage: true });
  check('UI/recursos novos: sem erros de JavaScript', extrasPanelErrors.length === 0, extrasPanelErrors.join(' | '));
  await extrasPanel.close();
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.groups': [] }));

  // ── Ambientes: {{env.baseUrl}} troca com o ambiente ativo, sem salvar regra nenhuma ──
  const devEnvironment = { id: crypto.randomUUID(), name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://dev.local' }] };
  const hmlEnvironment = { id: crypto.randomUUID(), name: 'Homologação', variables: [{ name: 'baseUrl', value: 'https://hml.exemplo' }] };
  const setActiveEnvironment = (id) => worker.evaluate((environmentId) => (environmentId
    ? chrome.storage.local.set({ 'webhutt.activeEnvironmentId': environmentId })
    : chrome.storage.local.remove('webhutt.activeEnvironmentId')), id);
  await worker.evaluate((environments) => chrome.storage.local.set({ 'webhutt.environments': environments }), [devEnvironment, hmlEnvironment]);
  await setActiveEnvironment(devEnvironment.id);
  const envBody = { type: 'replace', content: '{"base":"{{env.baseUrl}}"}' };
  await setRules([
    makeRule({ name: 'ambiente página', mode: 'mock', templatesEnabled: true, match: { url: '/api/ambiente', matchType: 'contains', methods: [] }, response: { headers: [], body: envBody } }),
    makeRule({ name: 'ambiente cdp', engine: 'cdp', mode: 'mock', templatesEnabled: true, match: { url: '/api/ambiente-cdp', matchType: 'contains', methods: [] }, response: { headers: [], body: envBody } }),
  ]);
  await delay(800);
  const fetchEnvironmentBases = async () => ({
    page: (await fetchJson(pageF, '/api/ambiente')).base,
    cdp: (await fetchJson(pageB, '/api/ambiente-cdp')).base,
  });
  const basesDev = await fetchEnvironmentBases();
  await setActiveEnvironment(hmlEnvironment.id);
  await delay(500);
  const basesHml = await fetchEnvironmentBases();
  await setActiveEnvironment(undefined);
  await delay(500);
  const basesNone = await fetchEnvironmentBases();
  check('page: {{env.baseUrl}} segue o ambiente ativo (Dev → Homologação → nenhum)',
    basesDev.page === 'http://dev.local' && basesHml.page === 'https://hml.exemplo' && basesNone.page === '{{env.baseUrl}}',
    JSON.stringify([basesDev.page, basesHml.page, basesNone.page]));
  check('cdp: {{env.baseUrl}} segue o ambiente ativo (Dev → Homologação → nenhum)',
    basesDev.cdp === 'http://dev.local' && basesHml.cdp === 'https://hml.exemplo' && basesNone.cdp === '{{env.baseUrl}}',
    JSON.stringify([basesDev.cdp, basesHml.cdp, basesNone.cdp]));
  // Seletor do topo do painel: troca o ativo e reflete mudanças feitas fora (popup).
  const environmentPanel = await browser.newPage();
  const environmentPanelErrors = [];
  environmentPanel.on('pageerror', (e) => environmentPanelErrors.push(e.message));
  await environmentPanel.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
  await delay(500);
  await environmentPanel.select('#environment-select', hmlEnvironment.id);
  await delay(300);
  const storedActiveId = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.activeEnvironmentId'))['webhutt.activeEnvironmentId']);
  const basesFromPanel = await fetchEnvironmentBases();
  await setActiveEnvironment(devEnvironment.id);
  await delay(300);
  const selectorState = await environmentPanel.evaluate(() => ({
    selected: document.querySelector('#environment-select')?.value,
    cards: document.querySelectorAll('#environments-settings .environment-card').length,
    activeBadges: document.querySelectorAll('#environments-settings .environment-active-badge').length,
  }));
  check('UI/ambientes: seletor do painel troca o ativo e as regras mudam na hora',
    storedActiveId === hmlEnvironment.id && basesFromPanel.page === 'https://hml.exemplo', JSON.stringify({ storedActiveId, basesFromPanel }));
  check('UI/ambientes: seletor e Configurações refletem a troca feita fora',
    selectorState.selected === devEnvironment.id && selectorState.cards === 2 && selectorState.activeBadges === 1, JSON.stringify(selectorState));
  await environmentPanel.screenshot({ path: path.join(screenshotDir, 'ambientes.png'), fullPage: true });
  check('UI/ambientes: sem erros de JavaScript', environmentPanelErrors.length === 0, environmentPanelErrors.join(' | '));
  await environmentPanel.close();
  await worker.evaluate(() => chrome.storage.local.remove(['webhutt.environments', 'webhutt.activeEnvironmentId']));

  // ── 20. Painel: aviso de regras arriscadas, contador do Log, busca funda e Ctrl+K ──
  const slowRule = makeRule({
    name: 'lenta 1500', delayMs: 1500, match: { url: '/api/lenta', matchType: 'contains', methods: [] },
    response: { headers: [], body: { type: 'replace', content: '{"segredo":"abacaxi-azul"}' } },
  });
  await setRules([slowRule]);
  const listsPanel = await browser.newPage();
  await listsPanel.setViewport({ width: 1400, height: 900 });
  const listsPanelErrors = [];
  listsPanel.on('pageerror', (e) => listsPanelErrors.push(e.message));
  await listsPanel.goto(`chrome-extension://${extensionId}/panel.html`);
  await delay(500);
  const readHazardBanner = () => listsPanel.$eval('#hazard-banner', (el) => ({ visible: !el.classList.contains('hidden'), text: el.textContent }));
  const bannerOn = await readHazardBanner();
  check('UI/aviso: regra ativa com atraso de 1500 ms mostra a faixa', bannerOn.visible && bannerOn.text.includes('lenta 1500') && bannerOn.text.includes('atraso alto'), JSON.stringify(bannerOn));
  await listsPanel.screenshot({ path: path.join(screenshotDir, 'painel-aviso.png') });
  await setRules([{ ...slowRule, enabled: false }]);
  await delay(400);
  const bannerOff = await readHazardBanner();
  check('UI/aviso: desligar a regra esconde a faixa', !bannerOff.visible, JSON.stringify(bannerOff));
  const logCounter = await listsPanel.evaluate(async () => ({
    shown: document.querySelector('.app-rail .rail-item[data-view="log"]')?.dataset.count,
    stored: ((await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []).length,
  }));
  check('UI/contador: aba Log mostra o nº de entradas do log', logCounter.stored > 0 && logCounter.shown === String(logCounter.stored), JSON.stringify(logCounter));
  await listsPanel.keyboard.down('Control');
  await listsPanel.keyboard.press('k');
  await listsPanel.keyboard.up('Control');
  const isSearchFocused = await listsPanel.evaluate(() => document.activeElement?.id === 'rule-search');
  await listsPanel.keyboard.type('abacaxi-azul');
  await delay(200);
  const searchResult = await listsPanel.$$eval('#rule-list .rule-title', (titles) => titles.map((title) => title.textContent));
  check('UI/busca: Ctrl+K foca a busca e o texto do body acha a regra', isSearchFocused && searchResult.join() === 'lenta 1500', JSON.stringify({ isSearchFocused, searchResult }));
  check('UI/aviso e listas: sem erros de JavaScript', listsPanelErrors.length === 0, listsPanelErrors.join(' | '));
  await listsPanel.close();

  // Máscara LGPD: com ela ligada (padrão), a Escuta mostra, copia e exporta CPF e Authorization
  // mascarados; desligada pelo Alt+L, sai o original. A página recebe sempre o original.
  await setRules([]);
  const lgpdTabId = await getTabId('aba=F');
  await worker.evaluate((tabId) => chrome.storage.session.set({
    'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
  }), lgpdTabId);
  await delay(400);
  const lgpdToken = 'Bearer segredo-lgpd-123';
  await pageF.evaluate((token) => fetch('/api/echo?lgpd=1&cpf=12345678909', { headers: { Authorization: token } }).then((r) => r.text()), lgpdToken);
  await delay(600);
  await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
  const lgpdPanel = await browser.newPage();
  await lgpdPanel.setViewport({ width: 1400, height: 1000 });
  const lgpdErrors = [];
  lgpdPanel.on('pageerror', (e) => lgpdErrors.push(e.message));
  await lgpdPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
  await delay(500);
  // Cópia e download sem clipboard/arquivo de verdade: guarda o texto copiado e o blob do HAR.
  await lgpdPanel.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: async (text) => { window.__copiedText = text; } });
    const createObjectUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { window.__downloadedBlob = blob; return createObjectUrl(blob); };
    HTMLAnchorElement.prototype.click = function preventDownload() {};
  });
  await lgpdPanel.type('#listen-search', 'lgpd=1');
  await delay(200);
  await lgpdPanel.click('#listen-list .listen-item');
  await delay(300);
  const readLgpdOutputs = async () => {
    const [copyButton] = await lgpdPanel.$$('xpath/.//button[contains(., "Copiar cURL")]');
    await copyButton.click();
    await lgpdPanel.click('#listen-export-har');
    await delay(300);
    return lgpdPanel.evaluate(async () => ({
      curl: window.__copiedText ?? '',
      har: (await window.__downloadedBlob?.text()) ?? '',
      detail: document.querySelector('#listen-detail')?.textContent ?? '',
      hasNotice: !!document.querySelector('#listen-detail .masked-notice'),
      isToggleOn: document.querySelector('#privacy-toggle')?.classList.contains('is-on'),
    }));
  };
  const masked = await readLgpdOutputs();
  check('LGPD: ligada por padrão, detalhe da Escuta mascarado com aviso',
    masked.isToggleOn && masked.hasNotice && masked.detail.includes('123.***.***-09') && !masked.detail.includes('segredo-lgpd'),
    JSON.stringify({ isToggleOn: masked.isToggleOn, hasNotice: masked.hasNotice }));
  check('LGPD: cURL copiado e HAR exportado saem mascarados',
    /authorization: ••••••/i.test(masked.curl) && !masked.curl.includes('12345678909')
    && masked.har.includes('123.***.***-09') && !masked.har.includes('segredo-lgpd') && !masked.har.includes('12345678909'),
    masked.curl.slice(0, 160));
  await lgpdPanel.screenshot({ path: path.join(screenshotDir, 'lgpd-escuta.png') });
  await lgpdPanel.keyboard.down('Alt');
  await lgpdPanel.keyboard.press('KeyL');
  await lgpdPanel.keyboard.up('Alt');
  await delay(400);
  const savedPrivacy = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.privacy'))['webhutt.privacy']);
  const original = await readLgpdOutputs();
  check('LGPD: Alt+L desliga e cURL/HAR saem originais',
    savedPrivacy?.maskSensitiveData === false && original.isToggleOn === false && !original.hasNotice
    && original.curl.includes(lgpdToken) && original.har.includes('12345678909') && original.har.includes(lgpdToken),
    JSON.stringify(savedPrivacy));
  await lgpdPanel.click('#privacy-toggle');
  await delay(300);
  const privacyBackOn = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.privacy'))['webhutt.privacy']);
  check('LGPD: botão do cabeçalho liga de novo; sem erros de JavaScript',
    privacyBackOn?.maskSensitiveData === true && lgpdErrors.length === 0, lgpdErrors.join(' | '));
  await lgpdPanel.close();

  // ── 20. "Começa com" nos dois motores, atalhos de variáveis, selo de JSON e prévia antes × depois ──
  const makePrefixRules = (engine) => [
    makeRule({ name: `prefixo ${engine}`, engine, mode: 'mock', match: { url: `${origin}/api/pref`, matchType: 'startsWith', methods: [] },
      response: { headers: [], body: { type: 'replace', content: `{"prefixo":"${engine}"}` } } }),
    makeRule({ name: `prefixo redirect ${engine}`, engine, match: { url: `${origin}/api/inspect`, matchType: 'startsWith', methods: [] },
      request: { redirectUrl: `${origin}/api/v2/inspect`, headers: [], queryParams: [], body: { type: 'none' } } }),
  ];
  const fetchPrefixCases = (page) => page.evaluate(async () => ({
    prefixed: await fetch('/api/prefixo/x').then((r) => r.json()),
    // Contém o texto, mas não começa com ele: segue para o servidor (404).
    elsewhere: await fetch('/outro/api/pref').then((r) => r.status),
    redirected: await fetch('/api/inspect?id=5').then((r) => r.json()),
  }));
  await setRules(makePrefixRules('page'));
  await pageF.reload();
  await delay(300);
  const pagePrefix = await fetchPrefixCases(pageF);
  check('page: "Começa com" casa só pelo prefixo', pagePrefix.prefixed.prefixo === 'page' && pagePrefix.elsewhere === 404, JSON.stringify(pagePrefix));
  check('page: redirect com "Começa com" troca só o prefixo', pagePrefix.redirected.path === '/api/v2/inspect' && pagePrefix.redirected.query.id === '5', JSON.stringify(pagePrefix.redirected));
  await setRules(makePrefixRules('cdp'));
  await delay(800);
  const cdpPrefix = await fetchPrefixCases(pageB);
  check('cdp: "Começa com" casa só pelo prefixo', cdpPrefix.prefixed.prefixo === 'cdp' && cdpPrefix.elsewhere === 404, JSON.stringify(cdpPrefix));
  check('cdp: redirect com "Começa com" troca só o prefixo', cdpPrefix.redirected.path === '/api/v2/inspect' && cdpPrefix.redirected.query.id === '5', JSON.stringify(cdpPrefix.redirected));

  const chipsRule = makeRule({
    name: 'atalhos de variáveis', match: { url: '/api/data', matchType: 'contains', methods: [] },
    curl: { url: `${origin}/api/data`, method: 'GET', headers: [] },
    response: { status: 201, headers: [], body: { type: 'replace', content: '{"id": ""}' } },
    delayMs: 150,
  });
  await setRules([chipsRule]);
  const chipsPanel = await browser.newPage();
  await chipsPanel.setViewport({ width: 1400, height: 1000 });
  const chipsPanelErrors = [];
  chipsPanel.on('pageerror', (e) => chipsPanelErrors.push(e.message));
  await chipsPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${chipsRule.id}`);
  await delay(500);
  // Cursor entre as aspas do "id": o chip insere ali, não no fim.
  await waitForCodeField(chipsPanel, '[data-code-field="body-replace"]');
  await chipsPanel.evaluate(() => document.querySelector('[data-code-field="body-replace"]').webHuttBrCodeField.setCursorPosition(8));
  // Centraliza o chip: no fim da tela ele fica embaixo da barra fixa de Salvar e o clique cai nela.
  const chipIndex = await chipsPanel.$$eval('.template-chip', (chips) => {
    const index = chips.findIndex((chip) => chip.textContent === '{{uuid}}');
    chips[index]?.scrollIntoView({ block: 'center' });
    return index;
  });
  await (await chipsPanel.$$('.template-chip'))[chipIndex].click();
  await delay(100);
  const chipsState = await chipsPanel.evaluate(() => ({
    value: document.querySelector('[data-code-field="body-replace"]').webHuttBrCodeField.getValue(),
    badge: document.querySelector('.json-live-badge')?.textContent ?? '',
    hint: !!document.querySelector('.template-chips-area .status-warn'),
  }));
  check('UI/editor: chip insere a variável no cursor, selo de JSON e dica de "Usar variáveis"',
    chipsState.value === '{"id": "{{uuid}}"}' && chipsState.badge.includes('JSON válido') && chipsState.hint, JSON.stringify(chipsState));
  await setCodeFieldValue(chipsPanel, '[data-code-field="body-replace"]', '{"id": ');
  const invalidBadge = await chipsPanel.$eval('.json-live-badge', (badge) => badge.textContent);
  check('UI/editor: selo muda para JSON inválido ao digitar', invalidBadge.includes('JSON inválido'), invalidBadge);
  await setCodeFieldValue(chipsPanel, '[data-code-field="body-replace"]', '{"user": {"name": "Ana"}, "price": 99}');
  await chipsPanel.click('.pm-send');
  await delay(800);
  await chipsPanel.evaluate(() => {
    [...document.querySelectorAll('.pm-response .pm-tabs button')].find((button) => button.textContent === 'Com a regra aplicada')?.click();
  });
  await delay(200);
  const previewState = await chipsPanel.evaluate(() => ({
    lines: [...document.querySelectorAll('.rule-preview pre.diff > div')].map((line) => `${line.className}|${line.textContent}`),
    summary: document.querySelector('.rule-preview-summary')?.textContent ?? '',
  }));
  check('UI/prévia: antes × depois com status e atraso',
    previewState.summary.includes('200 → 201') && previewState.summary.includes('150 ms')
      && previewState.lines.some((line) => line.startsWith('diff-removed') && line.includes('"price": 10'))
      && previewState.lines.some((line) => line.startsWith('diff-added') && line.includes('"price": 99'))
      && previewState.lines.some((line) => line.startsWith('diff-same') && line.includes('"name": "Ana"')),
    JSON.stringify(previewState));
  await chipsPanel.screenshot({ path: path.join(screenshotDir, 'editor-chips-previa.png'), fullPage: true });
  check('UI/atalhos e prévia: sem erros de JavaScript', chipsPanelErrors.length === 0, chipsPanelErrors.join(' | '));
  await chipsPanel.close();

  // ── Popup: aviso de atraso alto + "Zerar", regra rápida da aba e ciclo do ambiente ativo ──
  // O popup aberto numa aba e recarregado com a aba B na frente enxerga a aba B como "aba atual".
  {
    const readStoredRules = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    const slowRule = makeRule({
      name: 'lenta', scope: { type: 'tab', tabId: tabB }, delayMs: 2500,
      match: { url: '/api/lenta', matchType: 'contains', methods: ['GET'] },
      sequence: { loop: false, steps: [{ mode: 'modify', body: { type: 'none' }, delayMs: 1500 }, { mode: 'modify', body: { type: 'none' }, delayMs: 200 }] },
    });
    await setRules([slowRule]);
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ 'webhutt.environments': [
        { id: 'env-dev', name: 'Dev', variables: [] }, { id: 'env-prod', name: 'Produção', variables: [] },
      ] });
      await chrome.storage.local.remove('webhutt.activeEnvironmentId');
    });
    const tabPopup = await browser.newPage();
    const tabPopupErrors = [];
    tabPopup.on('pageerror', (e) => tabPopupErrors.push(e.message));
    // Nenhuma janela nativa: o "Zerar" pergunta na janela própria da extensão.
    const tabPopupNativeDialogs = [];
    tabPopup.on('dialog', (dialog) => {
      tabPopupNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await tabPopup.setViewport({ width: 376, height: 900 });
    await tabPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await pageB.bringToFront();
    await tabPopup.reload();
    await delay(600);
    const hazardState = await tabPopup.evaluate(() => ({
      visible: !document.getElementById('hazard-banner').classList.contains('hidden'),
      text: document.getElementById('hazard-banner').textContent,
      tabId: document.getElementById('tab-id').textContent,
      badge: document.querySelector('.rule-item .badge-delay')?.textContent,
    }));
    check('popup: faixa de aviso com o atraso alto da regra desta aba', hazardState.visible && hazardState.text.includes('+2500 ms')
      && hazardState.tabId === `#${tabB}` && hazardState.badge === '+2500ms', JSON.stringify(hazardState));
    await tabPopup.screenshot({ path: path.join(screenshotDir, 'popup-aviso.png'), fullPage: true });

    // A "aba atual" já foi lida ao abrir, então continua sendo a aba B com o popup na frente.
    await tabPopup.bringToFront();
    await tabPopup.click('#clear-high-delays');
    await tabPopup.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    const popupDialogLayout = await tabPopup.evaluate(() => {
      const rect = document.querySelector('dialog.app-dialog').getBoundingClientRect();
      return {
        left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width),
        title: document.querySelector('.app-dialog-title')?.textContent,
        message: document.querySelector('.app-dialog-message')?.textContent,
        buttons: [...document.querySelectorAll('.app-dialog-actions .btn')].map((b) => b.textContent),
      };
    });
    check('popup: "Zerar" pergunta na janela própria, que cabe em 376 px',
      popupDialogLayout.left >= 0 && popupDialogLayout.right <= 376 && popupDialogLayout.width >= 300
        && popupDialogLayout.title === 'Zerar atrasos altos' && popupDialogLayout.message.includes('1 regra')
        && popupDialogLayout.buttons.join('|') === 'Cancelar|Zerar', JSON.stringify(popupDialogLayout));
    await delay(200); // fim da animação de entrada
    await tabPopup.screenshot({ path: path.join(screenshotDir, 'popup-janela-zerar.png') });
    await tabPopup.click('[data-dialog-action="confirm"]');
    await delay(500);
    const [clearedRule] = await readStoredRules();
    check('popup: "Zerar" zera os atrasos ≥1 s da regra e dos passos da sequência', clearedRule.delayMs === 0
      && clearedRule.sequence.steps[0].delayMs === 0 && clearedRule.sequence.steps[1].delayMs === 200, JSON.stringify(clearedRule));
    const bannerHidden = await tabPopup.$eval('#hazard-banner', (el) => el.classList.contains('hidden'));
    check('popup: faixa some depois de zerar', bannerHidden);


    const readEnvironment = async () => ({
      pill: await tabPopup.$eval('#environment-pill', (el) => ({ text: el.textContent, prod: el.classList.contains('is-prod') })),
      saved: await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.activeEnvironmentId'))['webhutt.activeEnvironmentId'] ?? null),
    });
    const environmentSteps = [await readEnvironment()];
    for (let i = 0; i < 3; i++) {
      await tabPopup.click('#environment-pill');
      await delay(300);
      environmentSteps.push(await readEnvironment());
    }
    check('popup: pílula cicla Dev → Produção → nenhum e grava webhutt.activeEnvironmentId',
      JSON.stringify(environmentSteps.map((step) => [step.pill.text, step.pill.prod, step.saved])) === JSON.stringify([
        ['ENV', false, null], ['DEV', false, 'env-dev'], ['PRODU…', true, 'env-prod'], ['ENV', false, null],
      ]), JSON.stringify(environmentSteps));

    const popupLayout = await tabPopup.evaluate(() => {
      const fits = (selector) => { const el = document.querySelector(selector); return el.scrollWidth <= el.clientWidth; };
      return {
        bodyWidth: Math.round(document.body.getBoundingClientRect().width),
        pageFits: document.documentElement.scrollWidth <= 376,
        headerFits: fits('.popup-header'), footerFits: fits('.popup-footer'), creditFits: fits('.made-by-footer'),
        coffee: document.querySelector('.buy-coffee')?.textContent,
      };
    });
    check('popup: cabeçalho, rodapé e "☕ Um café?" cabem em 376 px', popupLayout.bodyWidth === 376 && popupLayout.pageFits
      && popupLayout.headerFits && popupLayout.footerFits && popupLayout.creditFits && popupLayout.coffee === '☕ Um café?',
      JSON.stringify(popupLayout));
    await tabPopup.screenshot({ path: path.join(screenshotDir, 'popup.png'), fullPage: true });
    check('popup: sem erros de JavaScript no redesenho', tabPopupErrors.length === 0, tabPopupErrors.join(' | '));
    check('popup: nenhuma janela nativa do navegador', tabPopupNativeDialogs.length === 0, tabPopupNativeDialogs.join(', '));
    // Por último: o popup se fecha sozinho depois de abrir o painel.
    // "+ Regra na aba" abre o painel (editor completo) com uma regra nova presa a esta aba.
    const tabRulePanelTarget = browser.waitForTarget((target) => target.url().includes('panel.html')
      && target.url().includes(`newForTab=${tabB}`), { timeout: 4000 }).catch(() => undefined);
    await tabPopup.click('#new-tab-rule');
    const tabRulePanel = await tabRulePanelTarget;
    let tabRuleScope = 'painel não abriu';
    if (tabRulePanel) {
      const tabRulePage = await tabRulePanel.page();
      await tabRulePage.waitForSelector('.editor', { timeout: 3000 });
      tabRuleScope = await tabRulePage.$$eval('.editor select', (selects) => selects.map((s) => s.selectedOptions[0]?.textContent ?? '').join(' | '));
      await tabRulePage.close();
    }
    check('popup: "+ Regra na aba" abre o painel com regra nova presa à aba', tabRuleScope.includes(`#${tabB}`), tabRuleScope);
    if (!tabPopup.isClosed()) await tabPopup.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.environments'));
  }

  // ── Cookies, User-Agent e resposta com arquivo local ──
  {
    const toBase64 = (text) => Buffer.from(text).toString('base64');
    const appJs = 'window.__appVersion = "local"; document.getElementById("v").textContent = "LOCAL";';
    // PNG 1×1: binário de verdade (bytes fora do ASCII), servido pelo CDP no lugar de um 404.
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const binaryBytes = [0, 255, 128, 10, 13, 200, 1];
    const requestChanges = (extra) => ({ redirectUrl: '', headers: [], queryParams: [], body: { type: 'none' }, ...extra });
    await setRules([
      makeRule({
        name: 'cdp cookie+ua', engine: 'cdp', match: { url: '/api/echo?cdp=1', matchType: 'contains', methods: [] },
        request: requestChanges({
          cookies: [{ op: 'set', name: 'injetado', value: 'cdp' }, { op: 'remove', name: 'remover', value: '' }],
          userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        }),
      }),
      makeRule({
        name: 'cdp set-cookie', engine: 'cdp', mode: 'mock', match: { url: '/api/login-cdp', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'replace', content: '{"ok":true}' }, setCookies: [{ name: 'sessaocdp', value: 'cdp42', maxAge: 600 }] },
      }),
      makeRule({
        name: 'cdp js local', engine: 'cdp', match: { url: '/static/app.js', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'file', name: 'app.js', mimeType: 'text/javascript', dataBase64: toBase64(appJs) } },
      }),
      makeRule({
        name: 'cdp png local', engine: 'cdp', mode: 'mock', match: { url: '/static/logo.png', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'file', name: 'logo.png', mimeType: 'image/png', dataBase64: pngBase64 } },
      }),
      makeRule({
        name: 'page json local', match: { url: '/api/data?arquivo=1', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'file', name: 'data.json', mimeType: 'application/json', dataBase64: toBase64('{"local":true,"acento":"ção"}') } },
      }),
      makeRule({
        name: 'page binário', mode: 'mock', match: { url: '/api/binario', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'file', name: 'dados.bin', mimeType: 'application/octet-stream', dataBase64: Buffer.from(binaryBytes).toString('base64') } },
      }),
      makeRule({
        name: 'page cookie', match: { url: '/api/echo?pagina=1', matchType: 'contains', methods: [] },
        request: requestChanges({ cookies: [{ op: 'set', name: 'docpagina', value: '1' }, { op: 'remove', name: 'remover', value: '' }] }),
      }),
      makeRule({
        name: 'page set-cookie', mode: 'mock', match: { url: '/api/login-page', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'replace', content: '{"ok":true}' }, setCookies: [{ name: 'sessaopg', value: '7', sameSite: 'Lax' }] },
      }),
    ]);
    const filePage = await browser.newPage();
    await filePage.goto(`${origin}/page?arquivos=1`);
    await delay(900); // debugger conecta na aba nova
    await filePage.goto(`${origin}/script-page`);
    await filePage.waitForFunction(() => document.getElementById('logo').complete, { timeout: 3000 }).catch(() => undefined);
    const scriptResult = await filePage.evaluate(() => ({
      version: window.__appVersion, text: document.getElementById('v').textContent,
      imageWidth: document.getElementById('logo').naturalWidth,
    }));
    check('cdp: .js de produção trocado pelo arquivo local (documento carrega o script local)',
      scriptResult.version === 'local' && scriptResult.text === 'LOCAL', JSON.stringify(scriptResult));
    check('cdp: imagem binária servida do arquivo local', scriptResult.imageWidth === 1, JSON.stringify(scriptResult));

    const cdpCookies = await filePage.evaluate(async () => {
      document.cookie = 'remover=sim; path=/';
      document.cookie = 'manter=sim; path=/';
      const echo = await fetch('/api/echo?cdp=1').then((r) => r.json());
      const plain = await fetch('/api/echo?sem=1').then((r) => r.json());
      await fetch('/api/login-cdp');
      return { echo, plain, documentCookie: document.cookie };
    });
    const sentCookies = (cdpCookies.echo.cookie ?? '').split('; ');
    check('cdp: cookie enviado definido e removido (os outros ficam)',
      sentCookies.includes('injetado=cdp') && sentCookies.includes('manter=sim') && !sentCookies.some((c) => c.startsWith('remover=')),
      cdpCookies.echo.cookie);
    check('cdp: User-Agent trocado só na requisição da regra',
      cdpCookies.echo.ua.includes('Googlebot') && !cdpCookies.plain.ua.includes('Googlebot'), `${cdpCookies.echo.ua} | ${cdpCookies.plain.ua}`);
    check('cdp: Set-Cookie da regra aparece em document.cookie', cdpCookies.documentCookie.includes('sessaocdp=cdp42'), cdpCookies.documentCookie);

    const pageFiles = await filePage.evaluate(async () => {
      const response = await fetch('/api/data?arquivo=1');
      const json = { type: response.headers.get('content-type'), body: await response.json() };
      const bytes = [...new Uint8Array(await fetch('/api/binario').then((r) => r.arrayBuffer()))];
      const xhrBytes = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/binario');
        xhr.responseType = 'arraybuffer';
        xhr.onload = () => resolve([...new Uint8Array(xhr.response)]);
        xhr.onerror = reject;
        xhr.send();
      });
      document.cookie = 'remover=sim; path=/';
      const echo = await fetch('/api/echo?pagina=1').then((r) => r.json());
      await fetch('/api/login-page');
      return { json, bytes, xhrBytes, echo, documentCookie: document.cookie };
    });
    check('page: JSON servido do arquivo local, com o Content-Type do arquivo',
      pageFiles.json.body.local === true && pageFiles.json.body.acento === 'ção' && pageFiles.json.type === 'application/json', JSON.stringify(pageFiles.json));
    check('page: arquivo binário via fetch arrayBuffer e XHR arraybuffer',
      pageFiles.bytes.join() === binaryBytes.join() && pageFiles.xhrBytes.join() === binaryBytes.join(), JSON.stringify([pageFiles.bytes, pageFiles.xhrBytes]));
    const pageSent = (pageFiles.echo.cookie ?? '').split('; ');
    check('page: cookie enviado via document.cookie (definido e removido)',
      pageSent.includes('docpagina=1') && !pageSent.some((c) => c.startsWith('remover=')), pageFiles.echo.cookie);
    check('page: cookie da resposta gravado via document.cookie', pageFiles.documentCookie.includes('sessaopg=7'), pageFiles.documentCookie);

    await delay(300);
    const fileHits = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
    const pngHit = fileHits.find((hit) => hit.ruleName === 'cdp png local');
    check('log: arquivo binário aparece com nome e tamanho, não como texto', pngHit?.change?.finalBody === '[logo.png · 70 bytes · image/png]',
      JSON.stringify(pngHit?.change));

    // Interface: seletor "Arquivo" mostra nome/tamanho/tipo e troca o arquivo; cookies e User-Agent no editor.
    const uiRule = makeRule({
      name: 'ui arquivo', engine: 'cdp', match: { url: '/static/app.js', matchType: 'contains', methods: [] },
      request: requestChanges({ cookies: [{ op: 'set', name: 'sid', value: 'x' }], userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }),
      response: { headers: [], body: { type: 'file', name: 'app.js', mimeType: 'text/javascript', dataBase64: toBase64(appJs) }, setCookies: [{ name: 'sessao', value: '1', sameSite: 'Lax' }] },
    });
    await setRules([uiRule]);
    const filePanel = await browser.newPage();
    await filePanel.setViewport({ width: 1400, height: 1400 });
    const filePanelErrors = [];
    filePanel.on('pageerror', (e) => filePanelErrors.push(e.message));
    await filePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${uiRule.id}`);
    await delay(500);
    const readFileUi = () => filePanel.evaluate(() => ({
      name: document.querySelector('.file-body-name')?.textContent,
      meta: document.querySelector('.file-body-meta .muted')?.textContent,
      button: [...document.querySelectorAll('.file-body-row button')].map((b) => b.textContent.trim()).join(),
      activeType: [...document.querySelectorAll('.segmented button.active')].map((b) => b.textContent).join(),
      userAgent: document.querySelector('.user-agent-select')?.value,
      setCookieRows: document.querySelectorAll('.set-cookie-row').length,
      notes: document.querySelectorAll('.engine-note').length,
    }));
    const fileUi = await readFileUi();
    check('UI/editor: body "Arquivo" mostra nome, tamanho, tipo e "Trocar arquivo"',
      fileUi.name === 'app.js' && /B · text\/javascript$/.test(fileUi.meta ?? '') && fileUi.button === 'Trocar arquivo' && fileUi.activeType.includes('Arquivo'),
      JSON.stringify(fileUi));
    check('UI/editor: User-Agent no preset, Set-Cookie e notas de motor', fileUi.userAgent === 'googlebot' && fileUi.setCookieRows === 1 && fileUi.notes === 3,
      JSON.stringify(fileUi));
    const localJsonPath = path.join(userDataDir, 'local.json');
    await writeFile(localJsonPath, '{"trocado":true}');
    const fileInput = await filePanel.$('.file-body-input');
    await fileInput.uploadFile(localJsonPath);
    await delay(1500); // leitura + salvamento automático
    const swapped = await readFileUi();
    const [savedUiRule] = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']);
    check('UI/editor: "Trocar arquivo" lê o arquivo e grava na regra',
      swapped.name === 'local.json' && savedUiRule.response.body.name === 'local.json'
        && Buffer.from(savedUiRule.response.body.dataBase64, 'base64').toString() === '{"trocado":true}',
      JSON.stringify({ ui: swapped, body: savedUiRule.response.body }));
    await filePanel.evaluate(() => document.querySelector('.file-body-editor')?.scrollIntoView({ block: 'center' }));
    await filePanel.screenshot({ path: path.join(screenshotDir, 'file-body-editor.png') });
    await filePanel.evaluate(() => document.querySelector('.user-agent-select')?.scrollIntoView({ block: 'center' }));
    await filePanel.screenshot({ path: path.join(screenshotDir, 'cookies-user-agent-editor.png') });
    check('UI/editor: arquivo, cookies e User-Agent sem erros de JavaScript', filePanelErrors.length === 0, filePanelErrors.join(' | '));
    await filePanel.close();

    // Limpa os cookies do 127.0.0.1 para não vazar nas seções seguintes.
    await filePage.evaluate(() => {
      for (const name of ['manter', 'injetado', 'sessaocdp', 'docpagina', 'sessaopg', 'remover']) document.cookie = `${name}=; path=/; max-age=0`;
    });
    await filePage.close();
    await setRules([]);
  }

  // ── Escopo por domínio: vale pela página de topo da aba (127.0.0.1 × localhost na mesma porta) ──
  {
    const port = server.address().port;
    const localOrigin = `http://localhost:${port}`;
    const fetchText = (page, url) => page.evaluate(async (u) => (await fetch(u)).text(), url);
    const getCdpAttachedTabIds = async () =>
      (await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']))?.attachedTabIds ?? [];
    const pageIp = await browser.newPage();
    await pageIp.goto(`${origin}/page?dominio=ip`);
    const pageLocal = await browser.newPage();
    await pageLocal.goto(`${localOrigin}/page?dominio=local`);
    const ipTabId = await getTabId('dominio=ip');
    const localTabId = await getTabId('dominio=local');

    // Motor página: a requisição vai para 127.0.0.1 nas duas abas; só a página em localhost casa.
    await setRules([makeRule({
      name: 'domínio página', mode: 'mock', scope: { type: 'domain', pattern: `localhost:${port}` },
      match: { url: '/api/dominio-page', matchType: 'contains', methods: [] },
      response: { headers: [{ name: 'Access-Control-Allow-Origin', value: '*' }], body: { type: 'replace', content: '{"dominio":"page"}' } },
    })]);
    await delay(300);
    const pageOnLocal = await fetchText(pageLocal, `${origin}/api/dominio-page`);
    const pageOnIp = await fetchText(pageIp, `${origin}/api/dominio-page`);
    check('domínio/página: vale na página do host (requisição para outro host)', pageOnLocal.includes('"page"'), pageOnLocal);
    check('domínio/página: não vale na página de outro host', pageOnIp === 'not found', pageOnIp);

    // Motor CDP: debugger só na aba do domínio; navegar para o host liga e passa a valer.
    await setRules([makeRule({
      name: 'domínio cdp', engine: 'cdp', mode: 'mock', scope: { type: 'domain', pattern: '*.localhost' },
      match: { url: '/api/dominio-cdp', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"dominio":"cdp"}' } },
    })]);
    await delay(800);
    const attached = await getCdpAttachedTabIds();
    check('domínio/cdp: debugger só na aba do domínio', attached.includes(localTabId) && !attached.includes(ipTabId), JSON.stringify({ attached, localTabId, ipTabId }));
    const cdpOnLocal = await fetchText(pageLocal, '/api/dominio-cdp');
    const cdpOnIp = await fetchText(pageIp, '/api/dominio-cdp');
    check('domínio/cdp: vale na página do host', cdpOnLocal.includes('"cdp"'), cdpOnLocal);
    check('domínio/cdp: não vale na página de outro host', cdpOnIp === 'not found', cdpOnIp);
    await pageIp.goto(`${localOrigin}/page?dominio=navegou`);
    await delay(800);
    const cdpAfterNavigation = await fetchText(pageIp, '/api/dominio-cdp');
    check('domínio/cdp: aba que navega para o host passa a valer', cdpAfterNavigation.includes('"cdp"'), cdpAfterNavigation);
    await pageIp.goto(`${origin}/page?dominio=voltou`);
    await delay(800);
    const attachedBack = await getCdpAttachedTabIds();
    check('domínio/cdp: aba que sai do host perde o debugger', !attachedBack.includes(ipTabId), JSON.stringify(attachedBack));

    // Painel: selo com o padrão, filtro "Só de domínio" e editor com o campo e as sugestões.
    const domainRule = makeRule({
      name: 'regra de domínio', scope: { type: 'domain', pattern: '*.meusite.com' },
      match: { url: 'https://api.meusite.com/v1/itens', matchType: 'startsWith', methods: [] },
    });
    await setRules([domainRule, makeRule({ name: 'regra global' })]);
    const domainPanel = await browser.newPage();
    await domainPanel.setViewport({ width: 1400, height: 900 });
    const domainPanelErrors = [];
    domainPanel.on('pageerror', (e) => domainPanelErrors.push(e.message));
    await domainPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${domainRule.id}`);
    await delay(500);
    const badgeText = await domainPanel.$eval('#rule-list .badge-domain', (el) => el.textContent).catch(() => '');
    check('domínio/UI: selo da lista mostra o padrão', badgeText === '*.meusite.com', badgeText);
    await selectRuleListFilter(domainPanel, 'domain');
    await delay(200);
    const filtered = await domainPanel.$$eval('#rule-list .rule-title', (titles) => titles.map((title) => title.textContent));
    check('domínio/UI: filtro "Só de domínio"', filtered.join() === 'regra de domínio', JSON.stringify(filtered));
    await selectRuleListFilter(domainPanel, 'all');
    const editorState = await domainPanel.evaluate(() => ({
      pattern: document.querySelector('.domain-scope-input')?.value,
      suggestions: [...document.querySelectorAll('.domain-scope-suggestion')].map((b) => b.textContent),
    }));
    check('domínio/UI: editor mostra o padrão e sugere o host da URL',
      editorState.pattern === '*.meusite.com' && editorState.suggestions.includes('api.meusite.com'), JSON.stringify(editorState));
    await domainPanel.$eval('.domain-scope-editor', (el) => el.scrollIntoView({ block: 'center' })).catch(() => undefined);
    await domainPanel.screenshot({ path: path.join(screenshotDir, 'escopo-dominio.png') });
    check('domínio/UI: sem erros de JavaScript', domainPanelErrors.length === 0, domainPanelErrors.join(' | '));
    await domainPanel.close();
    await pageIp.close();
    await pageLocal.close();
    await setRules([]);
  }

  // ── WebSocket e SSE: mock sem servidor, evento nomeado, modify sobre servidor real e editor ──
  const wsMockRule = makeRule({
    name: 'ws mock', mode: 'stream', match: { url: '/ws-mock', matchType: 'contains', methods: [] },
    stream: { protocol: 'websocket', behavior: 'mock', loop: false, closeAfter: true, messages: [{ delayMs: 0, data: '{"n":1}' }, { delayMs: 50, data: '{"n":2}' }] },
  });
  const sseMockRule = makeRule({
    name: 'sse mock', mode: 'stream', match: { url: '/sse-mock', matchType: 'contains', methods: [] },
    stream: { protocol: 'sse', behavior: 'mock', loop: false, closeAfter: true, messages: [{ delayMs: 0, data: 'geral' }, { delayMs: 20, data: '{"preco":5}', event: 'preco' }] },
  });
  await setRules([
    wsMockRule,
    sseMockRule,
    makeRule({
      name: 'ws modify', mode: 'stream', match: { url: '/ws-real', matchType: 'contains', methods: [] },
      stream: { protocol: 'websocket', behavior: 'modify', loop: false, messages: [], incoming: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '99' }] } },
    }),
    makeRule({
      name: 'sse modify', mode: 'stream', match: { url: '/sse-real', matchType: 'contains', methods: [] },
      stream: { protocol: 'sse', behavior: 'modify', loop: false, messages: [], incoming: { type: 'regex', pattern: 'tick|1', flags: 'g', replacement: 'X' } },
    }),
    // Regra de mock HTTP na mesma URL não pega o WebSocket (e a stream não pega o fetch).
    makeRule({ name: 'http na url do ws', mode: 'mock', match: { url: '/ws-mock', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'replace', content: '{"http":true}' } } }),
  ]);
  const streamPage = await browser.newPage();
  const streamPageErrors = [];
  streamPage.on('pageerror', (e) => streamPageErrors.push(e.message));
  await streamPage.goto(`${origin}/page?aba=stream`);
  await delay(300);
  const streams = await streamPage.evaluate(async (port) => {
    const wsMock = await new Promise((resolve) => {
      const events = [];
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws-mock`);
      events.push(`state:${socket.readyState}`);
      socket.onopen = () => { events.push(`open:${socket.readyState}`); socket.send('ignorado'); };
      socket.addEventListener('message', (e) => events.push(`msg:${e.data}`));
      socket.onclose = (e) => resolve({
        events: [...events, `close:${e.code}:${socket.readyState}`],
        isInstance: socket instanceof WebSocket, name: WebSocket.name, open: WebSocket.OPEN, url: socket.url,
      });
      setTimeout(() => resolve({ events, timeout: true }), 3000);
    });
    const sseMock = await new Promise((resolve) => {
      const events = [];
      const source = new EventSource('/sse-mock');
      source.onopen = () => events.push('open');
      source.onmessage = (e) => events.push(`message:${e.data}`);
      source.addEventListener('preco', (e) => events.push(`preco:${e.data}`));
      source.onerror = () => resolve({ events: [...events, `error:${source.readyState}`], isInstance: source instanceof EventSource });
      setTimeout(() => resolve({ events, timeout: true }), 3000);
    });
    const wsReal = await new Promise((resolve) => {
      const messages = [];
      // URL relativa: o navegador (e o motor) trocam http por ws.
      const socket = new WebSocket('/ws-real');
      socket.onmessage = (e) => {
        messages.push(e.data);
        if (messages.length === 2) { socket.close(); resolve(messages); }
      };
      socket.onerror = () => resolve([...messages, 'erro']);
      setTimeout(() => resolve(messages), 3000);
    });
    const sseReal = await new Promise((resolve) => {
      const messages = [];
      const source = new EventSource('/sse-real');
      const collect = (e) => {
        messages.push(`${e.type}:${e.data}`);
        if (messages.length === 2) { source.close(); resolve(messages); }
      };
      source.onmessage = collect;
      source.addEventListener('preco', collect);
      setTimeout(() => resolve(messages), 3000);
    });
    const native = new WebSocket(`ws://127.0.0.1:${port}/sem-regra`);
    native.onerror = () => undefined;
    const isNative = native instanceof WebSocket && Object.getPrototypeOf(native) !== WebSocket.prototype;
    native.close();
    const httpOnWsUrl = await fetch('/ws-mock').then((r) => r.json());
    return { wsMock, sseMock, wsReal, sseReal, isNative, httpOnWsUrl };
  }, new URL(origin).port);
  check('page/WebSocket: mock sem servidor (open, mensagens na ordem, send ignorado, close no fim)',
    streams.wsMock.events?.join() === 'state:0,open:1,msg:{"n":1},msg:{"n":2},close:1000:3' && streams.wsMock.isInstance
      && streams.wsMock.name === 'WebSocket' && streams.wsMock.open === 1, JSON.stringify(streams.wsMock));
  check('page/SSE: mock com evento nomeado e encerramento no fim',
    streams.sseMock.events?.join() === 'open,message:geral,preco:{"preco":5},error:2' && streams.sseMock.isInstance, JSON.stringify(streams.sseMock));
  check('page/WebSocket: modify altera a mensagem do servidor real (a que não é JSON passa igual)',
    streams.wsReal.join('|') === '{"price":99,"item":"a"}|tick 2', JSON.stringify(streams.wsReal));
  check('page/SSE: modify aplica regex nas mensagens do servidor real, inclusive no evento nomeado',
    streams.sseReal.join('|') === 'message:X X|preco:{"price":X}', JSON.stringify(streams.sseReal));
  check('page/stream: sem regra, WebSocket nativo; regra HTTP e regra stream não se misturam',
    streams.isNative && streams.httpOnWsUrl.http === true, JSON.stringify({ isNative: streams.isNative, http: streams.httpOnWsUrl }));
  await delay(300);
  const streamHits = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
  const streamHitNames = new Set(streamHits.map((hit) => hit.ruleName).filter((name) => ['ws mock', 'sse mock', 'ws modify', 'sse modify'].includes(name)));
  check('log: conexões WebSocket/SSE aparecem no log', streamHitNames.size === 4, [...streamHitNames].join());
  check('page/stream: sem erros de JavaScript na página', streamPageErrors.length === 0, streamPageErrors.join(' | '));
  await streamPage.close();
  const streamPanel = await browser.newPage();
  await streamPanel.setViewport({ width: 1400, height: 1000 });
  const streamPanelErrors = [];
  streamPanel.on('pageerror', (e) => streamPanelErrors.push(e.message));
  await streamPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${sseMockRule.id}`);
  await delay(500);
  const streamEditor = await streamPanel.evaluate(() => ({
    activeMode: document.querySelector('.editor-mode .segmented button.active')?.textContent,
    messages: document.querySelectorAll('.stream-message').length,
    events: [...document.querySelectorAll('.stream-message-event')].map((input) => input.value),
    data: [...document.querySelectorAll('.stream-message-data')].map((input) => input.value),
    hasSequence: !!document.querySelector('details.sequence'),
  }));
  check('UI/editor: modo WebSocket/SSE mostra as mensagens com atraso, evento e conteúdo',
    streamEditor.activeMode === 'WebSocket / SSE' && streamEditor.messages === 2 && streamEditor.events.join() === ',preco'
      && streamEditor.data[1] === '{"preco":5}' && !streamEditor.hasSequence, JSON.stringify(streamEditor));
  // Rola até o botão: na borda de baixo ele fica sob a barra fixa de Salvar (o clique cairia nela).
  await streamPanel.$eval('.stream-add-message', (el) => el.scrollIntoView({ block: 'center' }));
  await streamPanel.click('.stream-add-message');
  await delay(200);
  const messagesAfterAdd = await streamPanel.$$eval('.stream-message', (items) => items.length);
  check('UI/editor: adicionar mensagem no stream', messagesAfterAdd === 3, String(messagesAfterAdd));
  await streamPanel.screenshot({ path: path.join(screenshotDir, 'editor-stream.png'), fullPage: true });
  const cdpStreamRule = makeRule({ ...wsMockRule, id: crypto.randomUUID(), name: 'ws no cdp', engine: 'cdp' });
  await setRules([cdpStreamRule]);
  // A mensagem nova deixou o rascunho alterado: fecha sem o aviso de sair e abre outra aba.
  await streamPanel.close();
  const cdpStreamPanel = await browser.newPage();
  cdpStreamPanel.on('pageerror', (e) => streamPanelErrors.push(e.message));
  await cdpStreamPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${cdpStreamRule.id}`);
  await delay(500);
  const cdpStreamWarning = await cdpStreamPanel.$('.stream-cdp-warning');
  check('UI/editor: regra stream no motor CDP mostra o aviso de que é ignorada', !!cdpStreamWarning);
  check('UI/stream: sem erros de JavaScript', streamPanelErrors.length === 0, streamPanelErrors.join(' | '));
  await cdpStreamPanel.close();
  await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
  await setRules([]);

  /** Permissão opcional concedida? (offscreen = Código JS; userScripts = injeções JS) */
  const hasOptionalPermission = (name) => worker.evaluate((n) => chrome.permissions.contains({ permissions: [n] }), name);

  // ── Permissões opcionais: sem "offscreen" o Código JS não roda e a resposta segue original ──
  {
    const startStates = { offscreen: await hasOptionalPermission('offscreen'), userScripts: await hasOptionalPermission('userScripts') };
    check('permissões: offscreen e userScripts são opcionais (começam sem conceder)', !startStates.offscreen && !startStates.userScripts,
      JSON.stringify(startStates));
    const noPermissionCode = "return { trocado: true }";
    const readPermissionError = async (ruleName) => {
      const hits = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
      return hits.find((hit) => hit.ruleName === ruleName)?.change?.scriptError ?? '';
    };
    for (const engine of ['page', 'cdp']) {
      const ruleName = `script sem permissão ${engine}`;
      await setRules([makeRule({ name: ruleName, engine, match: { url: '/api/data?sem-permissao', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'script', code: noPermissionCode } } })]);
      if (engine === 'page') await pageB.reload();
      await delay(engine === 'page' ? 300 : 800);
      const body = await pageB.evaluate(() => fetch('/api/data?sem-permissao=1').then((r) => r.json()));
      await delay(300);
      const scriptError = await readPermissionError(ruleName);
      // O service worker do headless fala inglês (como as outras mensagens de erro do código).
      check(`${engine}: Código JS sem a permissão segue com a resposta original e o Log diz "permissão necessária"`,
        body.user?.name === 'Ana' && body.trocado === undefined && /^(Permissão necessária|Permission required)/.test(scriptError), JSON.stringify({ body, scriptError }));
    }
    // Editor: o aviso explica e o "Permitir" faz o pedido nativo no clique (o headless aceita sozinho).
    const permissionRule = makeRule({ name: 'código JS sem permissão', match: { url: '/api/data', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'script', code: noPermissionCode } } });
    await setRules([permissionRule]);
    const permissionPanel = await browser.newPage();
    await permissionPanel.setViewport({ width: 1400, height: 1100 });
    const permissionPanelErrors = [];
    permissionPanel.on('pageerror', (e) => permissionPanelErrors.push(e.message));
    await permissionPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${permissionRule.id}`);
    await delay(500);
    const isScriptNoticeShown = await permissionPanel.$('.permission-notice[data-permission="offscreen"]') !== null;
    check('UI/código JS: sem a permissão, o editor mostra o aviso com "Permitir"', isScriptNoticeShown);
    if (isScriptNoticeShown) {
      const scriptNotice = await permissionPanel.$('.permission-notice[data-permission="offscreen"]');
      await scriptNotice.scrollIntoView();
      await scriptNotice.screenshot({ path: path.join(screenshotDir, 'editor-codigo-js-permissao.png') });
      await permissionPanel.click('.permission-notice[data-permission="offscreen"] .permission-notice-allow');
      await delay(600);
    }
    const isScriptNoticeGone = await permissionPanel.$('.permission-notice[data-permission="offscreen"]') === null;
    check('UI/código JS: "Permitir" concede a permissão e o aviso some', await hasOptionalPermission('offscreen') && isScriptNoticeGone);
    check('UI/permissão: sem erros de JavaScript', permissionPanelErrors.length === 0, permissionPanelErrors.join(' | '));
    await permissionPanel.close();
    await setRules([]);
  }

  // ── Código JS na resposta: sandbox (offscreen) nos dois motores, erro e tempo esgotado ──
  {
    const filterCode = [
      'const items = response.json.items.filter((i) => i.stock > 0);',
      "return { status: 202, headers: { 'X-Script': 'sim' }, body: { items, total: items.reduce((s, i) => s + i.price, 0), hit: context.hit, method: request.method } };",
    ].join('\n');
    const makeScriptRules = (engine) => [
      makeRule({ name: `script filtra ${engine}`, engine, match: { url: '/api/products', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'script', code: filterCode } } }),
      makeRule({ name: `script mock ${engine}`, engine, mode: 'mock', match: { url: '/api/script-mock', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'script', code: "return { mock: true, q: new URL(request.url).searchParams.get('q'), fetchType: typeof fetch, xhrType: typeof XMLHttpRequest, docType: typeof document, body: response.body }" } } }),
      makeRule({ name: `script erro ${engine}`, engine, match: { url: '/api/data?script=erro', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'script', code: "throw new Error('falhou de propósito')" } } }),
      makeRule({ name: `script loop ${engine}`, engine, match: { url: '/api/status?code=200&script=loop', matchType: 'contains', methods: [] },
        response: { headers: [], body: { type: 'script', code: 'while (true) {}' } } }),
    ];
    const runScriptCases = (page) => page.evaluate(async () => {
      const filtered = await fetch('/api/products').then(async (r) => ({ status: r.status, header: r.headers.get('x-script'), body: await r.json() }));
      const mocked = await fetch('/api/script-mock?q=abc').then((r) => r.json());
      const failed = await fetch('/api/data?script=erro').then((r) => r.json());
      // Durante o while(true) a página precisa continuar viva: o contador do setInterval tem que andar.
      let ticks = 0;
      const interval = setInterval(() => { ticks++; }, 50);
      const startedAt = performance.now();
      const looped = await fetch('/api/status?code=200&script=loop').then(async (r) => ({ status: r.status, body: await r.json() }));
      clearInterval(interval);
      return { filtered, mocked, failed, looped, loopMs: Math.round(performance.now() - startedAt), ticks };
    });
    const checkScriptCases = (engine, cases) => {
      check(`${engine}: código JS filtra itens, soma o total e troca status/header`,
        cases.filtered.status === 202 && cases.filtered.header === 'sim' && cases.filtered.body.items.map((i) => i.id).join() === '2,3'
          && cases.filtered.body.total === 12 && cases.filtered.body.hit === 1 && cases.filtered.body.method === 'GET',
        JSON.stringify(cases.filtered));
      check(`${engine}: código JS no mock, sem rede nem DOM na sandbox`,
        cases.mocked.mock === true && cases.mocked.q === 'abc' && cases.mocked.fetchType === 'undefined'
          && cases.mocked.xhrType === 'undefined' && cases.mocked.docType === 'undefined' && cases.mocked.body === '',
        JSON.stringify(cases.mocked));
      check(`${engine}: código com erro segue com a resposta original`, cases.failed.user?.name === 'Ana' && cases.failed.price === 10, JSON.stringify(cases.failed));
      check(`${engine}: while(true) cai no tempo esgotado sem travar a página`,
        cases.looped.status === 200 && cases.looped.body.code === 200 && cases.loopMs >= 1800 && cases.loopMs < 8000 && cases.ticks >= 15,
        JSON.stringify({ loopMs: cases.loopMs, ticks: cases.ticks, body: cases.looped.body }));
    };
    const readScriptErrors = async (engine) => {
      const hits = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
      return {
        error: hits.find((hit) => hit.ruleName === `script erro ${engine}`)?.change?.scriptError ?? '',
        timeout: hits.find((hit) => hit.ruleName === `script loop ${engine}`)?.change?.scriptError ?? '',
      };
    };

    await setRules(makeScriptRules('page'));
    await pageB.reload();
    await delay(300);
    const pageScript = await runScriptCases(pageB);
    checkScriptCases('page', pageScript);
    const pageXhr = await xhrJson(pageB, '/api/products');
    check('page/XHR: código JS aplicado', pageXhr.status === 202 && pageXhr.body?.total === 12, JSON.stringify(pageXhr));
    await delay(300);
    const pageScriptErrors = await readScriptErrors('page');
    check('page: erro e tempo esgotado do código vão para o Log',
      pageScriptErrors.error.includes('falhou de propósito') && pageScriptErrors.timeout.includes('2000'), JSON.stringify(pageScriptErrors));

    await setRules(makeScriptRules('cdp'));
    await delay(800);
    const cdpScript = await runScriptCases(pageB);
    checkScriptCases('cdp', cdpScript);
    await delay(300);
    const cdpScriptErrors = await readScriptErrors('cdp');
    check('cdp: erro e tempo esgotado do código vão para o Log',
      cdpScriptErrors.error.includes('falhou de propósito') && cdpScriptErrors.timeout.includes('2000'), JSON.stringify(cdpScriptErrors));

    // Editor: opção "Código JS", Testar com a resposta do Enviar e a prévia "Comparar".
    const scriptRule = makeRule({
      name: 'código JS no editor', match: { url: '/api/products', matchType: 'contains', methods: [] },
      curl: { url: `${origin}/api/products`, method: 'GET', headers: [] },
      response: { headers: [], body: { type: 'script', code: filterCode } },
    });
    await setRules([scriptRule]);
    const scriptPanel = await browser.newPage();
    await scriptPanel.setViewport({ width: 1400, height: 1100 });
    const scriptPanelErrors = [];
    scriptPanel.on('pageerror', (e) => scriptPanelErrors.push(e.message));
    await scriptPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${scriptRule.id}`);
    await delay(500);
    const scriptOption = await scriptPanel.evaluate(() => [...document.querySelectorAll('.segmented button.active')].some((b) => b.textContent === 'Código JS'));
    await scriptPanel.click('.pm-send');
    await delay(800);
    // Centraliza antes: perto do fim da tela o botão fica embaixo da barra fixa de Salvar.
    await scriptPanel.$eval('.script-test-button', (el) => el.scrollIntoView({ block: 'center' }));
    await scriptPanel.click('.script-test-button');
    await delay(800);
    const scriptTest = await scriptPanel.evaluate(() => ({
      status: document.querySelector('.script-test-status')?.textContent ?? '',
      output: document.querySelector('.script-test-output')?.textContent ?? '',
    }));
    check('UI/código JS: opção ativa e "Testar" mostra o resultado da sandbox',
      scriptOption && scriptTest.output.includes('Status: 202') && scriptTest.output.includes('"total": 12'), JSON.stringify({ scriptOption, ...scriptTest }));
    await scriptPanel.evaluate(() => {
      [...document.querySelectorAll('.pm-response .pm-tabs button')].find((button) => button.textContent === 'Com a regra aplicada')?.click();
    });
    await delay(800);
    const scriptPreview = await scriptPanel.evaluate(() => ({
      summary: document.querySelector('.rule-preview-summary')?.textContent ?? '',
      lines: [...document.querySelectorAll('.rule-preview pre.diff > div')].map((line) => `${line.className}|${line.textContent}`),
    }));
    check('UI/código JS: "Comparar" roda o código (200 → 202, total no diff)',
      scriptPreview.summary.includes('200 → 202') && scriptPreview.lines.some((line) => line.startsWith('diff-added') && line.includes('"total": 12')),
      JSON.stringify(scriptPreview));
    // Erro no código: o Testar mostra a mensagem.
    await setCodeFieldValue(scriptPanel, '[data-code-field="script"]', 'return response.json.naoExiste.campo');
    // Centraliza antes: perto do fim da tela o botão fica embaixo da barra fixa de Salvar.
    await scriptPanel.$eval('.script-test-button', (el) => el.scrollIntoView({ block: 'center' }));
    await scriptPanel.click('.script-test-button');
    await delay(800);
    const scriptTestError = await scriptPanel.$eval('.script-test-status', (el) => ({ text: el.textContent, isError: el.classList.contains('status-error') }));
    check('UI/código JS: erro do código aparece no Testar', scriptTestError.isError && scriptTestError.text.includes('TypeError'), JSON.stringify(scriptTestError));
    // O exemplo é o placeholder do editor: aparece quando o campo fica vazio.
    await setCodeFieldValue(scriptPanel, '[data-code-field="script"]', '');
    const scriptExample = await scriptPanel.$eval('[data-code-field="script"] .cm-placeholder', (el) => el.textContent);
    await setCodeFieldValue(scriptPanel, '[data-code-field="script"]', scriptExample);
    await scriptPanel.evaluate(() => { document.querySelector('details.script-help').open = true; });
    // Centraliza antes: perto do fim da tela o botão fica embaixo da barra fixa de Salvar.
    await scriptPanel.$eval('.script-test-button', (el) => el.scrollIntoView({ block: 'center' }));
    await scriptPanel.click('.script-test-button');
    await delay(800);
    const scriptEditorSection = await scriptPanel.evaluateHandle(() => document.querySelector('.script-editor').closest('.editor-subsection'));
    await scriptEditorSection.screenshot({ path: path.join(screenshotDir, 'editor-codigo-js.png') });
    check('UI/código JS: sem erros de JavaScript', scriptPanelErrors.length === 0, scriptPanelErrors.join(' | '));
    await scriptPanel.close();
    await setRules([]);
  }

  // ── Injeções de JS/CSS: CSS criado pelo editor muda a cor ao vivo; JS pelo chrome.userScripts grava no localStorage ──
  {
    const getInjections = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.injections'))['webhutt.injections'] ?? []);
    const setInjections = (list) => worker.evaluate((l) => chrome.storage.local.set({ 'webhutt.injections': l }), list);
    const injPanel = await browser.newPage();
    await injPanel.setViewport({ width: 1400, height: 900 });
    const injPanelErrors = [];
    injPanel.on('pageerror', (e) => injPanelErrors.push(e.message));
    await injPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(500);
    // Injeção CSS criada pelo editor (salvamento automático ao sair do campo).
    // A lista é redesenhada quando o painel termina de carregar: clica no botão que existir na hora.
    await injPanel.waitForSelector('#new-injection');
    await injPanel.evaluate(() => document.querySelector('#new-injection')?.click());
    await injPanel.waitForSelector('.injection-editor', { timeout: 3000 });
    await injPanel.click('.injection-editor .editor-title-input', { clickCount: 3 });
    await injPanel.keyboard.type('Título vermelho');
    await injPanel.type('.injection-pattern', '/page?inj=');
    // Digitação de verdade no editor de código (os colchetes que ele fecha sozinho são pulados ao digitar).
    await waitForCodeField(injPanel, '[data-code-field="injection"]');
    await injPanel.click('[data-code-field="injection"] .cm-content');
    await injPanel.keyboard.type('#t { color: rgb(255, 0, 0) !important; }');
    // Sair do campo dispara o salvamento; o editor pode ser redesenhado, então não clica num nó dele.
    await injPanel.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await delay(1600);
    const [cssInjection] = await getInjections();
    check('injeção/editor: CSS novo salvo sozinho ao sair do campo', cssInjection?.kind === 'css' && cssInjection.name === 'Título vermelho'
      && cssInjection.match.url === '/page?inj=' && cssInjection.code.includes('rgb(255, 0, 0)'), JSON.stringify(cssInjection));
    const sectionRows = await injPanel.$$eval('.injection-section .injection-row .rule-title', (titles) => titles.map((title) => title.textContent));
    check('injeção/lista: aparece na seção "Injeções" da lista lateral', sectionRows.join() === 'Título vermelho', JSON.stringify(sectionRows));
    await injPanel.screenshot({ path: path.join(screenshotDir, 'painel-injecao-css.png') });

    const injPage = await browser.newPage();
    const readTitleColor = () => injPage.$eval('#t', (el) => getComputedStyle(el).color);
    await injPage.goto(`${origin}/page?inj=1`);
    await delay(400);
    check('injeção/CSS: muda a cor do elemento na página que casa', (await readTitleColor()) === 'rgb(255, 0, 0)', await readTitleColor());
    await injPage.goto(`${origin}/page?outra=1`);
    await delay(400);
    check('injeção/CSS: página que não casa fica como está', (await readTitleColor()) !== 'rgb(255, 0, 0)', await readTitleColor());
    await injPage.goto(`${origin}/page?inj=1`);
    await delay(400);
    await injPanel.bringToFront(); // aba em segundo plano não processa o clique
    await injPanel.click('.injection-row .switch');
    await delay(700);
    const colorWhenOff = await readTitleColor();
    await injPanel.click('.injection-row .switch');
    await delay(700);
    const colorWhenOnAgain = await readTitleColor();
    check('injeção/CSS: desligar remove o CSS da aba aberta e religar devolve', colorWhenOff !== 'rgb(255, 0, 0)' && colorWhenOnAgain === 'rgb(255, 0, 0)',
      JSON.stringify({ colorWhenOff, colorWhenOnAgain }));
    const previousGroups = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups']);
    await worker.evaluate((groups) => chrome.storage.local.set({ 'webhutt.groups': [...(groups ?? []), {
      id: 'grupo-injecao', name: 'Grupo da injeção', enabled: false, collapsed: false, createdAt: Date.now(),
    }] }), previousGroups);
    await setInjections([{ ...(await getInjections())[0], groupId: 'grupo-injecao' }]);
    await delay(700);
    check('injeção/grupo: grupo desligado tira o CSS da página', (await readTitleColor()) !== 'rgb(255, 0, 0)', await readTitleColor());
    await worker.evaluate((groups) => (groups ? chrome.storage.local.set({ 'webhutt.groups': groups }) : chrome.storage.local.remove('webhutt.groups')), previousGroups);

    // JS: fica parado (com aviso no editor) até liberar os scripts de usuário.
    const now = Date.now();
    const jsInjection = {
      id: 'injecao-js', name: 'Flag no localStorage', enabled: true, match: { url: '/page?inj=', matchType: 'contains' }, kind: 'js',
      code: "localStorage.setItem('webhuttbr-flag', 'ligada');\nwindow.__webhuttbrInjected = (window.__webhuttbrInjected ?? 0) + 1; // comentário na última linha",
      runAt: 'document_start', createdAt: now, updatedAt: now,
    };
    const brokenInjection = { ...jsInjection, id: 'injecao-com-erro', name: 'Com erro', code: "throw new Error('boom');" };
    await setInjections([jsInjection, brokenInjection]);
    await delay(400);
    await injPanel.evaluate(() => [...document.querySelectorAll('.injection-row')].find((row) => row.textContent.includes('Flag no localStorage'))?.click());
    await delay(300);
    // Primeiro a permissão opcional "userScripts" (aviso com "Permitir"); depois a chave do navegador.
    const jsNotices = await injPanel.evaluate(() => ({
      permission: !!document.querySelector('.permission-notice[data-permission="userScripts"]'),
      steps: !!document.querySelector('.injection-blocked'),
    }));
    check('injeção/JS: sem a permissão opcional, o editor mostra o aviso com "Permitir" (antes do passo a passo)',
      jsNotices.permission && !jsNotices.steps, JSON.stringify(jsNotices));
    await injPanel.screenshot({ path: path.join(screenshotDir, 'painel-injecao-js-permissao.png') });
    await injPanel.click('.permission-notice[data-permission="userScripts"] .permission-notice-allow');
    await delay(600);
    check('injeção/JS: "Permitir" concede a permissão userScripts', await hasOptionalPermission('userScripts'));
    const isNoticeShown = await injPanel.$('.injection-blocked') !== null;
    check('injeção/JS: sem "Permitir scripts de usuário", o editor mostra o aviso com o passo a passo', isNoticeShown);
    await injPanel.screenshot({ path: path.join(screenshotDir, 'painel-injecao-js-bloqueada.png') });
    // Liga a chave "Permitir scripts de usuário" como o usuário faria em chrome://extensions.
    const extensionsPage = await browser.newPage();
    await extensionsPage.goto(`chrome://extensions/?id=${extensionId}`);
    await delay(500);
    const allowResult = await extensionsPage.evaluate((id) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, userScriptsAccess: true })
      .then(() => 'ok', (error) => String(error)), extensionId).catch((error) => String(error));
    await extensionsPage.close();
    if (allowResult !== 'ok') {
      check('injeção/JS: liberar scripts de usuário no headless', false, allowResult);
    } else {
      await injPanel.bringToFront();
      await injPanel.evaluate(() => [...document.querySelectorAll('.injection-blocked .btn')].at(-1)?.click()); // "Verificar de novo"
      await delay(600);
      const isNoticeGone = await injPanel.$('.injection-blocked') === null;
      const registeredIds = await worker.evaluate(async () => (await chrome.userScripts.getScripts()).map((script) => script.id));
      check('injeção/JS: "Verificar de novo" some com o aviso e registra os scripts', isNoticeGone
        && registeredIds.includes('webhuttbr-injection-injecao-js'), JSON.stringify({ isNoticeGone, registeredIds }));
      await injPage.bringToFront();
      await injPage.goto(`${origin}/page?inj=2`);
      await delay(300);
      const jsResult = await injPage.evaluate(() => ({
        flag: localStorage.getItem('webhuttbr-flag'), runs: window.__webhuttbrInjected, title: document.querySelector('#t')?.textContent,
      }));
      check('injeção/JS: grava no localStorage da página, uma vez, e o erro de outra injeção não quebra a página',
        jsResult.flag === 'ligada' && jsResult.runs === 1 && jsResult.title === 'ORIGINAL', JSON.stringify(jsResult));
      await injPage.evaluate(() => localStorage.removeItem('webhuttbr-flag'));
      await injPage.goto(`${origin}/page?outra=2`);
      await delay(300);
      const jsOutside = await injPage.evaluate(() => ({ flag: localStorage.getItem('webhuttbr-flag'), runs: window.__webhuttbrInjected ?? null }));
      check('injeção/JS: página que não casa não roda o script', jsOutside.flag === null && jsOutside.runs === null, JSON.stringify(jsOutside));
      await setInjections([{ ...jsInjection, enabled: false }]);
      await delay(500);
      const idsAfterOff = await worker.evaluate(async () => (await chrome.userScripts.getScripts()).map((script) => script.id));
      check('injeção/JS: desligar tira o registro do chrome.userScripts', idsAfterOff.length === 0, JSON.stringify(idsAfterOff));
    }
    check('injeção/painel: sem erros de JavaScript', injPanelErrors.length === 0, injPanelErrors.join(' | '));
    await setInjections([]);
    await injPage.close();
    await injPanel.close();
  }

  // Importar de outros apps (Requestly, ModHeader) e Coleções de API: enviar, criar regra, salvar na coleção.
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.apiCollections']));
    const requestlyPath = path.join(userDataDir, 'requestly-rules.json');
    await writeFile(requestlyPath, JSON.stringify([
      { id: 'Group_1', name: 'Checkout', objectType: 'group', status: 'Active' },
      { id: 'Redirect_1', name: 'Para v2', objectType: 'rule', ruleType: 'Redirect', status: 'Active', groupId: 'Group_1',
        pairs: [{ destinationType: 'url', destination: `${origin}/api/v2/inspect`, source: { key: 'Url', operator: 'Contains', value: '/api/inspect' } }] },
      { id: 'Cancel_1', name: 'Bloquear', objectType: 'rule', ruleType: 'Cancel', status: 'Active', groupId: '',
        pairs: [{ source: { key: 'host', operator: 'Contains', value: 'analytics' } }] },
      { id: 'Script_1', name: 'Script', objectType: 'rule', ruleType: 'Script', status: 'Active', pairs: [] },
    ]));
    const modHeaderPath = path.join(userDataDir, 'modheader.json');
    await writeFile(modHeaderPath, JSON.stringify([{
      title: 'Perfil QA', shortTitle: '1', version: 2,
      headers: [{ enabled: true, name: 'X-Custom', value: 'modheader' }], respHeaders: [],
      urlFilters: [{ enabled: true, urlRegex: '.*/api/inspect.*' }],
    }]));
    const importPanel = await browser.newPage();
    await importPanel.setViewport({ width: 1400, height: 900 });
    const importErrors = [];
    importPanel.on('pageerror', (e) => importErrors.push(e.message));
    const importNativeDialogs = [];
    importPanel.on('dialog', (dialog) => {
      importNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await importPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(300);
    await (await importPanel.$('#import-file')).uploadFile(requestlyPath);
    await importPanel.waitForSelector('dialog.import-report-dialog', { timeout: 3000 }).catch(() => null);
    const reportText = await importPanel.$eval('dialog.import-report-dialog', (d) => d.textContent).catch(() => '');
    await importPanel.screenshot({ path: path.join(screenshotDir, 'importar-requestly.png') });
    await importPanel.click('[data-action="close-import-report"]').catch(() => {});
    await (await importPanel.$('#import-file')).uploadFile(modHeaderPath);
    await delay(600);
    const imported = await worker.evaluate(async () => chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']));
    const importedGroups = imported['webhutt.groups'] ?? [];
    const importedRules = imported['webhutt.rules'] ?? [];
    const checkoutGroup = importedGroups.find((g) => g.name === 'Checkout');
    const redirectRule = importedRules.find((r) => r.name === 'Para v2');
    check('importar Requestly: grupos desligados, Redirect e Cancel convertidos, Script no relatório',
      checkoutGroup?.enabled === false && redirectRule?.groupId === checkoutGroup.id
        && redirectRule.request?.redirectUrl === `${origin}/api/v2/inspect`
        && importedRules.some((r) => r.name === 'Bloquear' && r.mode === 'fail' && r.failureReason === 'blocked')
        && reportText.includes('Script'),
      JSON.stringify({ groups: importedGroups.map((g) => [g.name, g.enabled]), rules: importedRules.map((r) => r.name), reportText }));
    const profileGroup = importedGroups.find((g) => g.name === 'Perfil QA');
    const profileRule = importedRules.find((r) => r.groupId === profileGroup?.id);
    check('importar ModHeader: perfil vira grupo desligado com os headers da requisição',
      profileGroup?.enabled === false && profileRule?.request?.headers?.[0]?.name === 'X-Custom' && profileRule.match.matchType === 'regex',
      JSON.stringify(profileRule ?? null));

    // Liga o grupo do perfil e confere no motor página que o header importado chega ao servidor.
    await worker.evaluate((id) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((g) => (g.id === id ? { ...g, enabled: true } : g)),
    })), profileGroup?.id);
    await delay(400);
    const headerApplied = await fetchJson(pageB, '/api/inspect');
    check('ModHeader importado: header aplicado pelo motor página depois de ligar o grupo', headerApplied.custom === 'modheader', JSON.stringify(headerApplied));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));

    // Coleções: cria coleção, requisição, Enviar e confere a resposta.
    await importPanel.click('.app-rail .rail-item[data-view="collections"]');
    await importPanel.click('#new-collection');
    // Nome da coleção na janela própria: o campo já vem com o nome padrão selecionado.
    await importPanel.waitForSelector('dialog.app-dialog [data-dialog-field="value"]', { timeout: 3000 });
    await importPanel.keyboard.type('Minha API');
    await importPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
    await importPanel.waitForSelector('.collection-card [data-action="add-request"]', { timeout: 3000 });
    await importPanel.click('.collection-card [data-action="add-request"]');
    await importPanel.waitForSelector('#collection-editor .pm-url', { timeout: 3000 });
    await importPanel.type('#collection-editor .pm-url', `${origin}/api/data`);
    await importPanel.click('[data-shortcut="send-saved-request"]');
    await importPanel.waitForSelector('.collection-response', { timeout: 5000 }).catch(() => null);
    const responseText = await importPanel.$eval('#collection-editor', (el) => el.textContent).catch(() => '');
    await delay(700); // salvamento automático
    const storedCollections = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.apiCollections'))['webhutt.apiCollections']);
    check('coleções: cria coleção com requisição, Enviar mostra a resposta e salva sozinho',
      responseText.includes('200') && responseText.includes('Ana')
        && storedCollections?.[0]?.name === 'Minha API' && storedCollections[0].requests[0]?.request.url === `${origin}/api/data`,
      JSON.stringify({ storedCollections, responseText: responseText.slice(0, 200) }));
    await importPanel.screenshot({ path: path.join(screenshotDir, 'colecoes.png') });

    // "Criar regra a partir desta requisição" abre o editor de regra com URL e body da resposta.
    await importPanel.click('[data-action="create-rule-from-request"]');
    await delay(300);
    const ruleEditorState = await importPanel.evaluate(() => ({
      rulesVisible: !document.getElementById('rules-view').classList.contains('hidden'),
      url: document.querySelector('#editor-container .pm-url')?.value ?? '',
      text: [...document.querySelectorAll('#editor-container textarea'), ...document.querySelectorAll('#editor-container [data-code-field]')]
        .map((area) => area.webHuttBrCodeField?.getValue() ?? area.value).join(' '),
    }));
    check('coleções: "Criar regra" abre o editor com a URL e o body da última resposta',
      ruleEditorState.rulesVisible && ruleEditorState.url === `${origin}/api/data` && ruleEditorState.text.includes('Ana'),
      JSON.stringify(ruleEditorState));

    // "Salvar na coleção…" pelo card da regra.
    await openEditorStep(importPanel, 'request');
    await importPanel.click('#editor-container [data-action="save-to-collection"]');
    await importPanel.waitForSelector('dialog.save-to-collection-dialog', { timeout: 3000 });
    await importPanel.click('[data-action="confirm-save-to-collection"]');
    await delay(400);
    const afterSave = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.apiCollections'))['webhutt.apiCollections']);
    check('regra: "Salvar na coleção…" guarda a requisição na coleção escolhida', afterSave?.[0]?.requests.length === 2, JSON.stringify(afterSave?.[0]?.requests.map((r) => r.name)));
    check('importar/coleções: sem erros de JavaScript', importErrors.length === 0, importErrors.join(' | '));
    check('importar/coleções: nenhuma janela nativa do navegador', importNativeDialogs.length === 0, importNativeDialogs.join(', '));
    await importPanel.close();
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.apiCollections'));
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
  }

  // ── Gravar sessão: popup grava a aba (DOM + rede + console), painel abre o player e exporta o HTML ──
  {
    const sessionPage = await browser.newPage();
    const sessionPageErrors = [];
    sessionPage.on('pageerror', (e) => sessionPageErrors.push(e.message));
    await sessionPage.goto(`${origin}/session-page`);
    const sessionTabId = await getTabId('/session-page');
    const sessionPopup = await browser.newPage();
    const sessionPopupErrors = [];
    sessionPopup.on('pageerror', (e) => sessionPopupErrors.push(e.message));
    await sessionPopup.setViewport({ width: 376, height: 900 });
    await sessionPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await sessionPage.bringToFront();
    await sessionPopup.reload();
    await sessionPopup.waitForSelector('#session-toggle:not([disabled])', { timeout: 3000 });
    const idleLabel = await sessionPopup.$eval('#session-toggle', (el) => el.textContent.trim());
    // Clique pelo DOM: o popup está atrás da página gravada (a "aba atual" já foi lida ao recarregar).
    const clickSessionToggle = () => sessionPopup.evaluate(() => document.getElementById('session-toggle').click());
    await clickSessionToggle();
    await delay(800);
    const recordingState = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.sessionRecording'))['webhutt.sessionRecording']);
    const recordingLabel = await sessionPopup.$eval('#session-toggle', (el) => el.textContent.trim());
    const recordingLook = await sessionPopup.evaluate(() => {
      const button = document.getElementById('session-toggle');
      const status = document.getElementById('session-status');
      return {
        pressed: button.getAttribute('aria-pressed'), dot: !!button.querySelector('.popup-rec-dot'), red: button.classList.contains('is-recording'),
        statusVisible: !status.classList.contains('hidden'), status: status.textContent, describedBy: button.getAttribute('aria-describedby'),
      };
    });
    check('sessão/popup: "Gravar sessão" vira "Parar (mm:ss)" e grava a aba', idleLabel === 'Gravar sessão'
      && /^Parar \(\d\d:\d\d\)$/.test(recordingLabel) && recordingState?.tabId === sessionTabId,
      JSON.stringify({ idleLabel, recordingLabel, recordingState }));
    check('sessão/popup: gravando, o botão fica vermelho com ponto pulsando, aria-pressed="true" e a linha de estado aparece',
      recordingLook.pressed === 'true' && recordingLook.dot && recordingLook.red && recordingLook.statusVisible
        && recordingLook.status.includes('gravando') && recordingLook.describedBy === 'session-status', JSON.stringify(recordingLook));
    await sessionPopup.screenshot({ path: path.join(screenshotDir, 'popup-sessao.png'), fullPage: true });

    // Na página: digita a senha, clica no botão (fetch + console.error) e lança um erro não tratado.
    await sessionPage.bringToFront();
    await sessionPage.type('#senha', 'segredo-123');
    await sessionPage.click('#acao');
    await delay(400);
    await sessionPage.click('#quebra');
    await delay(1600);
    await clickSessionToggle();
    await delay(1200);
    const stateAfterStop = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.sessionRecording'))['webhutt.sessionRecording'] ?? null);

    const reader = await browser.newPage();
    await reader.goto(`chrome-extension://${extensionId}/panel.html?view=sessions`);
    const stored = await reader.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-sessions');
      open.onsuccess = () => {
        const tx = open.result.transaction(['sessions', 'chunks']);
        const sessions = tx.objectStore('sessions').getAll();
        const chunks = tx.objectStore('chunks').getAll();
        tx.oncomplete = () => resolve({ sessions: sessions.result, chunks: chunks.result });
      };
    }));
    const meta = stored.sessions.find((s) => s.id === recordingState?.sessionId);
    const domEvents = stored.chunks.flatMap((c) => c.dom);
    const network = stored.chunks.flatMap((c) => c.network);
    const consoleEntries = stored.chunks.flatMap((c) => c.console);
    const sessionFetch = network.find((n) => n.url.includes('/api/data?origem=sessao'));
    check('sessão: parou e gravou metadados (aba, duração, tamanho)', stateAfterStop === null && meta?.tabId === sessionTabId
      && meta.endedAt > meta.startedAt && meta.sizeBytes > 0 && meta.stopReason === 'user',
      JSON.stringify({ stateAfterStop, meta }));
    check('sessão: eventos do DOM (meta + snapshot completo + interação)', domEvents.some((e) => e.type === 4)
      && domEvents.some((e) => e.type === 2) && domEvents.some((e) => e.type === 3), `${domEvents.length} eventos`);
    check('sessão: a requisição do botão, com horário e resposta', sessionFetch?.method === 'GET' && sessionFetch.status === 200
      && sessionFetch.startedAt >= meta?.startedAt && sessionFetch.responseBody?.includes('Ana'), JSON.stringify(sessionFetch));
    check('sessão: console.error e erro não tratado da página', consoleEntries.some((c) => c.level === 'error' && c.text.includes('erro de teste da sessão'))
      && consoleEntries.some((c) => c.source === 'error' && c.text.includes('erro nao tratado de teste')), JSON.stringify(consoleEntries));
    check('sessão: senha digitada não aparece na gravação', !JSON.stringify(domEvents).includes('segredo-123'));
    check('sessão: LGPD ligada mascara o CPF do texto da página', meta?.isMasked === true
      && !JSON.stringify(domEvents).includes('123.456.789-09') && JSON.stringify(domEvents).includes('123.***.***-09'));
    await reader.close();

    // Painel → Sessões: lista, player sem erro de JS, Rede e Console sincronizados.
    const sessionsPanel = await browser.newPage();
    const sessionsPanelErrors = [];
    sessionsPanel.on('pageerror', (e) => sessionsPanelErrors.push(e.message));
    await sessionsPanel.setViewport({ width: 1400, height: 1000 });
    await sessionsPanel.goto(`chrome-extension://${extensionId}/panel.html?view=sessions`);
    await sessionsPanel.waitForSelector('.session-player-host .rr-player', { timeout: 6000 }).catch(() => undefined);
    await delay(600);
    const sessionsUi = await sessionsPanel.evaluate(() => ({
      items: document.querySelectorAll('.session-item').length,
      player: !!document.querySelector('.session-player-host .rr-player iframe'),
      networkRows: [...document.querySelectorAll('[data-session-list="network"] .session-sync-row')].map((row) => row.textContent),
      consoleRows: document.querySelectorAll('[data-session-list="console"] .session-sync-row').length,
      futureRows: document.querySelectorAll('[data-session-list="network"] .session-sync-row.is-future').length,
    }));
    check('painel/Sessões: lista, player do rrweb e as listas de Rede e Console', sessionsUi.items >= 1 && sessionsUi.player
      && sessionsUi.networkRows.some((text) => text.includes('/api/data?origem=sessao')) && sessionsUi.consoleRows >= 2,
      JSON.stringify(sessionsUi));
    // Clicar na requisição pula o vídeo para aquele momento: o que veio antes deixa de ficar "no futuro".
    await sessionsPanel.evaluate(() => [...document.querySelectorAll('[data-session-list="network"] .session-sync-row')]
      .find((row) => row.textContent.includes('/api/data?origem=sessao')).click());
    await delay(500);
    const afterJump = await sessionsPanel.evaluate(() => {
      const row = [...document.querySelectorAll('[data-session-list="network"] .session-sync-row')].find((r) => r.textContent.includes('origem=sessao'));
      return {
        current: row.classList.contains('is-current') && !row.classList.contains('is-future'),
        progress: document.querySelector('.rr-progress__step')?.style.width,
        detail: document.querySelector('.session-entry-detail:not(.hidden) .session-detail-head')?.textContent,
      };
    });
    check('painel/Sessões: clicar na requisição pula o vídeo e mostra o detalhe', afterJump.current && !!afterJump.progress && afterJump.progress !== '0%'
      && afterJump.detail?.includes('/api/data?origem=sessao'), JSON.stringify(afterJump));
    await sessionsPanel.screenshot({ path: path.join(screenshotDir, 'painel-sessoes.png') });

    // Exportar HTML: arquivo autocontido abre fora da extensão com o player e sem erro de JS.
    const downloadDir = await mkdtemp(path.join(tmpdir(), 'webhutt-session-'));
    const downloadSession = await sessionsPanel.createCDPSession();
    await downloadSession.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    await sessionsPanel.click('#session-export-html');
    let exportedHtml;
    for (let i = 0; i < 30 && !exportedHtml; i++) {
      await delay(200);
      exportedHtml = (await readdir(downloadDir)).find((name) => name.endsWith('.html'));
    }
    let exportedState = { file: exportedHtml };
    if (exportedHtml) {
      const html = await readFile(path.join(downloadDir, exportedHtml), 'utf8');
      const exportedPage = await browser.newPage();
      const exportedErrors = [];
      exportedPage.on('pageerror', (e) => exportedErrors.push(e.message));
      const externalRequests = [];
      exportedPage.on('request', (request) => {
        if (!/^(file|data|about|blob):/.test(request.url()) && !request.url().startsWith(origin)) externalRequests.push(request.url());
      });
      await exportedPage.goto(`file://${path.join(downloadDir, exportedHtml)}`);
      await exportedPage.waitForSelector('.rr-player iframe', { timeout: 6000 }).catch(() => undefined);
      exportedState = {
        file: exportedHtml,
        player: await exportedPage.$eval('.rr-player iframe', () => true).catch(() => false),
        networkRows: await exportedPage.$$eval('[data-session-list="network"] .session-sync-row', (rows) => rows.length),
        hasExternalScript: /<script[^>]+src=/.test(html),
        errors: exportedErrors,
        externalRequests,
      };
      await exportedPage.screenshot({ path: path.join(screenshotDir, 'sessao-exportada.png') });
      await exportedPage.close();
    }
    check('sessão/HTML exportado: player abre fora da extensão, sem CDN e sem erro de JS', exportedState.player === true
      && exportedState.networkRows >= 1 && !exportedState.hasExternalScript && exportedState.errors.length === 0
      && exportedState.externalRequests.length === 0, JSON.stringify(exportedState));
    await rm(downloadDir, { recursive: true, force: true });

    check('sessão: sem erros de JavaScript (página, popup e painel)', sessionPageErrors.filter((m) => !m.includes('erro nao tratado de teste')).length === 0
      && sessionPopupErrors.length === 0 && sessionsPanelErrors.length === 0,
      [...sessionPageErrors, ...sessionPopupErrors, ...sessionsPanelErrors].join(' | '));
    await sessionsPanel.close();
    await sessionPopup.close();
    await sessionPage.close();
  }

  // ── Breakpoint (pausar e editar, motor CDP) e limite de banda (os dois motores) ──
  {
    const slowRule = (engine) => makeRule({
      name: `lenta ${engine}`, engine, match: { url: '/api/big', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'none' }, throttleKbps: 50 },
    });
    const measureSlowFetch = (page) => page.evaluate(async () => {
      const startedAt = performance.now();
      const response = await fetch('/api/big');
      const headersMs = performance.now() - startedAt;
      const text = await response.text();
      return { headersMs: Math.round(headersMs), totalMs: Math.round(performance.now() - startedAt), size: text.length };
    });
    await setRules([slowRule('page')]);
    const slowPage = await browser.newPage();
    await slowPage.goto(`${origin}/page?aba=lenta`);
    await delay(300);
    const pageSlow = await measureSlowFetch(slowPage);
    check('limite de banda/página: fetch de ~20 KB a 50 kbps leva ~3 s, headers antes do body',
      pageSlow.size === 20000 && pageSlow.totalMs >= 2800 && pageSlow.totalMs < 5500 && pageSlow.headersMs < 1500, JSON.stringify(pageSlow));
    const xhrSlow = await slowPage.evaluate(() => new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      const startedAt = performance.now();
      const loadedSteps = [];
      xhr.open('GET', '/api/big');
      xhr.onprogress = (e) => loadedSteps.push(e.loaded);
      xhr.onload = () => resolve({ totalMs: Math.round(performance.now() - startedAt), progressCount: loadedSteps.length, firstLoaded: loadedSteps[0], size: xhr.responseText.length });
      xhr.send();
    }));
    check('limite de banda/página: XHR dispara progress aos poucos antes do load',
      xhrSlow.size === 20000 && xhrSlow.totalMs >= 2800 && xhrSlow.progressCount >= 10 && xhrSlow.firstLoaded < 20000, JSON.stringify(xhrSlow));

    await setRules([slowRule('cdp')]);
    await delay(800);
    const cdpSlow = await measureSlowFetch(slowPage);
    check('limite de banda/CDP: resposta segura pelo tempo do limite (~3 s)',
      cdpSlow.size === 20000 && cdpSlow.totalMs >= 2800 && cdpSlow.totalMs < 5500, JSON.stringify(cdpSlow));

    // Breakpoint: na volta (edita status e body), na ida (edita URL e body), abortar e timeout.
    const breakpointRule = (name, url, breakpoint) => makeRule({
      name, engine: 'cdp', match: { url, matchType: 'contains', methods: [] }, breakpoint,
    });
    await setRules([
      breakpointRule('bp volta', '/api/data?bp=resp', { onRequest: false, onResponse: true, timeoutSeconds: 30 }),
      breakpointRule('bp ida', '/api/inspect?bp=req', { onRequest: true, onResponse: false, timeoutSeconds: 30 }),
      breakpointRule('bp abortar', '/api/data?bp=abort', { onRequest: true, onResponse: false, timeoutSeconds: 30 }),
      breakpointRule('bp timeout', '/api/data?bp=timeout', { onRequest: false, onResponse: true, timeoutSeconds: 1 }),
    ]);
    await delay(800);
    const slowTabId = await getTabId('aba=lenta');
    const pausesPanel = await browser.newPage();
    await pausesPanel.setViewport({ width: 1400, height: 1000 });
    const pausesPanelErrors = [];
    pausesPanel.on('pageerror', (e) => pausesPanelErrors.push(e.message));
    await pausesPanel.goto(`chrome-extension://${extensionId}/panel.html?view=pauses`);
    await delay(300);
    const setBreakpointField = (page, field, value) => page.$eval(`.breakpoint-editor [data-breakpoint-field="${field}"]`, (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);

    await slowPage.evaluate(() => {
      window.__bpResponse = fetch('/api/data?bp=resp').then(async (r) => ({ status: r.status, body: await r.text() }));
    });
    await pausesPanel.waitForSelector('.breakpoint-editor [data-breakpoint-field="status"]', { timeout: 5000 }).catch(() => undefined);
    const pauseShown = await pausesPanel.evaluate(() => ({
      items: document.querySelectorAll('.breakpoint-item').length,
      tabCount: document.querySelector('.app-rail .rail-item[data-view="pauses"]')?.dataset.count,
      tabHidden: document.querySelector('.app-rail .rail-item[data-view="pauses"]')?.classList.contains('hidden'),
      body: document.querySelector('.breakpoint-editor [data-breakpoint-field="body"]')?.value,
    }));
    check('breakpoint: pausa na volta aparece no painel com a resposta real', pauseShown.items === 1 && pauseShown.tabCount === '1'
      && !pauseShown.tabHidden && pauseShown.body?.includes('"Ana"'), JSON.stringify(pauseShown));
    await pausesPanel.screenshot({ path: path.join(screenshotDir, 'pausas.png') });
    await setBreakpointField(pausesPanel, 'status', '202');
    await setBreakpointField(pausesPanel, 'body', '{"editado":true}');
    await pausesPanel.click('.breakpoint-editor [data-breakpoint-action="edit"]');
    const editedResponse = await slowPage.evaluate(() => window.__bpResponse);
    check('breakpoint/volta: status e body editados chegam à página', editedResponse.status === 202 && editedResponse.body === '{"editado":true}',
      JSON.stringify(editedResponse));

    await slowPage.evaluate(() => {
      window.__bpRequest = fetch('/api/inspect?bp=req', { method: 'POST', body: 'original' }).then((r) => r.json());
    });
    await pausesPanel.waitForSelector('.breakpoint-editor [data-breakpoint-field="url"]', { timeout: 5000 }).catch(() => undefined);
    await setBreakpointField(pausesPanel, 'url', `${origin}/api/v2/inspect?bp=req`);
    await setBreakpointField(pausesPanel, 'body', 'editado');
    await pausesPanel.click('.breakpoint-editor [data-breakpoint-action="edit"]');
    const editedRequest = await slowPage.evaluate(() => window.__bpRequest);
    check('breakpoint/ida: URL e body editados vão ao servidor', editedRequest.path === '/api/v2/inspect' && editedRequest.body === 'editado',
      JSON.stringify(editedRequest));

    // Abortar com o painel fechado: o ícone mostra ⏸ até alguém decidir.
    await pausesPanel.close();
    await slowPage.evaluate(() => {
      window.__bpAbort = fetch('/api/data?bp=abort').then(() => 'respondeu', (error) => error.name);
    });
    await delay(700);
    const pausedBadge = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), slowTabId);
    const abortPanel = await browser.newPage();
    abortPanel.on('pageerror', (e) => pausesPanelErrors.push(e.message));
    await abortPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await abortPanel.waitForSelector('#breakpoint-banner:not(.hidden)', { timeout: 3000 }).catch(() => undefined);
    const bannerText = await abortPanel.$eval('#breakpoint-banner', (el) => el.textContent);
    await abortPanel.click('#breakpoint-banner .breakpoint-banner-open');
    await abortPanel.waitForSelector('.breakpoint-editor [data-breakpoint-action="abort"]', { timeout: 3000 }).catch(() => undefined);
    await abortPanel.click('.breakpoint-editor [data-breakpoint-action="abort"]');
    const abortResult = await slowPage.evaluate(() => window.__bpAbort);
    await delay(200);
    const badgeAfterAbort = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), slowTabId);
    check('breakpoint: com o painel fechado o ícone mostra ⏸; a faixa abre as pausas',
      pausedBadge === '⏸' && bannerText.includes('1 requisição pausada') && badgeAfterAbort !== '⏸', JSON.stringify({ pausedBadge, bannerText, badgeAfterAbort }));
    check('breakpoint: abortar derruba a requisição na página', abortResult === 'TypeError', abortResult);

    const timeoutResult = await slowPage.evaluate(async () => {
      const startedAt = performance.now();
      const body = await fetch('/api/data?bp=timeout').then((r) => r.json());
      return { ms: Math.round(performance.now() - startedAt), name: body.user?.name };
    });
    await delay(200);
    const pausesAfterTimeout = await abortPanel.$$eval('.breakpoint-item', (items) => items.length);
    check('breakpoint: sem decisão, segue sem mudar quando o tempo acaba', timeoutResult.name === 'Ana' && timeoutResult.ms >= 900
      && pausesAfterTimeout === 0, JSON.stringify({ timeoutResult, pausesAfterTimeout }));
    check('breakpoint: painel sem erros de JavaScript', pausesPanelErrors.length === 0, pausesPanelErrors.join(' | '));
    await abortPanel.close();

    // Editor: card "Pausar para editar" (aviso no motor página) e campo de limite com presets.
    const editorRule = makeRule({ name: 'editor bp', match: { url: '/api/x', matchType: 'contains', methods: [] },
      breakpoint: { onRequest: true, onResponse: false }, response: { headers: [], body: { type: 'none' }, throttleKbps: 50 } });
    await setRules([editorRule]);
    const editorPanel = await browser.newPage();
    await editorPanel.setViewport({ width: 1400, height: 1200 });
    const editorErrors = [];
    editorPanel.on('pageerror', (e) => editorErrors.push(e.message));
    await editorPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${editorRule.id}`);
    await editorPanel.waitForSelector('.breakpoint-rule-card', { timeout: 3000 }).catch(() => undefined);
    const editorState = await editorPanel.evaluate(() => ({
      warning: document.querySelector('.breakpoint-rule-note')?.textContent ?? '',
      onRequest: document.querySelector('[data-breakpoint-option="onRequest"]')?.checked,
      presetActive: document.querySelector('.throttle-select')?.value === '50',
      hazard: document.getElementById('hazard-banner')?.textContent ?? '',
    }));
    await openEditorStep(editorPanel, 'advanced');
    await editorPanel.screenshot({ path: path.join(screenshotDir, 'editor-breakpoint.png') });
    await openEditorStep(editorPanel, 'response');
    await editorPanel.select('.throttle-select', '1500');
    await delay(1600);
    const savedThrottle = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].response.throttleKbps);
    check('editor: breakpoint avisa no motor página; preset de banda marcado e salvo; aviso de conexão lenta',
      editorState.warning.includes('motor CDP') && editorState.onRequest && editorState.presetActive && savedThrottle === 1500
      && editorState.hazard.includes('limite de banda baixo'), JSON.stringify({ editorState, savedThrottle }));
    check('editor/breakpoint: sem erros de JavaScript', editorErrors.length === 0, editorErrors.join(' | '));
    await editorPanel.close();
    await slowPage.close();
    await setRules([]);
  }

  // ── Permissões opcionais nas Configurações: status, revogar e conceder de novo ──
  {
    const settingsPanel = await browser.newPage();
    await settingsPanel.setViewport({ width: 1400, height: 1100 });
    const settingsPanelErrors = [];
    settingsPanel.on('pageerror', (e) => settingsPanelErrors.push(e.message));
    await settingsPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(400);
    await settingsPanel.click('.app-rail .rail-item[data-view="settings"]');
    await delay(400);
    const readPermissionRows = () => settingsPanel.$$eval('#permissions-settings .permission-row', (rows) => rows.map((row) => ({
      permission: row.dataset.permission, status: row.querySelector('.permission-status')?.textContent, button: row.querySelector('.permission-toggle')?.textContent,
    })));
    const grantedRows = await readPermissionRows();
    check('permissões/Configurações: lista offscreen e userScripts como concedidas (cookies ainda não)',
      grantedRows.map((row) => `${row.permission}:${row.status}:${row.button}`).join() === 'offscreen:Concedida:Revogar,userScripts:Concedida:Revogar,cookies:Não concedida:Conceder,webRequestAuthProvider:Não concedida:Conceder,alarms:Não concedida:Conceder,notifications:Não concedida:Conceder',
      JSON.stringify(grantedRows));
    await (await settingsPanel.$('#permissions-settings')).screenshot({ path: path.join(screenshotDir, 'configuracoes-permissoes.png') });
    // Uma injeção JS registrada, para ver o service worker desfazer e refazer o registro com a permissão.
    const permissionInjection = {
      id: 'injecao-permissao', name: 'Permissão', enabled: true, match: { url: '/page?perm=', matchType: 'contains' }, kind: 'js',
      code: 'window.__perm = 1;', runAt: 'document_idle', createdAt: Date.now(), updatedAt: Date.now(),
    };
    await worker.evaluate((i) => chrome.storage.local.set({ 'webhutt.injections': [i] }), permissionInjection);
    await delay(500);
    // Sem a permissão, o getScripts lança na hora ("not available in this context").
    const readUserScriptIds = () => worker.evaluate(async () => {
      try {
        return (await chrome.userScripts.getScripts()).map((script) => script.id);
      } catch {
        return 'sem API';
      }
    });
    const idsBeforeRevoke = await readUserScriptIds();
    await settingsPanel.click('#permissions-settings .permission-row[data-permission="userScripts"] .permission-toggle');
    await delay(600);
    const revokedRow = (await readPermissionRows()).find((row) => row.permission === 'userScripts');
    const idsAfterRevoke = await readUserScriptIds();
    check('permissões/userScripts: revogar desfaz os registros', Array.isArray(idsBeforeRevoke) && idsBeforeRevoke.includes('webhuttbr-injection-injecao-permissao')
      && (idsAfterRevoke === 'sem API' || idsAfterRevoke.length === 0), JSON.stringify({ idsBeforeRevoke, idsAfterRevoke }));
    check('permissões/Configurações: "Revogar" tira a permissão e o status muda',
      !(await hasOptionalPermission('userScripts')) && revokedRow?.status === 'Não concedida' && revokedRow?.button === 'Conceder', JSON.stringify(revokedRow));
    await settingsPanel.click('#permissions-settings .permission-row[data-permission="userScripts"] .permission-toggle');
    await delay(600);
    const regrantedRow = (await readPermissionRows()).find((row) => row.permission === 'userScripts');
    const idsAfterGrant = await readUserScriptIds();
    check('permissões/userScripts: conceder de novo sincroniza os scripts', Array.isArray(idsAfterGrant)
      && idsAfterGrant.includes('webhuttbr-injection-injecao-permissao'), JSON.stringify(idsAfterGrant));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.injections': [] }));
    check('permissões/Configurações: "Conceder" pede de novo no clique', await hasOptionalPermission('userScripts') && regrantedRow?.status === 'Concedida',
      JSON.stringify(regrantedRow));
    check('permissões/Configurações: sem erros de JavaScript', settingsPanelErrors.length === 0, settingsPanelErrors.join(' | '));
    await settingsPanel.close();
  }

  // ── Escuta: asserções (passa e falha, badge, criar da requisição) e gravação de WebSocket/SSE com "Criar mock" ──
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.trafficAssertions': [
      {
        id: 'assert-ok', name: 'contrato ok', enabled: true, match: { url: 'assercao=ok', matchType: 'contains', methods: ['GET'] },
        checks: [{ type: 'status', statuses: '2xx' }, { type: 'jsonField', path: 'user.name', condition: 'equals', value: '"Ana"' },
          { type: 'jsonField', path: 'price', condition: 'type', valueType: 'number' }],
        createdAt: 1, updatedAt: 1,
      },
      {
        id: 'assert-falha', name: 'contrato falha', enabled: true, match: { url: 'assercao=falha', matchType: 'contains', methods: [] },
        checks: [{ type: 'status', statuses: '2xx' }, { type: 'jsonField', path: 'code', condition: 'type', valueType: 'string' },
          { type: 'header', name: 'content-type', value: 'application/json' }],
        createdAt: 1, updatedAt: 1,
      },
    ] }));
    const assertPanel = await browser.newPage();
    await assertPanel.setViewport({ width: 1400, height: 1000 });
    const assertErrors = [];
    assertPanel.on('pageerror', (e) => assertErrors.push(e.message));
    await assertPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    // Começa com a escuta vazia (as seções anteriores gravaram outras requisições).
    await assertPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      // Banco ainda não criado: não cria aqui (sem as stores, a extensão não conseguiria gravar).
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => resolve();
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies'], 'readwrite');
        tx.objectStore('exchanges').clear();
        tx.objectStore('bodies').clear();
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    const assertPage = await browser.newPage();
    const assertPageErrors = [];
    assertPage.on('pageerror', (e) => assertPageErrors.push(e.message));
    await assertPage.goto(`${origin}/page?aba=assercoes`);
    const assertTabId = await getTabId('aba=assercoes');
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), assertTabId);
    await delay(400);
    const recorded = await assertPage.evaluate(async () => {
      await fetch('/api/data?assercao=ok').then((r) => r.text());
      await fetch('/api/status?code=500&assercao=falha').then((r) => r.text());
      const ws = await new Promise((resolve) => {
        const received = [];
        const socket = new WebSocket('/ws-real');
        socket.onmessage = (e) => {
          received.push(e.data);
          if (received.length === 2) {
            socket.send('ola servidor');
            setTimeout(() => socket.close(), 150);
          }
        };
        socket.onclose = () => resolve(received);
        setTimeout(() => resolve([...received, 'timeout']), 3000);
      });
      const sse = await new Promise((resolve) => {
        const received = [];
        const source = new EventSource('/sse-real');
        const collect = (e) => {
          received.push(`${e.type}:${e.data}`);
          if (received.length === 2) { source.close(); resolve(received); }
        };
        source.onmessage = collect;
        source.addEventListener('preco', collect);
        setTimeout(() => resolve([...received, 'timeout']), 3000);
      });
      return { ws, sse };
    });
    check('escuta/stream: a página recebe WebSocket e SSE normalmente com a escuta ligada',
      recorded.ws.join('|') === '{"price":1,"item":"a"}|tick 2' && recorded.sse.join('|') === 'message:tick 1|preco:{"price":1}', JSON.stringify(recorded));
    await delay(900);
    const badgeText = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), assertTabId);
    check('asserções: badge do ícone mostra ✕ na aba com falha', badgeText === '✕1', badgeText);

    const captures = await assertPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies']);
        const all = tx.objectStore('exchanges').getAll();
        const bodies = tx.objectStore('bodies').getAll();
        tx.oncomplete = () => { open.result.close(); resolve({ exchanges: all.result, bodies: bodies.result }); };
      };
    }));
    const wsCapture = captures.exchanges.find((e) => e.resourceType === 'websocket');
    const sseCapture = captures.exchanges.find((e) => e.resourceType === 'eventsource');
    const wsMessages = captures.bodies.find((b) => b.id === wsCapture?.id)?.streamMessages ?? [];
    const sseMessages = captures.bodies.find((b) => b.id === sseCapture?.id)?.streamMessages ?? [];
    check('escuta/WebSocket: conexão gravada com mensagens recebidas e enviadas, fechada',
      wsCapture?.stream?.protocol === 'websocket' && wsCapture.stream.isOpen === false && wsCapture.stream.closeCode === 1005
        && wsMessages.map((m) => `${m.direction}:${m.data}`).join('|') === 'in:{"price":1,"item":"a"}|in:tick 2|out:ola servidor',
      JSON.stringify({ stream: wsCapture?.stream, wsMessages }));
    check('escuta/SSE: conexão gravada com o evento nomeado',
      sseCapture?.stream?.protocol === 'sse' && sseMessages.map((m) => `${m.event ?? 'message'}:${m.data}`).join('|') === 'message:tick 1|preco:{"price":1}',
      JSON.stringify({ stream: sseCapture?.stream, sseMessages }));

    // O painel ficou atrás da página de teste: sem foco, o clique do puppeteer espera um quadro que não vem.
    await assertPanel.bringToFront();
    await assertPanel.reload();
    await delay(800);
    const listState = await assertPanel.evaluate(() => {
      const items = [...document.querySelectorAll('#listen-list .listen-item')];
      const find = (part) => items.find((item) => item.querySelector('.listen-item-url')?.textContent.includes(part));
      return {
        okBadge: find('assercao=ok')?.querySelector('.listen-assertion-badge')?.textContent ?? null,
        failBadge: find('assercao=falha')?.querySelector('.listen-assertion-badge')?.textContent ?? null,
        streamMethods: items.map((item) => item.querySelector('.listen-method')?.textContent).filter((m) => m === 'WS' || m === 'SSE').sort().join(),
        tabFailures: document.querySelector('.app-rail .rail-item[data-view="listen"]')?.dataset.failures,
        chip: [...document.querySelectorAll('#listen-quick-filters .listen-chip')].map((chip) => chip.textContent).find((text) => text.includes('Asserções')),
      };
    });
    check('asserções: selo ✕ na requisição que falha, nada na que passa, e contador na aba Escuta',
      listState.failBadge === '✕ 2' && listState.okBadge === null && listState.tabFailures === '1' && listState.chip === '✕ Asserções (1)',
      JSON.stringify(listState));
    check('escuta/stream: conexões aparecem na lista como WS e SSE', listState.streamMethods === 'SSE,WS', listState.streamMethods);

    const clickListItem = (part) => assertPanel.evaluate((p) => {
      [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.querySelector('.listen-item-url')?.textContent.includes(p))?.click();
    }, part);
    await clickListItem('assercao=falha');
    await delay(400);
    const failCard = await assertPanel.evaluate(() => ({
      fails: [...document.querySelectorAll('.listen-assertions-card .listen-assertion-check-result.is-fail')].map((row) => row.textContent),
      passes: document.querySelectorAll('.listen-assertions-card .listen-assertion-check-result.is-pass').length,
    }));
    check('asserções/inspetor: cartão mostra cada check ✓/✕ com o motivo',
      failCard.fails.length === 2 && failCard.passes === 1 && failCard.fails[0].includes('veio 500') && failCard.fails[1].includes('veio number'),
      JSON.stringify(failCard));
    await assertPanel.screenshot({ path: path.join(screenshotDir, 'escuta-assercoes.png') });

    await clickListItem('assercao=ok');
    await delay(400);
    const okCard = await assertPanel.evaluate(() => ({
      fails: document.querySelectorAll('.listen-assertions-card .listen-assertion-check-result.is-fail').length,
      passes: document.querySelectorAll('.listen-assertions-card .listen-assertion-check-result.is-pass').length,
    }));
    check('asserções/inspetor: asserção que passa mostra só ✓', okCard.fails === 0 && okCard.passes === 3, JSON.stringify(okCard));
    await assertPanel.click('[data-action="create-assertion"]');
    await delay(700);
    const storedAssertions = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.trafficAssertions'))['webhutt.trafficAssertions']);
    const created = storedAssertions?.[2];
    const createdEditor = await assertPanel.evaluate(() => ({
      isOpen: !document.querySelector('#listen-assertions')?.classList.contains('hidden'),
      name: document.querySelector('#listen-assertions .assertion-name')?.value,
      checks: document.querySelectorAll('#listen-assertions .listen-assertion-check').length,
    }));
    check('asserções: "Criar asserção desta requisição" sugere status, tempo < 2× e os campos JSON',
      storedAssertions?.length === 3 && created.match.url === `${origin}/api/data` && created.match.methods.join() === 'GET'
        && created.checks.map((c) => c.type === 'jsonField' ? `json:${c.path}` : c.type).join() === 'status,duration,json:user,json:price'
        && created.checks[0].statuses === '200' && created.checks[1].maxMs >= 1
        && createdEditor.isOpen && createdEditor.name === created.name && createdEditor.checks === 4,
      JSON.stringify({ created, createdEditor }));
    // Editar no painel salva sozinho.
    await assertPanel.click('#listen-assertions .assertion-name', { clickCount: 3 });
    await assertPanel.type('#listen-assertions .assertion-name', 'dados do usuário');
    await delay(900);
    const renamed = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.trafficAssertions'))['webhutt.trafficAssertions'][2].name);
    check('asserções: editor salva sozinho', renamed === 'dados do usuário', renamed);
    await assertPanel.screenshot({ path: path.join(screenshotDir, 'escuta-assercoes-editor.png') });

    // Conexão WebSocket no inspetor e "Criar mock desta conexão".
    await assertPanel.evaluate(() => document.querySelector('#listen-assertions-toggle')?.click());
    await clickListItem('/ws-real');
    await delay(400);
    const wsDetail = await assertPanel.evaluate(() => ({
      messages: [...document.querySelectorAll('.listen-stream-message')].map((row) => `${row.classList.contains('is-in') ? 'in' : 'out'}`).join(),
      hasMockButton: !!document.querySelector('[data-action="create-stream-mock"]:not([disabled])'),
    }));
    check('escuta/WebSocket: inspetor mostra a linha do tempo das mensagens', wsDetail.messages === 'in,in,out' && wsDetail.hasMockButton, JSON.stringify(wsDetail));
    await assertPanel.screenshot({ path: path.join(screenshotDir, 'escuta-websocket.png') });
    const saveRuleFromEditor = async () => {
      const [saveButton] = await assertPanel.$$('xpath/.//div[contains(@class,"editor-actions")]//button[contains(., "Criar regra")]');
      await saveButton.click();
      await delay(500);
    };
    await assertPanel.click('[data-action="create-stream-mock"]');
    await delay(500);
    const wsEditor = await assertPanel.evaluate(() => [...document.querySelectorAll('.stream-message-data')].map((input) => input.value));
    check('escuta/WebSocket: "Criar mock desta conexão" abre o editor com as mensagens recebidas',
      wsEditor.join('|') === '{"price":1,"item":"a"}|tick 2', JSON.stringify(wsEditor));
    await saveRuleFromEditor();
    await assertPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await delay(700);
    await clickListItem('/sse-real');
    await delay(400);
    await assertPanel.click('[data-action="create-stream-mock"]');
    await delay(500);
    await saveRuleFromEditor();
    const streamRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']);
    const wsMockFromCapture = streamRules.find((rule) => rule.stream?.protocol === 'websocket');
    const sseMockFromCapture = streamRules.find((rule) => rule.stream?.protocol === 'sse');
    check('escuta/stream: mocks criados das conexões (mensagens recebidas, evento SSE e fechar no fim)',
      wsMockFromCapture?.mode === 'stream' && wsMockFromCapture.stream.behavior === 'mock' && wsMockFromCapture.stream.closeAfter === true
        && wsMockFromCapture.stream.messages.length === 2 && wsMockFromCapture.stream.messages.every((m) => m.delayMs >= 0 && m.delayMs < 5000)
        && sseMockFromCapture?.stream.messages.map((m) => `${m.event ?? 'message'}:${m.data}`).join('|') === 'message:tick 1|preco:{"price":1}',
      JSON.stringify(streamRules.map((rule) => rule.stream)));
    check('asserções e stream/painel: sem erros de JavaScript', assertErrors.length === 0, assertErrors.join(' | '));

    // O mock repete as mensagens sem conectar ao servidor.
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    const connectionsBefore = { ws: wsRealConnections, sse: sseRealConnections };
    await assertPage.reload();
    await delay(500);
    const replayed = await assertPage.evaluate(async () => {
      const ws = await new Promise((resolve) => {
        const received = [];
        const socket = new WebSocket('/ws-real');
        socket.onmessage = (e) => received.push(e.data);
        socket.onclose = (e) => resolve([...received, `close:${e.code}`]);
        setTimeout(() => resolve([...received, 'timeout']), 3000);
      });
      const sse = await new Promise((resolve) => {
        const received = [];
        const source = new EventSource('/sse-real');
        source.onmessage = (e) => received.push(`message:${e.data}`);
        source.addEventListener('preco', (e) => received.push(`preco:${e.data}`));
        source.onerror = () => resolve(received);
        setTimeout(() => resolve([...received, 'timeout']), 3000);
      });
      return { ws, sse };
    });
    check('escuta/stream: o mock criado reproduz as mensagens sem conectar ao servidor',
      replayed.ws.join('|') === '{"price":1,"item":"a"}|tick 2|close:1000' && replayed.sse.join('|') === 'message:tick 1|preco:{"price":1}'
        && wsRealConnections === connectionsBefore.ws && sseRealConnections === connectionsBefore.sse,
      JSON.stringify({ replayed, connectionsBefore, after: { ws: wsRealConnections, sse: sseRealConnections } }));
    check('asserções e stream/página: sem erros de JavaScript', assertPageErrors.length === 0, assertPageErrors.join(' | '));
    await assertPage.close();
    await assertPanel.close();
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.trafficAssertions'));
    await setRules([]);
  }

  // ── Acessibilidade: teclado na lista (Tab, Enter, setas, Esc no menu), ARIA, Modo/Body e idioma do SW ──
  {
    const a11yGroup = { id: crypto.randomUUID(), name: 'grupo teclado', enabled: true, collapsed: false, createdAt: Date.now() };
    const a11yRules = [
      makeRule({ name: 'teclado 1', groupId: a11yGroup.id, match: { url: '/api/teclado-1', matchType: 'contains', methods: [] } }),
      makeRule({ name: 'teclado 2', groupId: a11yGroup.id, match: { url: '/api/teclado-2', matchType: 'contains', methods: [] } }),
    ];
    await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': g }), [a11yGroup]);
    await setRules(a11yRules);
    const a11yPanel = await browser.newPage();
    await a11yPanel.setViewport({ width: 1400, height: 900 });
    const a11yErrors = [];
    a11yPanel.on('pageerror', (e) => a11yErrors.push(e.message));
    await a11yPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(500);
    const getActive = () => a11yPanel.evaluate(() => {
      const active = document.activeElement;
      return {
        focusKey: active?.dataset?.focusKey ?? '', role: active?.getAttribute('role') ?? '',
        isRuleRow: !!active?.matches('.rule-row'), text: active?.querySelector?.('.rule-title')?.textContent ?? '',
        outline: active ? getComputedStyle(active).outlineStyle : '',
        isMenuItem: active?.getAttribute('role') === 'menuitem', isMenuButton: !!active?.matches('.group-menu-button'),
      };
    });

    // Tab a partir da busca até a primeira regra (passa pelos botões do topo da lista e do grupo).
    await a11yPanel.focus('#rule-search');
    let tabPresses = 0;
    let active = await getActive();
    while (!active.isRuleRow && tabPresses < 25) {
      await a11yPanel.keyboard.press('Tab');
      tabPresses++;
      active = await getActive();
    }
    check('a11y: Tab chega na primeira regra, com papel de botão e anel de foco',
      active.isRuleRow && active.text === 'teclado 1' && active.role === 'button' && active.outline === 'solid', JSON.stringify({ tabPresses, active }));
    await a11yPanel.keyboard.press('Enter');
    await delay(300);
    const afterEnter = await a11yPanel.evaluate(() => ({
      url: location.search, selected: document.querySelector('.rule-row.selected .rule-title')?.textContent,
      current: document.querySelector('.rule-row[aria-current="true"] .rule-title')?.textContent,
      editorName: document.querySelector('.editor-title-input')?.value,
    }));
    const focusAfterEnter = await getActive();
    check('a11y: Enter abre a regra no editor e o foco fica na linha',
      afterEnter.url.includes(a11yRules[0].id) && afterEnter.selected === 'teclado 1' && afterEnter.current === 'teclado 1'
        && afterEnter.editorName === 'teclado 1' && focusAfterEnter.text === 'teclado 1',
      JSON.stringify({ afterEnter, focusAfterEnter }));
    await a11yPanel.keyboard.press('ArrowDown');
    const afterArrow = await getActive();
    await a11yPanel.keyboard.press('ArrowUp');
    const afterArrowUp = await getActive();
    check('a11y: setas ↑/↓ andam pelas regras da lista',
      afterArrow.text === 'teclado 2' && afterArrowUp.text === 'teclado 1', JSON.stringify({ afterArrow, afterArrowUp }));

    // Menu "⋯" do grupo: Enter abre com o foco no 1º item, Esc fecha e devolve o foco ao "⋯".
    await a11yPanel.focus('.group-menu-button');
    await a11yPanel.keyboard.press('Enter');
    await delay(100);
    const menuOpen = await a11yPanel.evaluate(() => !!document.querySelector('.group-menu'));
    const focusInMenu = await getActive();
    await a11yPanel.keyboard.press('ArrowDown');
    const focusSecondItem = await a11yPanel.evaluate(() => document.activeElement?.textContent ?? '');
    await a11yPanel.keyboard.press('Escape');
    await delay(100);
    const menuClosed = await a11yPanel.evaluate(() => !document.querySelector('.group-menu'));
    const focusAfterEsc = await getActive();
    check('a11y: menu "⋯" abre pelo teclado no 1º item, setas andam, Esc fecha e volta ao botão',
      menuOpen && focusInMenu.isMenuItem && focusSecondItem.includes('Descer') && menuClosed && focusAfterEsc.isMenuButton,
      JSON.stringify({ menuOpen, focusInMenu, focusSecondItem, menuClosed, focusAfterEsc }));

    const aria = await a11yPanel.evaluate(() => {
      const railItems = [...document.querySelectorAll('.app-rail .rail-item:not(.hidden)')];
      const iconOnly = [...document.querySelectorAll('button, a[href]')]
        .filter((el) => el.getClientRects().length && !el.textContent.trim() && !el.getAttribute('aria-label'))
        .map((el) => el.className || el.id);
      return {
        railLabel: document.querySelector('.app-rail')?.getAttribute('aria-label'),
        railItems: railItems.length, currentItem: railItems.find((item) => item.getAttribute('aria-current') === 'page')?.dataset.view,
        tabbableRailItems: railItems.filter((item) => item.tabIndex === 0).length,
        stepTabs: document.querySelectorAll('.editor-steps [role="tab"]').length,
        selectedStep: document.querySelector('.editor-steps [role="tab"][aria-selected="true"]')?.dataset.step,
        pressedEngine: document.querySelector('.editor-where-grid .segmented button[aria-pressed="true"]')?.textContent,
        modeGroupRole: document.querySelector('.editor-mode .mode-options')?.getAttribute('role'),
        modeCards: [...document.querySelectorAll('.editor-mode .mode-option')].map((b) => `${b.dataset.mode}:${b.getAttribute('aria-checked')}:${b.tabIndex}`),
        activeMode: document.querySelector('.editor-mode .segmented button.active')?.textContent,
        caretExpanded: document.querySelector('.group-header .caret')?.getAttribute('aria-expanded'),
        filterChips: document.querySelector('#rule-filter-chips')?.getAttribute('role'),
        checkedChip: document.querySelector('#rule-filter-chips [aria-checked="true"]')?.dataset.filter,
        iconOnly,
      };
    });
    check('a11y: barra lateral com aria-current (1 item no Tab), etapas com role=tab, chips de filtro e Modo em radiogroup, segmentados com aria-pressed, botões só com ícone com nome',
      aria.railLabel && aria.railItems >= 7 && aria.currentItem === 'rules' && aria.tabbableRailItems === 1
        && aria.stepTabs === 5 && aria.selectedStep === 'response' && aria.filterChips === 'radiogroup' && aria.checkedChip === 'all'
        && aria.pressedEngine?.startsWith('Página') && aria.caretExpanded === 'true'
        && aria.modeGroupRole === 'radiogroup' && aria.modeCards.join() === 'modify:true:0,mock:false:-1,fail:false:-1,stream:false:-1'
        && aria.activeMode === 'Alterar resposta real'
        && aria.iconOnly.length === 0,
      JSON.stringify(aria));
    // ↑/↓ na barra lateral movem o foco; Enter abre a área (aria-current muda); Tab volta a parar só na aberta.
    await a11yPanel.focus('.app-rail [data-view="rules"]');
    await a11yPanel.keyboard.press('ArrowDown');
    const railAfterArrow = await a11yPanel.evaluate(() => ({
      focused: document.activeElement?.dataset.view, rulesVisible: !document.getElementById('rules-view').classList.contains('hidden'),
    }));
    await a11yPanel.keyboard.press('Enter');
    await delay(200);
    const railAfterEnter = await a11yPanel.evaluate(() => ({
      listenVisible: !document.getElementById('listen-view').classList.contains('hidden'),
      current: document.querySelector('.app-rail [aria-current="page"]')?.dataset.view,
    }));
    await a11yPanel.keyboard.press('End');
    const railAfterEnd = await a11yPanel.evaluate(() => document.activeElement?.dataset.view);
    check('a11y: seta ↓ na barra lateral vai para a Escuta, Enter abre (aria-current) e End vai para a Ajuda',
      railAfterArrow.focused === 'listen' && railAfterArrow.rulesVisible && railAfterEnter.listenVisible && railAfterEnter.current === 'listen'
        && railAfterEnd === 'help', JSON.stringify({ railAfterArrow, railAfterEnter, railAfterEnd }));
    await a11yPanel.click('.app-rail [data-view="rules"]');
    // ←/→ nas etapas do editor trocam a etapa e levam o foco junto.
    await a11yPanel.focus('.editor-steps [data-step="response"]');
    await a11yPanel.keyboard.press('ArrowRight');
    const stepAfterArrow = await a11yPanel.evaluate(() => ({
      focused: document.activeElement?.dataset.step,
      visiblePanel: document.querySelector('.editor-step-panel:not([hidden])')?.dataset.stepPanel,
    }));
    check('a11y: seta → nas etapas do editor abre a Sequência com o foco nela',
      stepAfterArrow.focused === 'sequence' && stepAfterArrow.visiblePanel === 'sequence', JSON.stringify(stepAfterArrow));
    await openEditorStep(a11yPanel, 'response');

    // Modo em uma linha e Body em chips: sem rótulo cortado nem botão em duas linhas, em 1400 e 1100 px.
    const readEditorLayout = () => a11yPanel.evaluate(() => {
      const modeButtons = [...document.querySelectorAll('.editor-mode .mode-option')];
      const rows = new Set(modeButtons.map((b) => Math.round(b.getBoundingClientRect().top)));
      const columns = new Set(modeButtons.map((b) => Math.round(b.getBoundingClientRect().left)));
      const chips = [...document.querySelectorAll('.body-type-chips button')];
      const lineHeight = (el) => parseFloat(getComputedStyle(el).lineHeight) || 16;
      return {
        modeRows: rows.size, modeColumns: columns.size,
        modeClipped: modeButtons.some((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1),
        chips: chips.length,
        chipsSingleLine: chips.every((chip) => chip.getBoundingClientRect().height <= lineHeight(chip) + 12),
        chipsOverflow: chips.some((chip) => chip.scrollWidth > chip.clientWidth + 1),
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    await a11yPanel.$eval('.editor-mode', (el) => el.scrollIntoView({ block: 'start' }));
    const layoutWide = await readEditorLayout();
    await a11yPanel.screenshot({ path: path.join(screenshotDir, 'a11y-editor-1400.png') });
    await a11yPanel.setViewport({ width: 1100, height: 900 });
    await delay(300);
    await a11yPanel.$eval('.editor-mode', (el) => el.scrollIntoView({ block: 'start' }));
    const layoutNarrow = await readEditorLayout();
    await a11yPanel.screenshot({ path: path.join(screenshotDir, 'a11y-editor-1100.png') });
    check('a11y/layout: Modo em uma linha (4 lado a lado, sem texto cortado) e Body em chips de uma linha, em 1400 e 1100 px',
      [layoutWide, layoutNarrow].every((layout) => layout.modeRows === 1 && layout.modeColumns === 4 && !layout.modeClipped && layout.chips >= 5
        && layout.chipsSingleLine && !layout.chipsOverflow && !layout.pageOverflow),
      JSON.stringify({ layoutWide, layoutNarrow }));
    check('a11y: sem erros de JavaScript', a11yErrors.length === 0, a11yErrors.join(' | '));
    await a11yPanel.close();

    // Idioma do service worker: com inglês salvo, o erro do código JS chega ao Log em inglês.
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'en' }));
    await setRules([makeRule({
      name: 'idioma do SW', match: { url: '/api/status?code=200&a11y=idioma', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'script', code: 'return { status: 42 }' } },
    })]);
    await pageB.reload();
    await delay(300);
    const languageResponse = await pageB.evaluate(() => fetch('/api/status?code=200&a11y=idioma').then((r) => r.status));
    await delay(300);
    const languageError = await worker.evaluate(async () => ((await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? [])
      .filter((hit) => hit.ruleName === 'idioma do SW').at(-1)?.change?.scriptError ?? '');
    check('a11y/idioma: erro gerado no service worker sai no idioma escolhido (inglês)',
      languageResponse === 200 && languageError.includes('status returned by the code is invalid'), JSON.stringify({ languageResponse, languageError }));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.groups': [] }));
    await setRules([]);
  }

  // ── Mock GraphQL a partir do schema: duas queries diferentes no mesmo /graphql, nos dois motores, e o editor ──
  {
    const gqlSdl = [
      'type Query { user(id: ID!): User  products(first: Int): [Product!]! }',
      'type User { id: ID! name: String! email: String! createdAt: String }',
      'type Product { id: ID! title: String! price: Float! }',
    ].join('\n');
    await worker.evaluate((schema) => chrome.storage.local.set({ 'webhutt.graphqlSchemas': [schema] }), { id: 'gql-e2e', name: 'Loja e2e', sdl: gqlSdl });
    const makeGqlRule = (engine) => makeRule({
      name: `gql schema ${engine}`, engine, mode: 'mock', match: { url: '/graphql-schema', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'graphqlSchema', schemaId: 'gql-e2e', overrides: [{ path: 'Query.user.name', value: '"Ana"' }] } },
    });
    const runGqlCases = (page) => page.evaluate(async () => {
      const post = (body) => fetch('/graphql-schema', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), body: await r.json() }));
      const user = await post({ operationName: 'GetUser', query: 'query GetUser($id: ID!) { user(id: $id) { id nome: name email } }', variables: { id: '42' } });
      const products = await post({ query: '{ products(first: 2) { id title price } }' });
      const again = await post({ query: '{ products(first: 2) { id title price } }' });
      const unknown = await post({ query: '{ orders { id } }' });
      const viaGet = await fetch(`/graphql-schema?query=${encodeURIComponent('{ user(id: "7") { id } }')}`).then((r) => r.json());
      const xhr = await new Promise((resolve) => {
        const request = new XMLHttpRequest();
        request.open('POST', '/graphql-schema');
        request.onload = () => resolve(JSON.parse(request.responseText));
        request.send(JSON.stringify({ query: '{ user(id: "9") { email } }' }));
      });
      return { user, products, again, unknown, viaGet, xhr };
    });
    const checkGqlCases = (engine, cases) => {
      const user = cases.user.body.data?.user;
      check(`${engine}: mock GraphQL responde a query do usuário só com os campos pedidos (alias, variável, valor fixo)`,
        cases.user.status === 200 && cases.user.type?.includes('application/json')
          && JSON.stringify(Object.keys(user ?? {})) === '["id","nome","email"]' && user.id === '42' && user.nome === 'Ana' && /@exemplo\.com$/.test(user.email),
        JSON.stringify(cases.user));
      const products = cases.products.body.data?.products ?? [];
      check(`${engine}: outra query no mesmo /graphql recebe produtos coerentes (2–3 itens, tipos certos) e é estável`,
        products.length >= 2 && products.length <= 3
          && products.every((p) => JSON.stringify(Object.keys(p)) === '["id","title","price"]' && typeof p.price === 'number' && typeof p.title === 'string')
          && JSON.stringify(cases.again.body) === JSON.stringify(cases.products.body),
        JSON.stringify(cases.products.body));
      check(`${engine}: campo que o schema não tem vira { errors }, GET ?query= e XHR também respondem`,
        cases.unknown.body.errors?.[0]?.message === 'Cannot query field "orders" on type "Query".' && !cases.unknown.body.data
          && cases.viaGet.data?.user?.id === '7' && /@exemplo\.com$/.test(cases.xhr.data?.user?.email ?? ''),
        JSON.stringify({ unknown: cases.unknown.body, viaGet: cases.viaGet, xhr: cases.xhr }));
    };

    await setRules([makeGqlRule('page')]);
    await pageB.reload();
    await delay(300);
    checkGqlCases('page', await runGqlCases(pageB));
    await setRules([makeGqlRule('cdp')]);
    await delay(800);
    checkGqlCases('cdp', await runGqlCases(pageB));

    // Editor: cria o schema pela UI (erro legível antes), escolhe, testa a query e salva a regra.
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.graphqlSchemas': [] }));
    const gqlRule = makeRule({
      name: 'mock GraphQL no editor', mode: 'mock', match: { url: '/graphql-schema', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'graphqlSchema', schemaId: '' } },
    });
    await setRules([gqlRule]);
    const gqlPanel = await browser.newPage();
    await gqlPanel.setViewport({ width: 1400, height: 1100 });
    const gqlPanelErrors = [];
    gqlPanel.on('pageerror', (e) => gqlPanelErrors.push(e.message));
    await gqlPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${gqlRule.id}`);
    await delay(500);
    const gqlOption = await gqlPanel.evaluate(() => [...document.querySelectorAll('.segmented button.active')].some((b) => b.textContent === 'Mock GraphQL'));
    const fillSchemaForm = (name, text) => gqlPanel.evaluate((n, value) => {
      const nameInput = document.querySelector('.graphql-schema-name');
      nameInput.value = n;
      nameInput.dispatchEvent(new Event('input'));
      const textarea = document.querySelector('.graphql-schema-text');
      textarea.value = value;
      textarea.dispatchEvent(new Event('input'));
    }, name, text);
    await gqlPanel.click('.graphql-schema-new');
    await delay(200);
    await fillSchemaForm('Loja', 'type Query { user: Usuario }');
    await gqlPanel.click('.graphql-schema-save');
    await delay(300);
    const schemaError = await gqlPanel.$eval('.graphql-schema-error', (el) => el.textContent).catch(() => '');
    await fillSchemaForm('Loja', gqlSdl);
    await gqlPanel.click('.graphql-schema-save');
    await delay(600);
    const savedSchemas = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.graphqlSchemas'))['webhutt.graphqlSchemas'] ?? []);
    const selectedSchemaId = await gqlPanel.$eval('.graphql-schema-select', (el) => el.value);
    await gqlPanel.evaluate(() => {
      const textarea = document.querySelector('.graphql-test-query');
      textarea.value = 'query { user(id: "5") { id name } products { title } }';
      textarea.dispatchEvent(new Event('input'));
    });
    await gqlPanel.$eval('.graphql-test-run', (el) => el.scrollIntoView({ block: 'center' }));
    await gqlPanel.click('.graphql-test-run');
    await delay(300);
    const gqlTest = await gqlPanel.evaluate(() => ({
      status: document.querySelector('.graphql-test-status')?.textContent ?? '',
      output: document.querySelector('.graphql-test-output')?.textContent ?? '',
    }));
    await delay(1600); // salvamento automático
    const savedGqlRule = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0]);
    check('UI/mock GraphQL: schema inválido mostra o erro; válido é salvo, escolhido e a regra guarda o schemaId',
      gqlOption && schemaError.includes('Usuario') && savedSchemas.length === 1 && savedSchemas[0].name === 'Loja'
        && selectedSchemaId === savedSchemas[0].id && savedGqlRule.response.body.schemaId === savedSchemas[0].id && !savedGqlRule.graphqlSchemas,
      JSON.stringify({ gqlOption, schemaError, savedSchemas: savedSchemas.map((s) => s.name), selectedSchemaId, body: savedGqlRule.response.body }));
    let gqlTestOutput;
    try {
      gqlTestOutput = JSON.parse(gqlTest.output);
    } catch {
      gqlTestOutput = undefined;
    }
    check('UI/mock GraphQL: "Gerar resposta" mostra o data só com os campos pedidos',
      gqlTestOutput?.data?.user?.id === '5' && typeof gqlTestOutput.data.user.name === 'string' && gqlTestOutput.data.products.length >= 2,
      JSON.stringify(gqlTest));
    await gqlPanel.click('.graphql-override-add');
    await delay(200);
    await gqlPanel.evaluate(() => {
      const [path] = document.querySelectorAll('.graphql-override-path');
      path.value = 'User.name';
      path.dispatchEvent(new Event('input'));
      const [value] = document.querySelectorAll('.graphql-override-value');
      value.value = '"Ana"';
      value.dispatchEvent(new Event('input'));
    });
    const gqlEditorSection = await gqlPanel.evaluateHandle(() => document.querySelector('.graphql-schema-editor').closest('.editor-subsection'));
    await gqlEditorSection.screenshot({ path: path.join(screenshotDir, 'editor-mock-graphql.png') });
    check('UI/mock GraphQL: sem erros de JavaScript', gqlPanelErrors.length === 0, gqlPanelErrors.join(' | '));
    await gqlPanel.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.graphqlSchemas'));
  }

  // Contrato OpenAPI (YAML) → escolher 2 operações na janela → mocks num grupo novo desligado.
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));
    const openApiPath = path.join(userDataDir, 'petstore.yaml');
    await writeFile(openApiPath, [
      'openapi: 3.0.3',
      'info:',
      '  title: Petstore E2E',
      '  version: 1.2.0',
      'servers:',
      '  - url: https://api.example.com',
      'paths:',
      '  /pets:',
      '    get:',
      '      operationId: listPets',
      '      tags: [pets]',
      '      responses:',
      "        '200':",
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: array',
      "                items: { $ref: '#/components/schemas/Pet' }",
      '    post:',
      '      operationId: createPet',
      '      tags: [pets]',
      '      responses:',
      "        '201': { description: criado }",
      '  /pets/{petId}:',
      '    get:',
      '      operationId: showPetById',
      '      tags: [pets]',
      '      responses:',
      "        '200':",
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema:',
      "                $ref: '#/components/schemas/Pet'",
      '  /store/inventory:',
      '    get:',
      '      tags: [store]',
      '      responses:',
      '        default: { description: ok }',
      'components:',
      '  schemas:',
      '    Pet:',
      '      type: object',
      '      required: [id, name]',
      '      properties:',
      '        id: { type: integer, example: 1 }',
      '        name: { type: string, example: Rex }',
      '        uid: { type: string, format: uuid }',
      '',
    ].join('\n'));
    const openApiPanel = await browser.newPage();
    await openApiPanel.setViewport({ width: 1400, height: 900 });
    const openApiErrors = [];
    openApiPanel.on('pageerror', (e) => openApiErrors.push(e.message));
    const openApiNativeDialogs = [];
    openApiPanel.on('dialog', (dialog) => { openApiNativeDialogs.push(dialog.type()); void dialog.dismiss(); });
    await openApiPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(300);
    await (await openApiPanel.$('#import-file')).uploadFile(openApiPath);
    await openApiPanel.waitForSelector('dialog.openapi-import-dialog', { timeout: 3000 }).catch(() => null);
    const dialogState = await openApiPanel.evaluate(() => ({
      rows: document.querySelectorAll('dialog.openapi-import-dialog [data-operation-row]').length,
      checked: document.querySelectorAll('dialog.openapi-import-dialog [data-operation-key]:checked').length,
      title: document.querySelector('.openapi-import-api')?.textContent ?? '',
      server: document.querySelector('.openapi-import-server')?.textContent ?? '',
    }));
    // Desmarca todas, marca 2 e escolhe "qualquer host" (o teste roda em 127.0.0.1, não no host do contrato).
    await openApiPanel.click('[data-action="select-all-operations"]');
    await openApiPanel.click('[data-operation-key="GET /pets/{petId}"]');
    await openApiPanel.click('[data-operation-key="GET /pets"]');
    await openApiPanel.click('[data-host-mode="any"]');
    const confirmText = await openApiPanel.$eval('[data-action="confirm-openapi-import"]', (b) => b.textContent);
    const activeHost = await openApiPanel.$$eval('[data-host-mode].active', (buttons) => buttons.map((b) => b.dataset.hostMode).join());
    await delay(250); // transição do segmentado
    await openApiPanel.screenshot({ path: path.join(screenshotDir, 'importar-openapi.png') });
    await openApiPanel.click('[data-action="confirm-openapi-import"]');
    await delay(600);
    const afterOpenApi = await worker.evaluate(async () => chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']));
    const openApiGroup = (afterOpenApi['webhutt.groups'] ?? []).find((g) => g.name === 'Petstore E2E v1.2.0');
    const openApiRules = (afterOpenApi['webhutt.rules'] ?? []).filter((r) => r.groupId === openApiGroup?.id);
    check('OpenAPI: janela lista as 4 operações já marcadas, com título, versão e servidor',
      dialogState.rows === 4 && dialogState.checked === 4 && dialogState.title.includes('Petstore E2E') && dialogState.title.includes('1.2.0')
        && dialogState.server.includes('https://api.example.com'), JSON.stringify(dialogState));
    check('OpenAPI: só as 2 operações escolhidas viram mock, num grupo novo desligado',
      openApiGroup?.enabled === false && openApiRules.length === 2 && confirmText.includes('2') && activeHost === 'any'
        && openApiRules.every((r) => r.mode === 'mock' && r.match.matchType === 'regex')
        && openApiRules.map((r) => r.name).sort().join() === 'listPets,showPetById',
      JSON.stringify({ group: openApiGroup, rules: openApiRules.map((r) => [r.name, r.match.url]), confirmText, activeHost }));

    // Liga o grupo e confere no motor página: /pets/1 recebe o mock gerado; /pets/1/fotos não casa.
    await worker.evaluate((id) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((g) => (g.id === id ? { ...g, enabled: true } : g)),
    })), openApiGroup?.id);
    await delay(400);
    const petResponse = await pageB.evaluate(async () => {
      const response = await fetch('/pets/1?full=1');
      return { status: response.status, type: response.headers.get('content-type'), body: await response.json() };
    });
    const nestedStatus = await pageB.evaluate(async () => (await fetch('/pets/1/fotos')).status);
    const listResponse = await fetchJson(pageB, '/pets');
    check('OpenAPI importado: fetch de /pets/1 recebe o mock gerado do schema (uuid trocado a cada chamada)',
      petResponse.status === 200 && petResponse.type === 'application/json' && petResponse.body.id === 1 && petResponse.body.name === 'Rex'
        && /^[0-9a-f-]{36}$/.test(petResponse.body.uid ?? ''),
      JSON.stringify(petResponse));
    check('OpenAPI importado: /pets/1/fotos não casa (um segmento por parâmetro) e GET /pets devolve lista com 2 itens',
      nestedStatus === 404 && Array.isArray(listResponse) && listResponse.length === 2, JSON.stringify({ nestedStatus, listResponse }));
    check('OpenAPI: painel sem erros de JavaScript e sem janela nativa', openApiErrors.length === 0 && openApiNativeDialogs.length === 0,
      JSON.stringify({ openApiErrors, openApiNativeDialogs }));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));
    await openApiPanel.close();
  }

  // ── Boas-vindas e cenários prontos: boas-vindas → galeria → cenário 500 criado ligado e agindo na página ──
  {
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.welcomeDismissed', 'webhutt.groups']));
    await setRules([]);
    const welcomePanel = await browser.newPage();
    await welcomePanel.setViewport({ width: 1280, height: 900 });
    const welcomeErrors = [];
    welcomePanel.on('pageerror', (e) => welcomeErrors.push(e.message));
    const welcomeNativeDialogs = [];
    welcomePanel.on('dialog', (dialog) => {
      welcomeNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await welcomePanel.goto(`chrome-extension://${extensionId}/panel.html?welcome=1`);
    await welcomePanel.waitForSelector('dialog.welcome-dialog[open]', { timeout: 3000 }).catch(() => undefined);
    const welcomeText = await welcomePanel.$eval('dialog.welcome-dialog', (d) => d.textContent).catch(() => '');
    check('boas-vindas: o que faz, os dois motores, cenário, gravar e Ajuda',
      ['Comece por um cenário pronto', 'Gravar o tráfego de uma aba', 'Motor página', 'Motor CDP', 'Ajuda'].every((text) => welcomeText.includes(text)),
      welcomeText.slice(0, 200));
    await welcomePanel.screenshot({ path: path.join(screenshotDir, 'boas-vindas.png') });

    await welcomePanel.click('#welcome-scenarios');
    await welcomePanel.waitForSelector('dialog.scenario-gallery-dialog[open]', { timeout: 3000 }).catch(() => undefined);
    await delay(200);
    const gallery = await welcomePanel.evaluate(() => ({
      welcomeOpen: !!document.querySelector('dialog.welcome-dialog'),
      openDialogs: document.querySelectorAll('dialog[open]').length,
      cards: document.querySelectorAll('.scenario-card[data-scenario]').length,
      icons: document.querySelectorAll('.scenario-card[data-scenario] svg.icon').length,
    }));
    const welcomeDismissed = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.welcomeDismissed'))['webhutt.welcomeDismissed']);
    check('boas-vindas: "Comece por um cenário pronto" fecha a tela (não volta) e abre a galeria com 10 cenários',
      !gallery.welcomeOpen && gallery.openDialogs === 1 && gallery.cards === 10 && gallery.icons === 10 && welcomeDismissed === true, JSON.stringify({ gallery, welcomeDismissed }));

    await welcomePanel.click('.scenario-card[data-scenario="server-error-500"]');
    await welcomePanel.waitForSelector('#scenario-url', { timeout: 2000 });
    await welcomePanel.$eval('#scenario-url', (input) => { input.value = ''; });
    await welcomePanel.type('#scenario-url', `${origin}/api/data`);
    const preview = await welcomePanel.$eval('.scenario-preview', (el) => el.textContent);
    check('galeria: pré-visualização mostra o grupo, a regra e a URL', preview.includes('Servidor com erro 500') && preview.includes('status 500')
      && preview.includes(`${origin}/api/data`), preview);
    await welcomePanel.screenshot({ path: path.join(screenshotDir, 'cenarios.png') });
    await welcomePanel.click('#scenario-create');
    await delay(700);
    const created = await worker.evaluate(async () => chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']));
    const scenarioGroup = (created['webhutt.groups'] ?? [])[0];
    const scenarioRule = (created['webhutt.rules'] ?? [])[0];
    const editorName = await welcomePanel.$eval('.editor input', (el) => el.value).catch(() => undefined);
    check('galeria: cria o grupo ligado com a regra e abre a regra no editor',
      scenarioGroup?.enabled === true && scenarioGroup.name.startsWith('Servidor com erro 500') && scenarioRule?.groupId === scenarioGroup.id
      && scenarioRule.mode === 'mock' && scenarioRule.response.status === 500 && scenarioRule.match.matchType === 'startsWith'
      && editorName === scenarioRule.name && welcomePanel.url().includes(`rule=${scenarioRule.id}`),
      JSON.stringify({ scenarioGroup, rule: scenarioRule?.match, editorName, url: welcomePanel.url() }));

    const scenarioPage = await browser.newPage();
    await scenarioPage.goto(`${origin}/page?aba=cenario`);
    const scenarioResult = await scenarioPage.evaluate(async () => {
      const r = await fetch('/api/data');
      return { status: r.status, body: await r.json() };
    });
    check('cenário "Servidor com erro 500" age na página', scenarioResult.status === 500 && scenarioResult.body.error === 'Internal Server Error',
      JSON.stringify(scenarioResult));
    await scenarioPage.close();

    // Fechada uma vez, não volta (nem com ?welcome=1); o botão "Cenários" da lista abre a galeria.
    await welcomePanel.goto(`chrome-extension://${extensionId}/panel.html?welcome=1`);
    await delay(500);
    const welcomeAgain = await welcomePanel.$('dialog.welcome-dialog');
    await welcomePanel.click('#open-scenarios');
    const galleryFromList = await welcomePanel.waitForSelector('dialog.scenario-gallery-dialog[open]', { timeout: 2000 }).then(() => true).catch(() => false);
    await welcomePanel.keyboard.press('Escape');
    await delay(200);
    check('boas-vindas não volta; botão "Cenários" da lista abre a galeria; Esc fecha',
      !welcomeAgain && galleryFromList && !(await welcomePanel.$('dialog.scenario-gallery-dialog')), JSON.stringify({ welcomeAgain: !!welcomeAgain, galleryFromList }));

    // Atualização: faixa discreta "Novidades da vX" com link para o changelog; o X fecha de vez.
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.releaseNotesVersion': '9.9.9' }));
    await delay(300);
    const releaseBanner = await welcomePanel.$eval('#release-notes-banner', (el) => ({
      hidden: el.classList.contains('hidden'), text: el.textContent, href: el.querySelector('a')?.getAttribute('href'),
    }));
    await welcomePanel.click('.release-notes-dismiss');
    await delay(300);
    const releaseAfter = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.releaseNotesVersion'))['webhutt.releaseNotesVersion']);
    const releaseHidden = await welcomePanel.$eval('#release-notes-banner', (el) => el.classList.contains('hidden'));
    check('atualização: faixa "Novidades da v9.9.9" leva ao CHANGELOG e fecha de vez',
      !releaseBanner.hidden && releaseBanner.text.includes('Novidades da v9.9.9') && releaseBanner.href?.endsWith('/CHANGELOG.md')
      && releaseAfter === undefined && releaseHidden, JSON.stringify({ releaseBanner, releaseAfter, releaseHidden }));
    check('boas-vindas/cenários: nenhuma janela nativa e sem erros de JavaScript', welcomeNativeDialogs.length === 0 && welcomeErrors.length === 0,
      JSON.stringify({ welcomeNativeDialogs, welcomeErrors }));
    await welcomePanel.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));
  }

  // Atalhos globais (handler chamado direto: no headless não dá para apertar a tecla), histórico e
  // lixeira das regras e contador de uso por regra.
  {
    const runCommand = (command) => worker.evaluate((c) => globalThis.webhuttbrRunExtensionCommand(c), command);
    const readLocal = (key) => worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
    const manifestCommands = await worker.evaluate(() => chrome.runtime.getManifest().commands);
    check('atalhos: manifest com ligar/desligar (Alt+Shift+W), painel (Alt+Shift+P) e último grupo sem tecla padrão',
      manifestCommands?.['toggle-extension']?.suggested_key?.default === 'Alt+Shift+W'
      && manifestCommands?.['open-panel']?.suggested_key?.default === 'Alt+Shift+P'
      && manifestCommands?.['toggle-last-group'] && !manifestCommands['toggle-last-group'].suggested_key, JSON.stringify(manifestCommands));

    await runCommand('toggle-extension');
    await delay(300);
    const afterOff = { enabled: (await readLocal('webhutt.settings'))?.enabled, badge: await worker.evaluate(() => chrome.action.getBadgeText({})) };
    await runCommand('toggle-extension');
    await delay(300);
    const afterOn = { enabled: (await readLocal('webhutt.settings'))?.enabled, badge: await worker.evaluate(() => chrome.action.getBadgeText({})) };
    check('atalho ligar/desligar: desliga (badge OFF) e liga de novo', afterOff.enabled === false && afterOff.badge === 'OFF'
      && afterOn.enabled === true && afterOn.badge === '', JSON.stringify({ afterOff, afterOn }));

    const groupA = { id: 'grupo-atalho-a', name: 'A', enabled: true, collapsed: false, createdAt: 1 };
    const groupB = { id: 'grupo-atalho-b', name: 'B', enabled: true, collapsed: false, createdAt: 2 };
    await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': g, 'webhutt.lastUsedGroupId': 'grupo-atalho-b' }), [groupA, groupB]);
    await runCommand('toggle-last-group');
    const groupsOff = await readLocal('webhutt.groups');
    await runCommand('toggle-last-group');
    const groupsOn = await readLocal('webhutt.groups');
    check('atalho último grupo: desliga e liga só o último grupo usado',
      groupsOff.find((g) => g.id === 'grupo-atalho-b').enabled === false && groupsOff.find((g) => g.id === 'grupo-atalho-a').enabled === true
      && groupsOn.every((g) => g.enabled), JSON.stringify({ groupsOff, groupsOn }));
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.lastUsedGroupId']));

    const countPanelTabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).filter((t) => t.url?.startsWith(chrome.runtime.getURL('panel.html'))).length);
    const panelsBefore = await countPanelTabs();
    await runCommand('open-panel');
    await delay(500);
    const panelsAfter = await countPanelTabs();
    check('atalho abrir painel: abre um painel (ou foca o que já está aberto)', panelsAfter === Math.max(1, panelsBefore), `${panelsBefore} → ${panelsAfter}`);
    if (panelsBefore === 0) {
      await worker.evaluate(async () => {
        const tabs = (await chrome.tabs.query({})).filter((t) => t.url?.startsWith(chrome.runtime.getURL('panel.html')));
        await chrome.tabs.remove(tabs.map((t) => t.id));
      });
    }

    // Histórico: salvar, mudar, comparar e restaurar.
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.ruleHistory', 'webhutt.ruleTrash', 'webhutt.ruleUsage']));
    const historyRule = makeRule({ name: 'historico original', mode: 'mock', match: { url: '/api/uso-e2e', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"uso":true}' } } });
    const neverRule = makeRule({ name: 'nunca usada', match: { url: '/api/nunca-e2e', matchType: 'contains', methods: [] } });
    await setRules([historyRule, neverRule]);
    const historyPanel = await browser.newPage();
    await historyPanel.setViewport({ width: 1400, height: 900 });
    const historyErrors = [];
    historyPanel.on('pageerror', (e) => historyErrors.push(e.message));
    const historyNativeDialogs = [];
    historyPanel.on('dialog', (dialog) => {
      historyNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await historyPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${historyRule.id}`);
    await delay(500);
    await historyPanel.click('.editor input', { clickCount: 3 });
    await historyPanel.keyboard.type('historico alterado');
    await delay(1600);
    const historyAfterEdit = (await readLocal('webhutt.ruleHistory'))?.[historyRule.id] ?? [];
    const savedName = (await readLocal('webhutt.rules'))?.[0]?.name;
    check('histórico: salvar uma alteração guarda a versão anterior', savedName === 'historico alterado'
      && historyAfterEdit.length === 1 && historyAfterEdit[0].rule.name === 'historico original', JSON.stringify({ savedName, versions: historyAfterEdit.map((v) => v.rule.name) }));
    await historyPanel.click('[data-action="rule-history"]');
    await historyPanel.waitForSelector('dialog.rule-history[open]', { timeout: 3000 }).catch(() => undefined);
    const historyDialog = await historyPanel.evaluate(() => ({
      items: document.querySelectorAll('dialog.rule-history .rule-history-item').length,
      summary: document.querySelector('dialog.rule-history .rule-history-summary')?.textContent ?? '',
      removed: [...document.querySelectorAll('dialog.rule-history .diff-removed')].map((line) => line.textContent).join('\n'),
      added: [...document.querySelectorAll('dialog.rule-history .diff-added')].map((line) => line.textContent).join('\n'),
    }));
    await historyPanel.screenshot({ path: path.join(screenshotDir, 'regra-historico.png') });
    check('histórico: lista a versão com o resumo e compara com a atual', historyDialog.items === 1 && historyDialog.summary.includes('nome')
      && historyDialog.removed.includes('historico original') && historyDialog.added.includes('historico alterado'), JSON.stringify(historyDialog));
    await historyPanel.click('[data-action="restore-version"]');
    await delay(500);
    const afterRestore = {
      stored: (await readLocal('webhutt.rules'))?.[0]?.name,
      editor: await historyPanel.$eval('.editor input', (el) => el.value),
      versions: ((await readLocal('webhutt.ruleHistory'))?.[historyRule.id] ?? []).map((v) => v.rule.name),
    };
    check('histórico: "Restaurar esta versão" volta a regra e guarda a que estava', afterRestore.stored === 'historico original'
      && afterRestore.editor === 'historico original' && afterRestore.versions.join() === 'historico original,historico alterado', JSON.stringify(afterRestore));

    // Lixeira: excluir e desfazer pelo toast; excluir e restaurar pela lista "Lixeira".
    await historyPanel.click('.editor-actions .btn-danger');
    await delay(400);
    const afterDelete = {
      rules: ((await readLocal('webhutt.rules')) ?? []).map((r) => r.name),
      trash: ((await readLocal('webhutt.ruleTrash')) ?? []).map((t) => t.rule.name),
      undo: await historyPanel.$eval('.toast-action', (el) => el.textContent).catch(() => null),
    };
    await historyPanel.click('.toast-action');
    await delay(500);
    const afterUndo = {
      rules: ((await readLocal('webhutt.rules')) ?? []).map((r) => r.name),
      trash: ((await readLocal('webhutt.ruleTrash')) ?? []).length,
      editor: await historyPanel.$eval('.editor input', (el) => el.value).catch(() => null),
    };
    check('lixeira: excluir manda para a lixeira e "Desfazer" devolve na mesma posição', afterDelete.rules.join() === 'nunca usada'
      && afterDelete.trash.join() === 'historico original' && afterDelete.undo === 'Desfazer'
      && afterUndo.rules.join() === 'historico original,nunca usada' && afterUndo.trash === 0 && afterUndo.editor === 'historico original',
      JSON.stringify({ afterDelete, afterUndo }));
    await historyPanel.click('.editor-actions .btn-danger');
    await delay(400);
    await historyPanel.evaluate(() => document.querySelectorAll('.toast').forEach((toast) => toast.remove()));
    const trashLink = await historyPanel.$eval('#open-rule-trash', (el) => el.textContent).catch(() => null);
    await historyPanel.click('#open-rule-trash');
    await historyPanel.waitForSelector('dialog.rule-trash[open] [data-action="restore-trashed-rule"]', { timeout: 3000 }).catch(() => undefined);
    await historyPanel.screenshot({ path: path.join(screenshotDir, 'regra-lixeira.png') });
    await historyPanel.click('[data-action="restore-trashed-rule"]');
    await delay(500);
    const afterTrashRestore = {
      rules: ((await readLocal('webhutt.rules')) ?? []).map((r) => r.name),
      trash: ((await readLocal('webhutt.ruleTrash')) ?? []).length,
      link: await historyPanel.$('#open-rule-trash').then((el) => !!el),
    };
    await historyPanel.keyboard.press('Escape');
    check('lixeira: lista "Lixeira" na lista de regras restaura a regra', trashLink === 'Lixeira (1)'
      && afterTrashRestore.rules.join() === 'historico original,nunca usada' && afterTrashRestore.trash === 0 && !afterTrashRestore.link,
      JSON.stringify({ trashLink, afterTrashRestore }));

    // Contador de uso: requisições na página de teste incrementam (gravação em lote).
    const usagePage = await browser.newPage();
    await usagePage.goto(`${origin}/page?aba=uso`);
    await delay(300);
    const usageResponses = await usagePage.evaluate(async () => Promise.all([1, 2, 3].map(() => fetch('/api/uso-e2e').then((r) => r.json()))));
    const usageBeforeFlush = (await readLocal('webhutt.ruleUsage'))?.[historyRule.id]?.total ?? 0;
    await delay(2600);
    const usage = (await readLocal('webhutt.ruleUsage'))?.[historyRule.id];
    check('uso: 3 requisições contam 3 (hoje e total), gravadas em lote', usageResponses.every((r) => r.uso === true)
      && usageBeforeFlush === 0 && usage?.total === 3 && usage?.today === 3 && Date.now() - usage.lastAt < 10_000, JSON.stringify({ usageBeforeFlush, usage }));
    await usagePage.close();
    await delay(300);
    const usageBadge = await historyPanel.evaluate(() => {
      const rows = [...document.querySelectorAll('#rule-list .rule-row')];
      const row = rows.find((r) => r.querySelector('.rule-title')?.textContent === 'historico original');
      const never = rows.find((r) => r.querySelector('.rule-title')?.textContent === 'nunca usada');
      const badge = row?.querySelector('.rule-usage');
      return { text: badge?.textContent, title: badge?.getAttribute('title'), neverBadge: !!never?.querySelector('.rule-usage') };
    });
    await historyPanel.screenshot({ path: path.join(screenshotDir, 'regra-uso.png') });
    check('uso: número discreto no item ("3×") com hoje, total e última vez no título', usageBadge.text === '3×'
      && usageBadge.title?.startsWith('3 hoje · 3 no total · última') && !usageBadge.neverBadge, JSON.stringify(usageBadge));
    await selectRuleListFilter(historyPanel, 'neverHit');
    await delay(200);
    const neverHitTitles = await historyPanel.$$eval('#rule-list .rule-title', (titles) => titles.map((title) => title.textContent));
    await selectRuleListFilter(historyPanel, 'all');
    check('uso: filtro "Nunca agiram" mostra só a regra sem acertos', neverHitTitles.join() === 'nunca usada', JSON.stringify(neverHitTitles));

    await historyPanel.click('.app-rail .rail-item[data-view="settings"]');
    await delay(300);
    await historyPanel.click('#clear-rule-usage');
    await historyPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-action="confirm"]', { timeout: 3000 });
    const clearUsageDialog = await historyPanel.$eval('dialog.app-dialog [data-dialog-action="confirm"]', (el) => el.className);
    await historyPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
    await delay(500);
    const usageAfterClear = await readLocal('webhutt.ruleUsage');
    const badgeAfterClear = await historyPanel.$('#rule-list .rule-usage').then((el) => !!el);
    check('uso: "Zerar contadores" nas Configurações confirma na janela própria (perigo) e apaga a contagem', clearUsageDialog.includes('btn-danger')
      && usageAfterClear === undefined && !badgeAfterClear, JSON.stringify({ clearUsageDialog, usageAfterClear, badgeAfterClear }));

    await historyPanel.click('.app-rail .rail-item[data-view="help"]');
    await historyPanel.waitForSelector('#help-shortcuts-list li', { timeout: 3000 }).catch(() => undefined);
    // No headless o navegador não atribui as teclas sugeridas: a lista tem de bater com chrome.commands.getAll.
    const helpShortcuts = await historyPanel.evaluate(async () => ({
      items: [...document.querySelectorAll('#help-shortcuts-list li')].map((li) => li.textContent),
      expected: (await chrome.commands.getAll()).filter((command) => command.description).map((command) => `${command.shortcut || 'sem tecla'} ${command.description}`),
      link: !!document.getElementById('open-shortcut-settings'),
    }));
    await historyPanel.$eval('#help-shortcuts', (el) => el.scrollIntoView());
    await historyPanel.screenshot({ path: path.join(screenshotDir, 'ajuda-atalhos.png') });
    check('ajuda: mostra os atalhos atuais (chrome.commands) e o link para trocar as teclas', helpShortcuts.items.length === 3
      && helpShortcuts.items.join('|') === helpShortcuts.expected.join('|') && helpShortcuts.link, JSON.stringify(helpShortcuts));
    check('histórico, lixeira, uso e atalhos: sem janelas nativas nem erros de JavaScript', historyErrors.length === 0 && historyNativeDialogs.length === 0,
      JSON.stringify({ historyErrors, historyNativeDialogs }));
    await historyPanel.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.ruleHistory', 'webhutt.ruleTrash', 'webhutt.ruleUsage']));
  }

  // ── Janelas próprias: excluir grupo e criar grupo perguntam no visual da extensão (sem confirm/prompt nativos).
  // Excluir regra não pergunta: vai para a lixeira, com "Desfazer" (seção do histórico/lixeira). ──
  {
    const dialogGroup = { id: 'grupo-da-janela', name: 'Grupo a excluir', enabled: true, collapsed: false, createdAt: 1 };
    const dialogRule = makeRule({ name: 'Regra da janela', groupId: dialogGroup.id, match: { url: '/api/janela', matchType: 'contains', methods: ['GET'] } });
    await setRules([dialogRule]);
    await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': [g] }), dialogGroup);
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
    const dialogPanel = await browser.newPage();
    await dialogPanel.setViewport({ width: 1400, height: 900 });
    const dialogErrors = [];
    dialogPanel.on('pageerror', (e) => dialogErrors.push(e.message));
    const nativeDialogs = [];
    dialogPanel.on('dialog', (dialog) => {
      nativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await dialogPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${dialogRule.id}`);
    await delay(400);
    const readStoredRuleIds = () => worker.evaluate(async () => ((await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []).map((r) => r.id));
    const readStoredGroupNames = () => worker.evaluate(async () => ((await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'] ?? []).map((g) => g.name));
    // Clique de verdade (mouse) no "⋯" do grupo e em "Excluir grupo": o foco fica no "⋯", que deve recebê-lo de volta.
    const groupMenuSelector = `[data-focus-key="group-menu:${dialogGroup.id}"]`;
    const clickDeleteGroup = async () => {
      await dialogPanel.click(groupMenuSelector);
      await dialogPanel.waitForSelector('.group-menu .is-danger', { timeout: 3000 });
      await dialogPanel.click('.group-menu .is-danger');
    };
    const readDialogState = () => dialogPanel.evaluate(() => {
      const dialogs = document.querySelectorAll('dialog.app-dialog');
      const dialog = dialogs[0];
      return {
        count: dialogs.length,
        open: !!dialog?.open,
        title: dialog?.querySelector('.app-dialog-title')?.textContent ?? '',
        message: dialog?.querySelector('.app-dialog-message')?.textContent ?? '',
        error: dialog?.querySelector('.app-dialog-error')?.textContent ?? '',
        confirmClass: dialog?.querySelector('[data-dialog-action="confirm"]')?.className ?? '',
        confirmLabel: dialog?.querySelector('[data-dialog-action="confirm"]')?.textContent ?? '',
        focus: document.activeElement?.dataset.dialogAction ?? document.activeElement?.dataset.dialogField
          ?? (document.activeElement?.dataset.focusKey?.startsWith('group-menu:') ? 'group-menu' : '') ?? '',
      };
    });

    // Excluir grupo: janela própria, tom de perigo, foco em Cancelar; Esc cancela e devolve o foco ao "⋯".
    await clickDeleteGroup();
    await dialogPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    const deleteDialog = await readDialogState();
    await delay(200); // fim da animação de entrada
    await dialogPanel.screenshot({ path: path.join(screenshotDir, 'janela-excluir-grupo.png') });
    check('janela: excluir grupo pergunta na janela própria (perigo, foco em Cancelar)',
      deleteDialog.open && deleteDialog.count === 1 && deleteDialog.title === 'Excluir grupo'
        && deleteDialog.message.startsWith('Excluir o grupo "Grupo a excluir"?') && deleteDialog.confirmClass.includes('btn-danger')
        && deleteDialog.confirmLabel === 'Excluir' && deleteDialog.focus === 'cancel', JSON.stringify(deleteDialog));
    await dialogPanel.keyboard.press('Escape');
    await delay(300);
    const afterEscape = { dialog: await readDialogState(), groups: await readStoredGroupNames() };
    check('janela: Esc cancela (grupo continua) e o foco volta ao "⋯" do grupo',
      afterEscape.dialog.count === 0 && afterEscape.groups.includes('Grupo a excluir') && afterEscape.dialog.focus === 'group-menu',
      JSON.stringify(afterEscape));
    await clickDeleteGroup();
    await dialogPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    await dialogPanel.keyboard.press('Enter');
    await delay(500);
    const afterEnter = { dialog: await readDialogState(), groups: await readStoredGroupNames(), ruleIds: await readStoredRuleIds() };
    check('janela: Enter confirma (grupo excluído, a regra fica sem grupo)', afterEnter.dialog.count === 0 && afterEnter.groups.length === 0
      && afterEnter.ruleIds.includes(dialogRule.id), JSON.stringify(afterEnter));

    // Novo grupo: foco no campo; vazio não passa; Enter cria; Esc não cria.
    await dialogPanel.click('#new-group');
    await dialogPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
    const promptOpened = await readDialogState();
    await dialogPanel.keyboard.press('Enter');
    await delay(200);
    const emptyAttempt = { dialog: await readDialogState(), groups: await readStoredGroupNames() };
    await dialogPanel.screenshot({ path: path.join(screenshotDir, 'janela-novo-grupo.png') });
    check('janela: prompt abre com foco no campo e não aceita nome vazio',
      promptOpened.focus === 'value' && promptOpened.title === 'Novo grupo' && promptOpened.confirmLabel === 'Criar grupo'
        && emptyAttempt.dialog.open && emptyAttempt.dialog.error === 'Preencha este campo.' && emptyAttempt.groups.length === 0,
      JSON.stringify({ promptOpened, emptyAttempt }));
    await dialogPanel.keyboard.type('  Grupo da janela ');
    await dialogPanel.keyboard.press('Enter');
    await delay(400);
    const afterCreate = { dialog: await readDialogState(), groups: await readStoredGroupNames() };
    check('janela: Enter no prompt cria o grupo com o nome sem espaços nas pontas',
      afterCreate.dialog.count === 0 && JSON.stringify(afterCreate.groups) === '["Grupo da janela"]', JSON.stringify(afterCreate));
    await dialogPanel.click('#new-group');
    await dialogPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
    await dialogPanel.keyboard.type('Não criar');
    await dialogPanel.keyboard.press('Escape');
    await delay(300);
    check('janela: Esc no prompt não cria o grupo', (await readStoredGroupNames()).length === 1 && (await readDialogState()).count === 0);

    // Fila: dois pedidos seguidos abrem uma janela por vez.
    await dialogPanel.evaluate(() => {
      document.getElementById('new-group').click();
      document.getElementById('new-group').click();
    });
    await dialogPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    await delay(150);
    const firstInQueue = await readDialogState();
    await dialogPanel.click('dialog.app-dialog [data-dialog-action="cancel"]');
    await dialogPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    const secondInQueue = await readDialogState();
    await dialogPanel.click('dialog.app-dialog [data-dialog-action="cancel"]');
    await delay(200);
    check('janela: nunca duas abertas ao mesmo tempo (a segunda espera na fila)',
      firstInQueue.count === 1 && secondInQueue.count === 1 && secondInQueue.open && (await readDialogState()).count === 0,
      JSON.stringify({ firstInQueue, secondInQueue }));
    check('janela: nenhuma janela nativa e sem erros de JavaScript', nativeDialogs.length === 0 && dialogErrors.length === 0,
      JSON.stringify({ nativeDialogs, dialogErrors }));
    await dialogPanel.close();
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));
    await setRules([]);
  }

  // ── Viagem no tempo: data/hora, fuso e idioma por aba, nos motores página e CDP ──
  {
    const travelPage = await browser.newPage();
    const travelErrors = [];
    travelPage.on('pageerror', (e) => travelErrors.push(e.message));
    await travelPage.goto(`${origin}/time-travel?e2e=1`);
    const travelTabId = await getTabId('/time-travel?e2e=1');
    const travelInstant = Date.UTC(2030, 0, 15, 12, 0, 0);
    const setTravel = (travel) => worker.evaluate((tabId, value) => chrome.storage.session.set({ 'webhutt.timeTravelByTab': value ? { [tabId]: value } : {} }),
      travelTabId, travel);
    const readLive = () => travelPage.evaluate(() => ({
      now: Date.now(), created: new Date().getTime(), offset: new Date(Date.UTC(2030, 0, 15, 12)).getTimezoneOffset(),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone, hours: new Date(Date.UTC(2030, 0, 15, 12)).getHours(),
      language: navigator.language, languages: navigator.languages.join(','), isDate: new Date() instanceof Date,
    }));
    const readAcceptLanguage = async () => (await fetchJson(travelPage, '/api/accept-language')).acceptLanguage;
    const readBadge = () => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), travelTabId);
    const isTraveling = (state) => state.now === travelInstant && state.created === travelInstant && state.offset === 240
      && state.zone === 'America/Manaus' && state.hours === 8 && state.language === 'en-GB' && state.languages === 'en-GB,en' && state.isDate;
    const realZone = await travelPage.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);

    for (const engine of ['page', 'cdp']) {
      await setTravel({ clockMode: 'frozen', instant: travelInstant, setAt: Date.now(), timeZone: 'America/Manaus', locale: 'en-GB', engine });
      await delay(900);
      const live = await readLive();
      check(`viagem no tempo (${engine}): liga na hora, sem recarregar (Date, fuso, Intl, navigator.language)`, isTraveling(live), JSON.stringify(live));
      await travelPage.reload();
      await delay(500);
      const early = await travelPage.evaluate(() => window.__early);
      check(`viagem no tempo (${engine}): o primeiro script da página já vê a data, o fuso e o idioma escolhidos`, isTraveling(early), JSON.stringify(early));
      const acceptLanguage = await readAcceptLanguage();
      check(`viagem no tempo (${engine}): Accept-Language chega ao servidor`, acceptLanguage === 'en-GB,en;q=0.9', String(acceptLanguage));
      const badge = await readBadge();
      check(`viagem no tempo (${engine}): badge da aba com ⏱`, badge === '⏱', badge);
      if (engine === 'cdp') {
        const status = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']);
        check('viagem no tempo (cdp): debugger conectado só por causa da viagem', status?.attachedTabIds?.includes(travelTabId), JSON.stringify(status));
      }
    }

    // Relógio andando (motor página): começa no instante e segue.
    await setTravel({ clockMode: 'running', instant: travelInstant, setAt: Date.now(), engine: 'page' });
    await delay(700);
    const running = await travelPage.evaluate(async () => {
      const first = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { first, second: Date.now(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    });
    check('viagem no tempo: relógio andando parte do instante e avança; sem fuso, o do navegador',
      running.first >= travelInstant && running.first < travelInstant + 5000 && running.second - running.first >= 250 && running.zone === realZone,
      JSON.stringify(running));

    // Desligar volta ao normal (na hora e no próximo carregamento) e solta o debugger.
    await setTravel(undefined);
    await delay(900);
    const offLive = await readLive();
    await travelPage.reload();
    await delay(500);
    const offEarly = await travelPage.evaluate(() => window.__early);
    const offAcceptLanguage = await readAcceptLanguage();
    const offState = {
      offLive, offEarly, offAcceptLanguage, badge: await readBadge(),
      dnr: await worker.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).filter((r) => r.id >= 7_100_000 && r.id < 7_200_000).length),
      cdp: await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']?.attachedTabIds ?? []),
    };
    const isReal = (state) => Math.abs(state.now - Date.now()) < 60_000 && state.zone === realZone && state.language !== 'en-GB';
    check('viagem no tempo: desligar volta ao relógio, fuso e idioma reais (na hora e ao recarregar)',
      isReal(offLive) && isReal(offEarly) && offAcceptLanguage !== 'en-GB,en;q=0.9' && offState.badge === '' && offState.dnr === 0
        && !offState.cdp.includes(travelTabId), JSON.stringify(offState));

    // Popup: sem o cartão; o atalho "Viagem no tempo" abre o painel já na aba atual (tela Tempo).
    const findPanelShowing = async (view, readSelectedTabId) => {
      for (let attempt = 0; attempt < 30; attempt++) {
        for (const candidate of await browser.pages()) {
          if (!candidate.url().includes('/panel.html')) continue;
          const shown = await candidate.evaluate((v) => document.querySelector('.app-rail .rail-item[aria-current="page"]')?.dataset.view === v, view)
            .catch(() => false);
          const selected = shown ? await candidate.evaluate(readSelectedTabId).catch(() => '') : '';
          if (shown && selected) return { page: candidate, selected, url: candidate.url() };
        }
        await delay(200);
      }
      return { page: undefined, selected: '', url: '' };
    };
    const travelPopup = await browser.newPage();
    const travelPopupErrors = [];
    travelPopup.on('pageerror', (e) => travelPopupErrors.push(e.message));
    await travelPopup.setViewport({ width: 376, height: 900 });
    await travelPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await travelPage.bringToFront();
    await travelPopup.reload();
    await travelPopup.waitForSelector('#open-time-travel', { timeout: 3000 });
    const popupWithoutCard = await travelPopup.evaluate(() => ({
      card: !!document.querySelector('#time-travel-card, #time-travel-toggle, .time-travel-form'),
      notice: !document.getElementById('time-travel-notice').classList.contains('hidden'),
      shortcut: document.getElementById('open-time-travel').textContent.trim(),
    }));
    check('popup simples: sem o cartão Viagem no tempo; sem viagem ligada, nenhum aviso; atalho "Viagem no tempo"',
      !popupWithoutCard.card && !popupWithoutCard.notice && popupWithoutCard.shortcut === 'Viagem no tempo', JSON.stringify(popupWithoutCard));
    for (const open of await browser.pages()) if (open.url().includes('/panel.html')) await open.close();
    await travelPopup.evaluate(() => document.getElementById('open-time-travel').click());
    const travelShortcut = await findPanelShowing('timeTravel', () => document.getElementById('time-travel-tab')?.value ?? '');
    check('popup simples: atalho "Viagem no tempo" abre o painel na tela Tempo com a aba atual escolhida',
      travelShortcut.selected === String(travelTabId) && travelShortcut.url.includes(`view=timeTravel&tab=${travelTabId}`),
      JSON.stringify({ ...travelShortcut, page: undefined, travelTabId }));

    // Painel (vindo do popup): fuso inválido não liga e avisa no campo; depois liga com data, fuso e idioma.
    const shortcutPanel = travelShortcut.page;
    const shortcutPanelErrors = [];
    shortcutPanel?.on('pageerror', (e) => shortcutPanelErrors.push(e.message));
    await shortcutPanel.bringToFront();
    await shortcutPanel.$eval('#time-travel-view input[list$="-zones"]', (input) => { input.value = 'Marte/Olimpo'; });
    await shortcutPanel.click('#time-travel-apply-tab');
    await delay(300);
    const invalidZone = await shortcutPanel.evaluate(() => ({
      error: document.querySelector('#time-travel-view .status-error:not(.hidden)')?.textContent, focus: document.activeElement?.getAttribute('list') ?? '',
    }));
    const storedAfterInvalid = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.timeTravelByTab'))['webhutt.timeTravelByTab']);
    check('viagem no tempo (painel pelo atalho): fuso inválido não liga e avisa no campo',
      invalidZone.error?.includes('Marte/Olimpo') && invalidZone.focus.endsWith('-zones') && Object.keys(storedAfterInvalid ?? {}).length === 0,
      JSON.stringify({ invalidZone, storedAfterInvalid }));
    await shortcutPanel.$eval('#time-travel-view input[list$="-zones"]', (input) => { input.value = 'America/Manaus'; input.dispatchEvent(new Event('change')); });
    await shortcutPanel.$eval('#time-travel-view input[list$="-locales"]', (input) => { input.value = 'en-GB'; });
    await shortcutPanel.$eval('#time-travel-view .time-travel-date', (input) => { input.value = '2030-01-15T08:00:00'; });
    await shortcutPanel.click('#time-travel-apply-tab');
    await delay(600);
    const storedFromShortcut = await worker.evaluate(async (tabId) => (await chrome.storage.session.get('webhutt.timeTravelByTab'))['webhutt.timeTravelByTab']?.[tabId], travelTabId);
    check('viagem no tempo (painel pelo atalho): liga para a aba do popup com data, fuso e idioma do formulário',
      storedFromShortcut?.instant === travelInstant && storedFromShortcut?.timeZone === 'America/Manaus' && storedFromShortcut?.locale === 'en-GB'
        && storedFromShortcut?.engine === 'page' && storedFromShortcut?.clockMode === 'frozen' && shortcutPanelErrors.length === 0,
      JSON.stringify({ storedFromShortcut, shortcutPanelErrors }));
    await shortcutPanel.close();

    // Popup com a viagem ATIVA: aviso de uma linha (data/fuso) + "Desligar", que desliga de verdade.
    const noticePopup = await browser.newPage();
    const noticePopupErrors = [];
    noticePopup.on('pageerror', (e) => noticePopupErrors.push(e.message));
    await noticePopup.setViewport({ width: 376, height: 200 });
    await noticePopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await travelPage.bringToFront();
    await noticePopup.reload();
    await noticePopup.waitForSelector('#time-travel-notice:not(.hidden)', { timeout: 3000 }).catch(() => undefined);
    const readNotice = () => noticePopup.evaluate(() => {
      const notice = document.getElementById('time-travel-notice');
      const rect = notice.getBoundingClientRect();
      return {
        visible: !notice.classList.contains('hidden'), text: notice.textContent, title: notice.title,
        oneLine: rect.height > 0 && rect.height <= 28, role: notice.getAttribute('role'),
        offLabel: document.getElementById('time-travel-turn-off')?.getAttribute('aria-label') ?? '',
      };
    });
    const noticeOn = await readNotice();
    await noticePopup.screenshot({ path: path.join(screenshotDir, 'viagem-no-tempo-popup.png'), fullPage: true });
    check('popup simples: viagem ativa mostra o aviso de uma linha com data/fuso e "Desligar"',
      noticeOn.visible && noticeOn.oneLine && noticeOn.role === 'status' && noticeOn.text.includes('Viagem ativa') && noticeOn.title.includes('America/Manaus')
        && noticeOn.text.includes('Desligar') && noticeOn.offLabel === `Desligar a viagem no tempo da aba #${travelTabId}`, JSON.stringify(noticeOn));
    await noticePopup.evaluate(() => document.getElementById('time-travel-turn-off').click());
    await delay(600);
    const noticeOff = await readNotice();
    const storedAfterOff = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.timeTravelByTab'))['webhutt.timeTravelByTab']);
    check('popup simples: "Desligar" do aviso desliga a viagem da aba e o aviso some',
      !noticeOff.visible && Object.keys(storedAfterOff ?? {}).length === 0 && noticePopupErrors.length === 0 && travelPopupErrors.length === 0,
      JSON.stringify({ noticeOff, storedAfterOff, noticePopupErrors, travelPopupErrors }));
    await noticePopup.close();
    await travelPopup.close().catch(() => undefined);

    // Painel: aplica na aba escolhida e salva um preset (janela própria, sem prompt nativo).
    const travelPanel = await browser.newPage();
    const travelPanelErrors = [];
    travelPanel.on('pageerror', (e) => travelPanelErrors.push(e.message));
    travelPanel.on('dialog', (dialog) => { travelPanelErrors.push(`nativo: ${dialog.type()}`); void dialog.dismiss(); });
    await travelPanel.goto(`chrome-extension://${extensionId}/panel.html?view=timeTravel`);
    await travelPanel.waitForSelector('#time-travel-tab', { timeout: 5000 });
    await travelPanel.select('#time-travel-tab', String(travelTabId));
    await delay(300);
    await travelPanel.$eval('#time-travel-view input[list$="-locales"]', (input) => { input.value = 'pt-PT'; });
    await travelPanel.$eval('#time-travel-view .time-travel-choices button[data-value="real"]', (button) => button.click());
    await travelPanel.click('#time-travel-apply-tab');
    await delay(800);
    const fromPanel = await worker.evaluate(async (tabId) => (await chrome.storage.session.get('webhutt.timeTravelByTab'))['webhutt.timeTravelByTab']?.[tabId], travelTabId);
    const panelLanguage = await travelPage.evaluate(() => ({ language: navigator.language, real: Math.abs(Date.now() - new Date().getTime()) < 1000 }));
    const travelLayout = await travelPanel.evaluate(() => ({
      status: document.querySelector('.status-bar-time-travel')?.textContent ?? '',
      rail: document.querySelector('.app-rail .rail-item[aria-current="page"]')?.dataset.view ?? '',
      railTitle: document.querySelector('.app-rail .rail-item[data-view="timeTravel"]')?.getAttribute('title') ?? '',
    }));
    check('viagem no tempo: item "Tempo" da barra lateral aberto e rodapé com a viagem ativa',
      travelLayout.rail === 'timeTravel' && travelLayout.railTitle === 'Viagem no tempo' && travelLayout.status === '⏱ viagem ativa em 1 aba(s)',
      JSON.stringify(travelLayout));
    await travelPanel.click('#time-travel-save-preset');
    await travelPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
    await travelPanel.keyboard.type('Portugal');
    await travelPanel.keyboard.press('Enter');
    await delay(500);
    const presets = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.timeTravelPresets'))['webhutt.timeTravelPresets']);
    const presetRows = await travelPanel.$$eval('.time-travel-preset-name', (els) => els.map((el) => el.textContent));
    await travelPanel.screenshot({ path: path.join(screenshotDir, 'viagem-no-tempo-painel.png'), fullPage: true });
    check('viagem no tempo: painel aplica na aba escolhida (só idioma) e salva preset pela janela própria',
      fromPanel?.clockMode === 'real' && fromPanel?.locale === 'pt-PT' && panelLanguage.language === 'pt-PT' && panelLanguage.real
        && presets?.length === 1 && presets[0].name === 'Portugal' && presets[0].locale === 'pt-PT' && !('engine' in presets[0])
        && presetRows.includes('Portugal') && travelPanelErrors.length === 0,
      JSON.stringify({ fromPanel, panelLanguage, presets, presetRows, travelPanelErrors }));
    await travelPanel.close();

    // A configuração some quando a aba fecha.
    await travelPage.close();
    await delay(500);
    const afterClose = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.timeTravelByTab'))['webhutt.timeTravelByTab']);
    check('viagem no tempo: fechar a aba apaga a configuração dela', Object.keys(afterClose ?? {}).length === 0 && travelErrors.length === 0,
      JSON.stringify({ afterClose, travelErrors }));
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.timeTravelPresets'));
  }

  // ── Paleta de comandos (Ctrl+Shift+P) e cURL ↔ regra (colar cURL → mock nos dois motores; Copiar como fetch) ──
  {
    const paletteGroup = { id: 'grupo-paleta', name: 'Catálogo da paleta', enabled: true, collapsed: false, createdAt: 1 };
    const paletteRule = makeRule({ name: 'Regra da paleta', groupId: paletteGroup.id, match: { url: '/api/paleta', matchType: 'contains', methods: [] } });
    await setRules([paletteRule]);
    await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': [g] }), paletteGroup);
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.commandPaletteRecents'));
    const palettePanel = await browser.newPage();
    await palettePanel.setViewport({ width: 1400, height: 900 });
    const paletteErrors = [];
    palettePanel.on('pageerror', (e) => paletteErrors.push(e.message));
    const paletteNativeDialogs = [];
    palettePanel.on('dialog', (dialog) => {
      paletteNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await palettePanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(500);
    const pressPaletteShortcut = async () => {
      await palettePanel.keyboard.down('Control');
      await palettePanel.keyboard.down('Shift');
      await palettePanel.keyboard.press('KeyP');
      await palettePanel.keyboard.up('Shift');
      await palettePanel.keyboard.up('Control');
    };
    const openPalette = async () => {
      await pressPaletteShortcut();
      await palettePanel.waitForSelector('dialog.command-palette[open] .command-palette-option', { timeout: 3000 });
    };
    const readPalette = () => palettePanel.evaluate(() => {
      const dialog = document.querySelector('dialog.command-palette');
      const input = dialog?.querySelector('input');
      const activeId = input?.getAttribute('aria-activedescendant');
      const active = activeId ? document.getElementById(activeId) : null;
      return {
        open: !!dialog?.open,
        focusIsInput: !!input && document.activeElement === input,
        role: input?.getAttribute('role'),
        listbox: document.getElementById(input?.getAttribute('aria-controls') ?? '')?.getAttribute('role'),
        groups: [...(dialog?.querySelectorAll('.command-palette-group-label') ?? [])].map((label) => label.textContent),
        options: [...(dialog?.querySelectorAll('[role="option"]') ?? [])].map((option) => option.querySelector('.command-palette-title')?.textContent),
        activeTitle: active?.querySelector('.command-palette-title')?.textContent ?? '',
        activeSelected: active?.getAttribute('aria-selected'),
        activeMarked: active?.querySelector('mark')?.textContent ?? '',
        activeShortcut: [...(active?.querySelectorAll('kbd') ?? [])].map((kbd) => kbd.textContent).join('+'),
        focusId: document.activeElement?.id ?? '',
      };
    });

    // Abre pelo atalho com o foco na busca; combobox + listbox; grupos na ordem.
    await palettePanel.focus('#rule-search');
    await openPalette();
    const opened = await readPalette();
    await delay(200); // fim da animação de entrada
    await palettePanel.screenshot({ path: path.join(screenshotDir, 'paleta-comandos.png') });
    check('paleta: Ctrl+Shift+P abre com o foco no campo (combobox → listbox) e os grupos na ordem',
      opened.open && opened.focusIsInput && opened.role === 'combobox' && opened.listbox === 'listbox'
        && ['Navegar', 'Regras', 'Grupos', 'Coleções', 'Escuta', 'Ambientes', 'Configurações'].every((group, index) => opened.groups[index] === group),
      JSON.stringify({ ...opened, options: opened.options.length }));

    // Ctrl+K dentro da paleta não leva o foco para a busca da aba.
    await palettePanel.keyboard.down('Control');
    await palettePanel.keyboard.press('KeyK');
    await palettePanel.keyboard.up('Control');
    await delay(100);
    check('paleta: Ctrl+K com a paleta aberta não rouba o foco (sem conflito com a busca)', (await readPalette()).focusIsInput);

    // Busca sem acento ("catalogo") e com letras salteadas; Enter desliga o grupo e o foco volta à busca.
    await palettePanel.type('dialog.command-palette input', 'desl catalogo');
    await delay(150);
    const searched = await readPalette();
    await palettePanel.screenshot({ path: path.join(screenshotDir, 'paleta-busca.png') });
    check('paleta: "desl catalogo" (sem acento) acha "Desligar grupo: Catálogo da paleta", destacado e selecionado',
      searched.activeTitle === 'Desligar grupo: Catálogo da paleta' && searched.activeSelected === 'true'
        && searched.activeMarked.length > 0 && searched.groups[0] === 'Grupos', JSON.stringify(searched));
    await palettePanel.keyboard.press('Enter');
    await delay(400);
    const afterGroupToggle = {
      palette: await readPalette(),
      group: await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups']?.[0]),
    };
    check('paleta: Enter executa (grupo desligado), fecha e devolve o foco à busca de regras',
      !afterGroupToggle.palette.open && afterGroupToggle.group?.enabled === false && afterGroupToggle.palette.focusId === 'rule-search',
      JSON.stringify({ enabled: afterGroupToggle.group?.enabled, focus: afterGroupToggle.palette.focusId }));

    // Setas: "escuta" → ↓/↑ voltam ao primeiro → Enter vai para a Escuta.
    await openPalette();
    await palettePanel.type('dialog.command-palette input', 'ir escuta');
    await delay(150);
    await palettePanel.keyboard.press('ArrowDown');
    await palettePanel.keyboard.press('ArrowUp');
    const listenSearch = await readPalette();
    await palettePanel.keyboard.press('Enter');
    await delay(300);
    const listenVisible = await palettePanel.$eval('#listen-view', (el) => !el.classList.contains('hidden'));
    check('paleta: "ir escuta" + setas + Enter abre a Escuta', listenSearch.activeTitle === 'Ir para Escuta' && listenVisible,
      JSON.stringify({ active: listenSearch.activeTitle, listenVisible }));

    // Sem texto: os recentes primeiro; o atalho aparece ao lado (Alt+L da Máscara LGPD).
    await palettePanel.focus('#listen-search');
    await openPalette();
    const recent = await readPalette();
    await palettePanel.type('dialog.command-palette input', 'mascara lgpd');
    await delay(150);
    const maskCommand = await readPalette();
    // Esc fecha e devolve o foco a quem tinha (a busca da Escuta).
    await palettePanel.keyboard.press('Escape');
    await delay(200);
    const afterEscape = await readPalette();
    check('paleta: sem texto mostra "Recentes" no topo (Escuta, depois o grupo); atalho Alt+L ao lado da Máscara LGPD',
      recent.groups[0] === 'Recentes' && recent.options[0] === 'Ir para Escuta' && recent.options[1]?.startsWith('Ligar grupo: Catálogo')
        && maskCommand.activeTitle === 'Desligar a Máscara LGPD' && maskCommand.activeShortcut === 'Alt+L',
      JSON.stringify({ groups: recent.groups.slice(0, 2), first: recent.options.slice(0, 2), mask: maskCommand.activeTitle, shortcut: maskCommand.activeShortcut }));
    check('paleta: Esc fecha sem executar e devolve o foco (busca da Escuta); a Máscara continua ligada',
      !afterEscape.open && afterEscape.focusId === 'listen-search'
        && (await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.privacy'))['webhutt.privacy']?.maskSensitiveData)) !== false,
      JSON.stringify(afterEscape));
    // Ctrl+K continua focando a busca da aba com a paleta fechada.
    await palettePanel.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
    await palettePanel.keyboard.down('Control');
    await palettePanel.keyboard.press('KeyK');
    await palettePanel.keyboard.up('Control');
    await delay(100);
    check('paleta: Ctrl+K segue focando a busca da aba', (await readPalette()).focusId === 'listen-search');
    // Busca do topo: ">" no começo vira modo de comando (abre a paleta com o resto do texto); Esc devolve o foco à busca.
    await palettePanel.click('#rule-search');
    await palettePanel.type('#rule-search', '>ir escuta');
    await palettePanel.waitForSelector('dialog.command-palette[open] .command-palette-option', { timeout: 3000 });
    await delay(150);
    const commandMode = {
      ...(await readPalette()),
      query: await palettePanel.$eval('dialog.command-palette input', (el) => el.value),
      search: await palettePanel.$eval('#rule-search', (el) => el.value),
      placeholder: await palettePanel.$eval('#rule-search', (el) => el.placeholder),
    };
    await palettePanel.screenshot({ path: path.join(screenshotDir, 'paleta-modo-comando.png') });
    await palettePanel.keyboard.press('Escape');
    await delay(200);
    const afterCommandModeEscape = await readPalette();
    check('paleta: ">" na busca do topo ("Buscar regra ou executar comando…") abre a paleta com o resto do texto; Esc volta à busca',
      commandMode.open && commandMode.focusIsInput && commandMode.query.startsWith('ir escuta') && commandMode.search === ''
        && commandMode.activeTitle === 'Ir para Escuta' && commandMode.placeholder === 'Buscar regra ou executar comando…'
        && !afterCommandModeEscape.open && afterCommandModeEscape.focusId === 'rule-search',
      JSON.stringify({ query: commandMode.query, search: commandMode.search, active: commandMode.activeTitle, focus: afterCommandModeEscape.focusId }));

    // O comando que leva o foco (Buscar regras) fica com ele: a devolução do foco vem antes de executar.
    await openPalette();
    await palettePanel.type('dialog.command-palette input', 'buscar regras');
    await delay(150);
    await palettePanel.keyboard.press('Enter');
    await delay(300);
    const afterSearchCommand = await readPalette();
    check('paleta: "Buscar regras" abre a tela Regras com o foco na busca (atalho Ctrl+K ao lado)',
      afterSearchCommand.focusId === 'rule-search' && await palettePanel.$eval('#rules-view', (el) => !el.classList.contains('hidden')),
      JSON.stringify(afterSearchCommand.focusId));
    // Ferramentas novas da Escuta e Personas também estão na paleta.
    await openPalette();
    await palettePanel.type('dialog.command-palette input', 'buscar conteudo');
    await delay(150);
    const contentSearchCommand = await readPalette();
    await palettePanel.keyboard.press('Enter');
    await delay(400);
    const contentSearchState = await palettePanel.evaluate(() => ({
      listenVisible: !document.getElementById('listen-view')?.classList.contains('hidden'),
      expanded: document.getElementById('listen-content-search-toggle')?.getAttribute('aria-expanded'),
    }));
    await openPalette();
    await palettePanel.type('dialog.command-palette input', 'personas');
    await delay(150);
    const personasCommand = await readPalette();
    await palettePanel.keyboard.press('Escape');
    await delay(200);
    check('paleta: "buscar conteudo" (Ctrl+Shift+F ao lado) abre a busca no conteúdo da Escuta; "Ir para Personas" existe',
      contentSearchCommand.activeTitle === 'Buscar no conteúdo' && contentSearchCommand.activeShortcut === 'Ctrl+Shift+F'
        && contentSearchState.listenVisible && contentSearchState.expanded === 'true' && personasCommand.options.includes('Ir para Personas'),
      JSON.stringify({ active: contentSearchCommand.activeTitle, shortcut: contentSearchCommand.activeShortcut, contentSearchState, personas: personasCommand.options }));

    // ── cURL colado → mock (motor página e CDP) ──
    const curlPage = await browser.newPage();
    await curlPage.goto(`${origin}/page?aba=curl`);
    await palettePanel.bringToFront();
    await palettePanel.click('.app-rail .rail-item[data-view="rules"]');
    await delay(200);
    await palettePanel.click('#paste-curl');
    await palettePanel.waitForSelector('dialog.curl-import-dialog[open] [data-field="curl-command"]', { timeout: 3000 });
    const curlCommand = `curl '${origin}/api/curl-mock?x=1' \\\n  -H 'accept: application/json' \\\n  --compressed`;
    await palettePanel.$eval('[data-field="curl-command"]', (el, value) => {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, curlCommand);
    await palettePanel.click('[data-field="target-mock"]');
    await palettePanel.$eval('[data-field="mock-status"]', (el) => { el.value = '202'; });
    await palettePanel.type('[data-field="mock-body"]', '{"deCurl":true}');
    const curlPreview = await palettePanel.$eval('.curl-import-preview', (el) => el.textContent);
    await delay(200); // fim da animação de entrada
    await palettePanel.screenshot({ path: path.join(screenshotDir, 'curl-colar.png') });
    check('cURL: a janela lê o comando colado (prévia com método e URL)', curlPreview.includes(`GET ${origin}/api/curl-mock?x=1`)
      && curlPreview.includes('1 header'), curlPreview);
    await palettePanel.click('dialog.curl-import-dialog [data-dialog-action="confirm"]');
    await delay(400);
    const curlDraft = await palettePanel.evaluate(() => ({
      dialogs: document.querySelectorAll('dialog[open]').length,
      name: document.querySelector('.editor-title-input')?.value ?? '',
    }));
    await palettePanel.keyboard.down('Control');
    await palettePanel.keyboard.press('KeyS');
    await palettePanel.keyboard.up('Control');
    await delay(600);
    const storedCurlRule = (await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']))
      .find((rule) => rule.match.url.endsWith('/api/curl-mock'));
    check('cURL: "Regra de mock" abre o editor com a regra e Ctrl+S salva (URL sem query, método, status, body e cURL)',
      curlDraft.dialogs === 0 && curlDraft.name === 'GET /api/curl-mock' && storedCurlRule?.mode === 'mock'
        && storedCurlRule.match.url === `${origin}/api/curl-mock` && storedCurlRule.match.methods.join() === 'GET'
        && storedCurlRule.response.status === 202 && storedCurlRule.response.body.content === '{"deCurl":true}'
        && storedCurlRule.curl?.headers?.[0]?.value === 'application/json',
      JSON.stringify({ curlDraft, storedCurlRule: storedCurlRule && { match: storedCurlRule.match, response: storedCurlRule.response } }));
    await delay(300);
    const fetchCurlMock = () => curlPage.evaluate(async () => {
      const response = await fetch('/api/curl-mock?x=1', { headers: { accept: 'application/json' } });
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    const curlPageResult = await fetchCurlMock();
    check('cURL: a regra criada age na página (motor página: 202 + body do mock)', curlPageResult.status === 202 && curlPageResult.body?.deCurl === true,
      JSON.stringify(curlPageResult));
    await worker.evaluate(async () => {
      const rules = (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'];
      await chrome.storage.local.set({ 'webhutt.rules': rules.map((rule) => (rule.match.url.endsWith('/api/curl-mock') ? { ...rule, engine: 'cdp' } : rule)) });
    });
    await delay(900);
    const curlCdpResult = await fetchCurlMock();
    check('cURL: a mesma regra no motor CDP também responde o mock', curlCdpResult.status === 202 && curlCdpResult.body?.deCurl === true,
      JSON.stringify(curlCdpResult));

    // Copiar como fetch (card de requisição da regra): menu com setas; texto exato; foco volta ao botão.
    await palettePanel.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', { value: async (text) => { window.__copiedText = text; } });
    });
    await openEditorStep(palettePanel, 'request');
    await palettePanel.click('.editor .copy-as-button');
    await palettePanel.waitForSelector('.copy-as-menu [role="menuitem"]', { timeout: 3000 });
    const copyMenu = await palettePanel.evaluate(() => ({
      items: [...document.querySelectorAll('.copy-as-menu [role="menuitem"]')].map((item) => item.textContent),
      focus: document.activeElement?.dataset.format ?? '',
      expanded: document.querySelector('.editor .copy-as-button')?.getAttribute('aria-expanded'),
    }));
    await palettePanel.screenshot({ path: path.join(screenshotDir, 'copiar-como.png') });
    await palettePanel.keyboard.press('ArrowDown');
    await palettePanel.keyboard.press('ArrowDown');
    await palettePanel.keyboard.press('Enter');
    await delay(300);
    const copiedFetch = await palettePanel.evaluate(() => ({
      text: window.__copiedText ?? '',
      menuOpen: !!document.querySelector('.copy-as-menu'),
      focusIsButton: document.activeElement?.classList.contains('copy-as-button') ?? false,
    }));
    const expectedFetch = `const response = await fetch("${origin}/api/curl-mock?x=1", {\n  headers: {\n    "accept": "application/json",\n  },\n});`;
    check('copiar como: menu com os 6 formatos (foco no primeiro, aria-expanded)',
      copyMenu.items.join('|') === 'cURL (bash)|cURL (cmd)|fetch|axios|HTTPie|PowerShell' && copyMenu.focus === 'curl' && copyMenu.expanded === 'true',
      JSON.stringify(copyMenu));
    check('copiar como: ↓↓ Enter copia como fetch (texto exato), fecha o menu e devolve o foco ao botão',
      copiedFetch.text === expectedFetch && !copiedFetch.menuOpen && copiedFetch.focusIsButton, JSON.stringify(copiedFetch));

    // Ctrl+V de um cURL fora de um campo abre a janela já preenchida; "Requisição numa coleção" segue para a escolha da coleção.
    await palettePanel.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
    await palettePanel.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'curl ^"https://api.exemplo.com/v1/itens^" ^\n  -H ^"accept: */*^"');
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await palettePanel.waitForSelector('dialog.curl-import-dialog[open]', { timeout: 3000 });
    const pastedPreview = await palettePanel.$eval('.curl-import-preview', (el) => el.textContent);
    await palettePanel.click('[data-field="target-collection"]');
    await palettePanel.click('dialog.curl-import-dialog [data-dialog-action="confirm"]');
    await palettePanel.waitForSelector('dialog.save-to-collection-dialog[open]', { timeout: 3000 });
    const collectionDialogUrl = await palettePanel.$eval('.save-to-collection-url', (el) => el.textContent);
    await palettePanel.keyboard.press('Escape');
    await delay(200);
    check('cURL: Ctrl+V fora de campo abre a janela com o cURL (formato cmd) e "coleção" abre o Salvar na coleção',
      pastedPreview.includes('GET https://api.exemplo.com/v1/itens') && collectionDialogUrl === 'GET https://api.exemplo.com/v1/itens',
      JSON.stringify({ pastedPreview, collectionDialogUrl }));
    check('paleta e cURL: sem janelas nativas nem erros de JavaScript', paletteErrors.length === 0 && paletteNativeDialogs.length === 0,
      JSON.stringify({ paletteErrors, paletteNativeDialogs }));
    await curlPage.close();
    await palettePanel.close();
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.commandPaletteRecents']));
    await setRules([]);
  }

  // ── gRPC-web e Protobuf na Escuta: cru, com .proto importado, nos dois motores, filtro e "Criar mock" ──
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.protoFiles', 'webhutt.protoTypeBindings']));
    const shopProtoPath = path.join(userDataDir, 'shop.proto');
    const commonProtoPath = path.join(userDataDir, 'common.proto');
    await writeFile(commonProtoPath, 'syntax = "proto3";\npackage shop.common;\nenum Currency { CURRENCY_UNSPECIFIED = 0; BRL = 1; USD = 2; }\nmessage Money { int64 cents = 1; Currency currency = 2; }\n');
    await writeFile(shopProtoPath, 'syntax = "proto3";\npackage shop.v1;\nimport "common.proto";\n'
      + 'message Product { string id = 1; string name = 2; shop.common.Money price = 3; Status status = 7;\n'
      + '  enum Status { STATUS_UNSPECIFIED = 0; AVAILABLE = 1; SOLD_OUT = 2; } }\n'
      + 'message GetProductRequest { string id = 1; }\nmessage ListProductsResponse { repeated Product products = 1; }\n'
      + 'service ProductService {\n  rpc GetProduct (GetProductRequest) returns (Product);\n  rpc ListProducts (GetProductRequest) returns (stream ListProductsResponse);\n}\n');

    const grpcPage = await browser.newPage();
    const grpcPageErrors = [];
    grpcPage.on('pageerror', (e) => grpcPageErrors.push(e.message));
    await grpcPage.goto(`${origin}/page?aba=grpc`);
    const grpcTabId = await getTabId('aba=grpc');
    // Chamadas como um cliente gRPC-web: fetch binário (ListProducts) e XHR em texto/base64 (GetProduct).
    const callGrpc = (motor) => grpcPage.evaluate(async (m) => {
      const request = new Uint8Array([0, 0, 0, 0, 4, 0x0a, 0x02, 0x70, 0x31]); // frame de GetProductRequest { id: "p1" }
      const list = await fetch(`/grpc/shop.v1.ProductService/ListProducts?motor=${m}`, {
        method: 'POST', body: request, headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
      }).then((r) => r.arrayBuffer());
      const text = await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/grpc/shop.v1.ProductService/GetProduct?motor=${m}`);
        xhr.setRequestHeader('content-type', 'application/grpc-web-text');
        xhr.onloadend = () => resolve(xhr.responseText);
        xhr.send('AAAAAAQKAnAx');
      });
      await fetch(`/api/data?motor=${m}`).then((r) => r.text());
      return { listBytes: list.byteLength, text };
    }, motor);
    const clearCaptureDb = (target) => target.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => resolve();
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies'], 'readwrite');
        tx.objectStore('exchanges').clear();
        tx.objectStore('bodies').clear();
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    const readCaptureDb = (target) => target.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies']);
        const all = tx.objectStore('exchanges').getAll();
        const bodies = tx.objectStore('bodies').getAll();
        tx.oncomplete = () => { open.result.close(); resolve({ exchanges: all.result, bodies: bodies.result }); };
      };
    }));

    const grpcPanel = await browser.newPage();
    await grpcPanel.setViewport({ width: 1400, height: 1100 });
    const grpcPanelErrors = [];
    grpcPanel.on('pageerror', (e) => grpcPanelErrors.push(e.message));
    await grpcPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await clearCaptureDb(grpcPanel);

    // Motor página
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), grpcTabId);
    await delay(400);
    const pageCalls = await callGrpc('pagina');
    check('gRPC/página: a página recebe as respostas gRPC-web normalmente com a escuta ligada',
      pageCalls.listBytes > 40 && pageCalls.text.startsWith('AAAA'), JSON.stringify(pageCalls));
    await delay(700);
    const pageGrpcDb = await readCaptureDb(grpcPanel);
    const pageListCapture = pageGrpcDb.exchanges.find((e) => e.source === 'page' && e.request.url.includes('ListProducts'));
    const pageListBodies = pageGrpcDb.bodies.find((b) => b.id === pageListCapture?.id);
    const pageTextCapture = pageGrpcDb.exchanges.find((e) => e.source === 'page' && e.request.url.includes('GetProduct'));
    const pageTextBodies = pageGrpcDb.bodies.find((b) => b.id === pageTextCapture?.id);
    check('gRPC/página: bytes da requisição e da resposta guardados em base64 (fetch binário e XHR texto)',
      pageListBodies?.requestBodyBase64 === 'AAAAAAQKAnAx' && pageListBodies?.responseBodyBase64?.length > 50
        && pageTextBodies?.requestBodyBase64 === btoa('AAAAAAQKAnAx') && pageTextBodies?.responseBodyBase64?.length > 20,
      JSON.stringify({ list: pageListBodies && Object.keys(pageListBodies), text: pageTextBodies && Object.keys(pageTextBodies) }));

    const clickGrpcItem = (part) => grpcPanel.evaluate((p) => {
      [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.querySelector('.listen-item-url')?.textContent.includes(p))?.click();
    }, part);
    const readProtobufCard = () => grpcPanel.evaluate(() => {
      const card = document.querySelector('[data-protobuf-card]');
      return {
        exists: !!card,
        response: [...(card?.querySelectorAll('[data-protobuf-json="response"]') ?? [])].map((pre) => pre.textContent),
        request: [...(card?.querySelectorAll('[data-protobuf-json="request"]') ?? [])].map((pre) => pre.textContent),
        modes: [...(card?.querySelectorAll('[data-protobuf-mode]') ?? [])].map((badge) => badge.textContent),
        status: card?.querySelector('[data-grpc-status]')?.dataset.grpcStatus,
        message: card?.querySelector('.protobuf-grpc-message')?.textContent ?? '',
      };
    });
    await grpcPanel.reload();
    await delay(700);
    await clickGrpcItem('ListProducts?motor=pagina');
    await delay(500);
    const rawCard = await readProtobufCard();
    check('gRPC/inspetor cru: duas mensagens por frame, campos pelo número/wire type e grpc-status dos trailers',
      rawCard.response.length === 2 && rawCard.response[0].includes('"1:message"') && rawCard.response[0].includes('"2:string": "Café"')
        && rawCard.response[1].includes('"2:string": "Chá"') && rawCard.request[0]?.includes('"1:string": "p1"') && rawCard.status === '0'
        && rawCard.modes.every((mode) => mode === 'cru'),
      JSON.stringify(rawCard));

    // Importa os dois .proto (um importa o outro) pelo botão do cartão.
    const protoInput = await grpcPanel.$('[data-protobuf-import-input]');
    await protoInput.uploadFile(shopProtoPath, commonProtoPath);
    await delay(700);
    const typedCard = await readProtobufCard();
    const storedProtos = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.protoFiles'))['webhutt.protoFiles']);
    check('gRPC/.proto: importados na chave própria; tipos deduzidos pelo caminho /pacote.Servico/Metodo',
      storedProtos?.map((file) => file.name).sort().join(',') === 'common.proto,shop.proto'
        && typedCard.modes.includes('shop.v1.ListProductsResponse') && typedCard.modes.includes('shop.v1.GetProductRequest'),
      JSON.stringify(typedCard.modes));
    check('gRPC/.proto: JSON com nomes dos campos, enums (de outro arquivo) e int64 como string',
      typedCard.response[0]?.includes('"name": "Café"') && typedCard.response[0].includes('"status": "SOLD_OUT"')
        && typedCard.response[0].includes('"currency": "BRL"') && typedCard.response[0].includes('"cents": "1990"')
        && typedCard.response[1]?.includes('"status": "AVAILABLE"') && typedCard.request[0]?.includes('"id": "p1"'),
      JSON.stringify(typedCard.response));
    await grpcPanel.screenshot({ path: path.join(screenshotDir, 'escuta-grpc.png') });
    if (process.env.GRPC_SHOT_DIR) await grpcPanel.screenshot({ path: path.join(process.env.GRPC_SHOT_DIR, 'grpc-protobuf-layout-novo.png') });

    await clickGrpcItem('GetProduct?motor=pagina');
    await delay(500);
    const textCard = await readProtobufCard();
    check('gRPC/texto: grpc-web-text (base64 em blocos) decodificado; grpc-status 5 com a mensagem',
      textCard.response[0]?.includes('"name": "Café"') && textCard.status === '5' && textCard.message.includes('não achou'),
      JSON.stringify(textCard));

    // Escolha manual de tipo: "Cru" volta à forma crua e fica salva por caminho.
    await grpcPanel.select('[data-protobuf-type="response"]', '__raw__');
    await delay(500);
    const forcedRaw = await readProtobufCard();
    const bindings = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.protoTypeBindings'))['webhutt.protoTypeBindings']);
    check('gRPC/tipos: seletor "Cru" força a forma crua e grava na chave própria',
      forcedRaw.response[0]?.includes('"2:string": "Café"') && bindings?.['/grpc/shop.v1.ProductService/GetProduct']?.responseType === '__raw__',
      JSON.stringify({ response: forcedRaw.response[0]?.slice(0, 80), bindings }));
    await grpcPanel.select('[data-protobuf-type="response"]', '');
    await delay(300);

    // Filtro "gRPC / Protobuf": só as duas chamadas gRPC (o /api/data fica de fora).
    await grpcPanel.select('#listen-type-filter', 'grpc');
    await delay(300);
    const grpcFiltered = await grpcPanel.evaluate(() => [...document.querySelectorAll('#listen-list .listen-item .listen-item-url')].map((el) => el.textContent));
    check('gRPC/filtro: o tipo "gRPC / Protobuf" mostra só as chamadas gRPC-web',
      grpcFiltered.length === 2 && grpcFiltered.every((url) => url.includes('/grpc/')), JSON.stringify(grpcFiltered));
    await grpcPanel.select('#listen-type-filter', 'all');

    // Motor CDP (escuta completa)
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'cdp', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), grpcTabId);
    await delay(900);
    await callGrpc('cdp');
    await delay(900);
    const cdpGrpcDb = await readCaptureDb(grpcPanel);
    const cdpListCapture = cdpGrpcDb.exchanges.find((e) => e.source === 'cdp' && e.request.url.includes('ListProducts?motor=cdp'));
    const cdpListBodies = cdpGrpcDb.bodies.find((b) => b.id === cdpListCapture?.id);
    const cdpTextCapture = cdpGrpcDb.exchanges.find((e) => e.source === 'cdp' && e.request.url.includes('GetProduct?motor=cdp'));
    const cdpTextBodies = cdpGrpcDb.bodies.find((b) => b.id === cdpTextCapture?.id);
    check('gRPC/CDP: bytes da requisição e da resposta guardados em base64',
      cdpListBodies?.requestBodyBase64 === 'AAAAAAQKAnAx' && cdpListBodies?.responseBodyBase64 === pageListBodies?.responseBodyBase64
        && cdpTextBodies?.responseBodyBase64 === pageTextBodies?.responseBodyBase64,
      JSON.stringify({ list: cdpListBodies && { req: cdpListBodies.requestBodyBase64, res: cdpListBodies.responseBodyBase64?.slice(0, 20) }, text: !!cdpTextBodies?.responseBodyBase64 }));
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    await grpcPanel.reload();
    await delay(700);
    await clickGrpcItem('ListProducts?motor=cdp');
    await delay(500);
    const cdpCard = await readProtobufCard();
    check('gRPC/CDP: inspetor mostra as mensagens com o .proto importado',
      cdpCard.response.length === 2 && cdpCard.response[0].includes('"name": "Café"') && cdpCard.request[0]?.includes('"id": "p1"') && cdpCard.status === '0',
      JSON.stringify(cdpCard));

    // "Criar mock desta chamada": edita o JSON, reencoda com frames e trailers e o mock responde sem o servidor.
    await clickGrpcItem('ListProducts?motor=pagina');
    await delay(500);
    await grpcPanel.click('[data-action="create-grpc-mock"]');
    await grpcPanel.waitForSelector('dialog.protobuf-mock-dialog[open]', { timeout: 3000 });
    await delay(300);
    if (process.env.GRPC_SHOT_DIR) await grpcPanel.screenshot({ path: path.join(process.env.GRPC_SHOT_DIR, 'grpc-protobuf-mock.png') });
    const mockDialog = await grpcPanel.evaluate(() => {
      const textarea = document.querySelector('[data-protobuf-mock="json"]');
      const original = textarea.value;
      textarea.value = original.replace('"Café"', '"Mocado"');
      textarea.dispatchEvent(new Event('input'));
      return { focused: document.activeElement === textarea, hasCafe: original.includes('"Café"'), status: document.querySelector('[data-protobuf-mock="status"]').value };
    });
    await grpcPanel.click('.protobuf-mock-dialog [data-dialog-action="confirm"]');
    await delay(500);
    const [saveGrpcMock] = await grpcPanel.$$('xpath/.//div[contains(@class,"editor-actions")]//button[contains(., "Criar regra")]');
    await saveGrpcMock?.click();
    await delay(600);
    const grpcRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    const grpcMockRule = grpcRules.find((rule) => rule.match.url.includes('ListProducts'));
    check('gRPC/mock: janela abre com o JSON das mensagens (foco no campo) e cria mock com arquivo binário',
      mockDialog.focused && mockDialog.hasCafe && mockDialog.status === '0' && grpcMockRule?.mode === 'mock'
        && grpcMockRule.response.body.type === 'file' && grpcMockRule.response.body.mimeType === 'application/grpc-web+proto',
      JSON.stringify({ mockDialog, rule: grpcMockRule && { mode: grpcMockRule.mode, body: { ...grpcMockRule.response.body, dataBase64: undefined } } }));
    const hitsBeforeMock = grpcServerHits;
    await grpcPage.reload();
    await delay(500);
    const mocked = await grpcPage.evaluate(async () => {
      const buffer = await fetch('/grpc/shop.v1.ProductService/ListProducts?motor=mock', {
        method: 'POST', body: new Uint8Array([0, 0, 0, 0, 0]), headers: { 'content-type': 'application/grpc-web+proto' },
      }).then((r) => r.arrayBuffer());
      const bytes = new Uint8Array(buffer);
      const view = new DataView(buffer);
      const frames = [];
      for (let offset = 0; offset + 5 <= bytes.length;) {
        const length = view.getUint32(offset + 1);
        frames.push({ flag: bytes[offset], text: new TextDecoder().decode(bytes.subarray(offset + 5, offset + 5 + length)) });
        offset += 5 + length;
      }
      return frames;
    });
    check('gRPC/mock: a página recebe os frames reencodados (JSON editado) e os trailers, sem ir ao servidor',
      mocked.length === 3 && mocked[0].text.includes('Mocado') && mocked[1].text.includes('Chá') && mocked[2].flag === 0x80
        && mocked[2].text.includes('grpc-status: 0') && grpcServerHits === hitsBeforeMock,
      JSON.stringify({ mocked, hits: grpcServerHits, hitsBeforeMock }));

    check('gRPC/painel e página: sem erros de JavaScript', grpcPanelErrors.length === 0 && grpcPageErrors.length === 0,
      [...grpcPanelErrors, ...grpcPageErrors].join(' | '));
    await grpcPanel.close();
    await grpcPage.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.protoFiles', 'webhutt.protoTypeBindings']));
  }

  // ── Relatório de bug (.zip + Markdown) e busca no conteúdo de todo o tráfego (motores página e CDP) ──
  {
    const bugPage = await browser.newPage();
    const bugPageErrors = [];
    bugPage.on('pageerror', (e) => bugPageErrors.push(e.message));
    await bugPage.goto(`${origin}/page?bug=1`);
    const bugTabId = await getTabId('bug=1');
    await setRules([makeRule({
      name: 'regra do bug', scope: { type: 'tab', tabId: bugTabId },
      match: { url: '/api/status', matchType: 'contains', methods: [] },
      response: { headers: [{ name: 'X-Bug', value: '1' }], body: { type: 'none' } },
    })]);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.trafficAssertions': [{
      id: 'assert-bug', name: 'status do bug', enabled: true, match: { url: '/api/status', matchType: 'contains', methods: [] },
      checks: [{ type: 'status', statuses: '2xx' }], createdAt: 1, updatedAt: 1,
    }] }));
    // Motor página: um 500, o pedido (id só no body) e um Bearer + CPF na URL (para a máscara).
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), bugTabId);
    await delay(400);
    await bugPage.evaluate(async () => {
      await fetch('/api/status?code=500').then((r) => r.text());
      await fetch('/api/order?kind=pagina').then((r) => r.text());
      await fetch('/api/echo?cpf=12345678909', { headers: { Authorization: 'Bearer segredo-do-bug' } }).then((r) => r.text());
    });
    await delay(600);
    // Motor CDP (Escuta completa): outro pedido, gravado pelo domínio Network.
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'cdp', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), bugTabId);
    await delay(800);
    await bugPage.evaluate(() => fetch('/api/order?kind=cdp').then((r) => r.text()));
    await delay(900);
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    await delay(300);

    // Janela do relatório (aberta como aba): prévia, caixas, print, .zip e Markdown.
    const report = await browser.newPage();
    const reportErrors = [];
    report.on('pageerror', (e) => reportErrors.push(e.message));
    await report.setViewport({ width: 1240, height: 980 });
    await report.goto(`chrome-extension://${extensionId}/bug-report.html?tabId=${bugTabId}`);
    await report.waitForSelector('#bug-report-markdown', { timeout: 5000 });
    await report.waitForFunction(() => !document.querySelector('#bug-report-screenshot [role="status"]')
      && !!document.querySelector('#bug-report-screenshot img, #bug-report-screenshot .status-warn'), { timeout: 8000 }).catch(() => undefined);
    await report.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', { value: async (text) => { window.__copiedText = text; } });
      const createObjectUrl = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => { window.__downloadedBlob = blob; return createObjectUrl(blob); };
      HTMLAnchorElement.prototype.click = function preventDownload() {};
    });
    await report.type('#bug-report-summary', 'Total zera para o CPF 123.456.789-09');
    await report.type('#bug-report-steps', 'Abrir o carrinho\nAplicar o cupom');
    await report.type('#bug-report-expected', 'Total com desconto');
    await delay(300);
    const reportUi = await report.evaluate(() => ({
      includes: Object.fromEntries([...document.querySelectorAll('[data-include]')].map((input) => [input.dataset.include, { checked: input.checked, disabled: input.disabled }])),
      consoleHelp: document.getElementById('bug-report-include-console-help')?.textContent ?? '',
      screenshot: !!document.querySelector('.bug-report-screenshot-image'),
      screenshotText: document.getElementById('bug-report-screenshot')?.textContent ?? '',
      files: [...document.querySelectorAll('#bug-report-files [data-file]')].map((item) => item.dataset.file),
      preview: document.getElementById('bug-report-markdown')?.textContent ?? '',
      labelled: [...document.querySelectorAll('#bug-report-root input, #bug-report-root textarea, #bug-report-root select')]
        .every((control) => control.labels?.length || control.getAttribute('aria-label') || control.getAttribute('aria-labelledby')),
    }));
    check('relatório de bug: janela junta HAR, print, regras, asserção e explica o console sem sessão',
      reportUi.includes.har?.checked && reportUi.includes.screenshot?.checked && reportUi.screenshot && reportUi.includes.rules?.checked
      && reportUi.consoleHelp.includes('Gravar sessão') && reportUi.labelled
      && JSON.stringify(reportUi.files) === JSON.stringify(['RELATORIO.md', 'trafego.har', 'print.png', 'regras-ativas.json']),
      JSON.stringify({ ...reportUi, preview: reportUi.preview.slice(0, 200) }));
    await report.screenshot({ path: path.join(screenshotDir, 'relatorio-bug.png'), fullPage: true });

    await report.click('#bug-report-download');
    await report.waitForFunction(() => !!window.__downloadedBlob, { timeout: 5000 }).catch(() => undefined);
    const zipBase64 = await report.evaluate(async () => {
      if (!window.__downloadedBlob) return '';
      const bytes = new Uint8Array(await window.__downloadedBlob.arrayBuffer());
      let binary = '';
      bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
      return btoa(binary);
    });
    const zipDir = await mkdtemp(path.join(tmpdir(), 'webhutt-bug-zip-'));
    const zipPath = path.join(zipDir, 'pacote.zip');
    await writeFile(zipPath, Buffer.from(zipBase64, 'base64'));
    const unzipTest = spawnSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
    const zipNames = (spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).stdout ?? '').trim().split('\n');
    const readZipBytes = (name) => spawnSync('unzip', ['-p', zipPath, name]).stdout ?? Buffer.alloc(0);
    const zipMarkdown = readZipBytes('RELATORIO.md').toString('utf8');
    let zipHar = { log: { entries: [] } };
    try { zipHar = JSON.parse(readZipBytes('trafego.har').toString('utf8')); } catch { /* checagem abaixo falha */ }
    const zipPng = readZipBytes('print.png');
    const harUrls = zipHar.log.entries.map((entry) => entry.request.url);
    check('relatório de bug: .zip válido (unzip -t) com RELATORIO.md, HAR dos dois motores, print PNG e regras',
      unzipTest.status === 0 && zipNames.includes('RELATORIO.md') && zipNames.includes('regras-ativas.json')
      && harUrls.some((url) => url.includes('kind=pagina')) && harUrls.some((url) => url.includes('kind=cdp'))
      && zipPng.subarray(1, 4).toString() === 'PNG',
      JSON.stringify({ test: (unzipTest.stdout ?? '').slice(-80) + (unzipTest.stderr ?? ''), zipNames, harUrls }));
    check('relatório de bug: Markdown com Resumo, Passos, Esperado, Obtido, Ambiente, 500 e a regra ativa',
      ['## Resumo', '## Passos para reproduzir', '## Resultado esperado', '## Resultado obtido', '## Ambiente', '## Requisições com erro', '## Regras ativas']
        .every((heading) => zipMarkdown.includes(heading))
      && zipMarkdown.includes('1. Abrir o carrinho\n2. Aplicar o cupom') && /\| GET \| 500 [^|]*\| [^|]*\/api\/status\?code=500/.test(zipMarkdown)
      && zipMarkdown.includes('**regra do bug**') && zipMarkdown.includes('status do bug') && zipMarkdown.includes('Console não gravado'),
      zipMarkdown.slice(0, 1500));
    const harText = JSON.stringify(zipHar);
    check('relatório de bug: Máscara LGPD no Markdown e no HAR (CPF e Bearer)',
      !zipMarkdown.includes('123.456.789-09') && zipMarkdown.includes('123.***.***-09') && !harText.includes('segredo-do-bug')
      && !harText.includes('12345678909') && !harText.includes('123.456.789-09') && harText.includes('kind=pagina'),
      JSON.stringify({ md: zipMarkdown.slice(0, 200) }));
    // Pelo DOM: o toast do download pode estar sobre o botão.
    await report.evaluate(() => document.getElementById('bug-report-copy').click());
    await delay(200);
    const copied = await report.evaluate(() => ({ text: window.__copiedText ?? '', preview: document.getElementById('bug-report-markdown')?.textContent ?? '' }));
    check('relatório de bug: "Copiar Markdown" leva o texto para colar no Jira/Azure DevOps (sem a lista de anexos)',
      copied.text.startsWith('# Bug: Total zera para o CPF 123.***.***-09') && copied.text.includes('## Regras ativas')
      && !copied.text.includes('## Anexos') && copied.preview.includes('## Anexos'), copied.text.slice(0, 300));
    // Desmarcar o HAR tira o arquivo da lista.
    await report.click('#bug-report-include-har');
    await delay(200);
    const filesWithoutHar = await report.$$eval('#bug-report-files [data-file]', (items) => items.map((item) => item.dataset.file));
    check('relatório de bug: desmarcar o HAR tira o arquivo do .zip', !filesWithoutHar.includes('trafego.har') && filesWithoutHar.includes('RELATORIO.md'),
      JSON.stringify(filesWithoutHar));
    check('relatório de bug: sem erros de JavaScript', reportErrors.length === 0 && bugPageErrors.length === 0, [...reportErrors, ...bugPageErrors].join(' | '));
    await rm(zipDir, { recursive: true, force: true });
    await report.close();

    // Sessão gravada (seção "Gravar sessão"): passos e console vêm dela.
    const sessionMeta = await worker.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-sessions');
      open.onsuccess = () => {
        const request = open.result.transaction('sessions').objectStore('sessions').getAll();
        request.onsuccess = () => resolve(request.result.find((meta) => meta.url.includes('/session-page')) ?? null);
      };
      open.onerror = () => resolve(null);
    }));
    if (sessionMeta) {
      const sessionReport = await browser.newPage();
      await sessionReport.goto(`chrome-extension://${extensionId}/bug-report.html?tabId=${sessionMeta.tabId}&sessionId=${sessionMeta.id}`);
      await sessionReport.waitForFunction(() => document.getElementById('bug-report-steps')?.value, { timeout: 5000 }).catch(() => undefined);
      const fromSession = await sessionReport.evaluate(() => ({
        steps: document.getElementById('bug-report-steps')?.value ?? '',
        preview: document.getElementById('bug-report-markdown')?.textContent ?? '',
      }));
      check('relatório de bug: com sessão gravada, os passos e os erros do console vêm dela', fromSession.steps.includes('Clicar em botão "Salvar"')
        && fromSession.preview.includes('erro de teste da sessão') && fromSession.preview.includes('erro nao tratado de teste'),
        JSON.stringify(fromSession).slice(0, 600));
      await sessionReport.close();
    } else {
      check('relatório de bug: sessão gravada da seção anterior disponível', false, 'sessão não encontrada');
    }

    // Popup: o botão abre a janela do relatório da aba atual.
    const bugPopup = await browser.newPage();
    await bugPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await bugPage.bringToFront();
    await bugPopup.reload();
    await bugPopup.waitForSelector('#bug-report', { timeout: 3000 });
    const reportTargetPromise = browser.waitForTarget((target) => target.url().includes(`bug-report.html?tabId=${bugTabId}`), { timeout: 5000 }).catch(() => undefined);
    await bugPopup.evaluate(() => document.getElementById('bug-report').click());
    const popupReportTarget = await reportTargetPromise;
    check('relatório de bug: botão do popup abre a janela da aba atual', !!popupReportTarget, popupReportTarget?.url() ?? 'não abriu');
    const popupReportPage = await popupReportTarget?.page().catch(() => undefined);
    await popupReportPage?.close().catch(() => undefined);
    if (!bugPopup.isClosed()) await bugPopup.close().catch(() => undefined);

    // Painel → Escuta → Buscar no conteúdo (Ctrl+Shift+F): acha o id que só está no body da resposta.
    const searchPanel = await browser.newPage();
    const searchErrors = [];
    searchPanel.on('pageerror', (e) => searchErrors.push(e.message));
    await searchPanel.setViewport({ width: 1400, height: 1000 });
    await searchPanel.goto(`chrome-extension://${extensionId}/panel.html?view=rules`);
    await searchPanel.waitForSelector('#listen-content-search-toggle', { timeout: 5000 });
    await delay(400);
    await searchPanel.keyboard.down('Control');
    await searchPanel.keyboard.down('Shift');
    await searchPanel.keyboard.press('KeyF');
    await searchPanel.keyboard.up('Shift');
    await searchPanel.keyboard.up('Control');
    await delay(200);
    const shortcutState = await searchPanel.evaluate(() => ({
      focused: document.activeElement?.id,
      listenVisible: !document.getElementById('listen-view').classList.contains('hidden'),
      expanded: document.getElementById('listen-content-search-toggle').getAttribute('aria-expanded'),
    }));
    check('busca no conteúdo: Ctrl+Shift+F vai para a Escuta e foca a busca', shortcutState.focused === 'traffic-search-input'
      && shortcutState.listenVisible && shortcutState.expanded === 'true', JSON.stringify(shortcutState));
    const runContentSearch = async (text, { regex = false } = {}) => {
      await searchPanel.evaluate((isRegex) => {
        const box = document.getElementById('traffic-search-regex');
        if (box.checked !== isRegex) box.click();
      }, regex);
      await searchPanel.evaluate(() => { document.getElementById('traffic-search-input').value = ''; });
      await searchPanel.type('#traffic-search-input', text);
      await delay(450); // a digitação reinicia a busca: espera a pausa e a última começar
      await searchPanel.waitForFunction(() => document.getElementById('traffic-search-results')?.getAttribute('aria-busy') === 'false', { timeout: 8000 })
        .catch(() => undefined);
      return searchPanel.evaluate(() => ({
        status: document.getElementById('traffic-search-status')?.textContent ?? '',
        isError: document.getElementById('traffic-search-status')?.classList.contains('status-error'),
        results: [...document.querySelectorAll('.traffic-search-result')].map((item) => ({
          url: item.querySelector('.traffic-search-result-url')?.textContent ?? '',
          locations: [...item.querySelectorAll('.traffic-search-hit')].map((hit) => hit.dataset.location),
          mark: item.querySelector('mark')?.textContent ?? '',
        })),
      }));
    };
    const pageSearch = await runContentSearch('pedido-e2e-pagina-7731');
    check('busca no conteúdo (motor página): acha o id que só está no body da resposta', pageSearch.results.length === 1
      && pageSearch.results[0].url.includes('kind=pagina') && JSON.stringify(pageSearch.results[0].locations) === '["responseBody"]'
      && pageSearch.results[0].mark === 'pedido-e2e-pagina-7731', JSON.stringify(pageSearch));
    await searchPanel.screenshot({ path: path.join(screenshotDir, 'busca-conteudo.png') });
    await searchPanel.click('.traffic-search-result');
    await delay(500);
    const inspector = await searchPanel.evaluate(() => ({
      url: document.querySelector('#listen-detail .listen-detail-url')?.textContent ?? '',
      highlights: CSS.highlights.get('webhuttbr-traffic-search')?.size ?? 0,
      highlighted: [...(CSS.highlights.get('webhuttbr-traffic-search') ?? [])].map((range) => range.toString()),
    }));
    check('busca no conteúdo: clicar abre no inspetor com o trecho marcado', inspector.url.includes('kind=pagina') && inspector.highlights >= 1
      && inspector.highlighted.every((text) => text === 'pedido-e2e-pagina-7731'), JSON.stringify(inspector));
    await searchPanel.screenshot({ path: path.join(screenshotDir, 'busca-conteudo-inspetor.png') });
    const cdpSearch = await runContentSearch('pedido-e2e-cdp-7731');
    check('busca no conteúdo (motor CDP): acha o id no body gravado pela Escuta completa', cdpSearch.results.length >= 1
      && cdpSearch.results.every((result) => result.url.includes('kind=cdp') && result.locations.includes('responseBody')), JSON.stringify(cdpSearch));
    const regexSearch = await runContentSearch('pedido-e2e-(pagina|cdp)-\\d+', { regex: true });
    const headerSearch = await runContentSearch('x-bug', { regex: false });
    const invalidSearch = await runContentSearch('pedido-(', { regex: true });
    check('busca no conteúdo: regex acha os dois motores; header pelo nome; regex inválida avisa',
      regexSearch.results.length >= 2 && headerSearch.results.some((result) => result.locations.includes('responseHeader'))
      && invalidSearch.isError && invalidSearch.results.length === 0,
      JSON.stringify({ regex: regexSearch.results.length, header: headerSearch.results, invalid: invalidSearch.status }));
    // Esc com a busca vazia fecha a seção e o foco volta ao botão.
    await searchPanel.evaluate(() => { document.getElementById('traffic-search-input').value = ''; });
    await searchPanel.focus('#traffic-search-input');
    await searchPanel.keyboard.press('Escape');
    await delay(200);
    const closed = await searchPanel.evaluate(() => ({
      hidden: document.getElementById('listen-content-search').classList.contains('hidden'), focused: document.activeElement?.id,
    }));
    check('busca no conteúdo: Esc fecha e devolve o foco ao botão', closed.hidden && closed.focused === 'listen-content-search-toggle', JSON.stringify(closed));
    check('busca no conteúdo: sem erros de JavaScript', searchErrors.length === 0, searchErrors.join(' | '));
    await searchPanel.close();
    await bugPage.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.trafficAssertions'));
  }

  // ── Dados brasileiros ({{cpf}}…, rótulo #) nos dois motores; menu no editor; "Gerar com IA" (indisponível e com IA falsa) ──
  {
    const isValidCpfE2e = (text) => {
      const d = String(text ?? '').replace(/\D/g, '');
      if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
      const digit = (n) => {
        let sum = 0;
        for (let i = 0; i < n; i++) sum += Number(d[i]) * (n + 1 - i);
        const rest = (sum * 10) % 11;
        return rest === 10 ? 0 : rest;
      };
      return digit(9) === Number(d[9]) && digit(10) === Number(d[10]);
    };
    const isValidCnpjE2e = (text) => {
      const c = String(text ?? '').replace(/[./-]/g, '');
      if (!/^[0-9A-Z]{12}\d{2}$/.test(c)) return false;
      const digit = (n) => {
        const weights = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
        let sum = 0;
        for (let i = 0; i < n; i++) sum += (c.charCodeAt(i) - 48) * weights[i];
        const rest = sum % 11;
        return rest < 2 ? 0 : 11 - rest;
      };
      return digit(12) === Number(c[12]) && digit(13) === Number(c[13]);
    };
    const brBody = '{"cpf":"{{cpf}}","cliente":"{{cpf.formatado#cliente}}","mesmo":"{{cpf#cliente}}","cnpj":"{{cnpj.formatado}}",'
      + '"alfa":"{{cnpj.alfanumerico}}","celular":"{{celular.formatado}}","cep":"{{cep#e}}","uf":"{{uf#e}}","pix":"{{pix}}","outro":"{{naoExiste}}"}';
    const makeBrRule = (engine) => makeRule({
      name: `dados BR ${engine}`, engine, mode: 'mock', templatesEnabled: true,
      match: { url: '/api/dados-br', matchType: 'contains', methods: [] },
      response: { headers: [{ name: 'X-Cpf', value: '{{cpf#cliente}}' }], body: { type: 'replace', content: brBody } },
    });
    const fetchBr = (page) => page.evaluate(async () => {
      const read = () => fetch('/api/dados-br').then(async (r) => ({ header: r.headers.get('x-cpf'), body: await r.json() }));
      return { first: await read(), second: await read() };
    });
    const checkBr = (engine, result) => {
      const { first, second } = result;
      check(`${engine}: {{cpf}}/{{cnpj.formatado}}/{{cnpj.alfanumerico}} com dígitos válidos, celular e Pix no formato`,
        isValidCpfE2e(first.body.cpf) && /^\d{11}$/.test(first.body.cpf) && isValidCnpjE2e(first.body.cnpj) && /\//.test(first.body.cnpj)
          && isValidCnpjE2e(first.body.alfa) && /^\(\d{2}\) 9\d{4}-\d{4}$/.test(first.body.celular)
          && /^[0-9a-f]{8}-[0-9a-f]{4}-4/.test(first.body.pix) && first.body.outro === '{{naoExiste}}',
        JSON.stringify(first));
      check(`${engine}: {{cpf#cliente}} repete o mesmo CPF no header e no body (com e sem máscara) e muda na resposta seguinte`,
        first.body.mesmo === first.body.cliente.replace(/\D/g, '') && first.header === first.body.mesmo && isValidCpfE2e(first.body.cliente)
          && second.body.mesmo !== first.body.mesmo && /^\d{8}$/.test(first.body.cep) && /^[A-Z]{2}$/.test(first.body.uf),
        JSON.stringify({ first, second }));
    };
    await setRules([makeBrRule('page')]);
    await pageB.reload();
    await delay(300);
    checkBr('page', await fetchBr(pageB));
    await setRules([makeBrRule('cdp')]);
    await delay(800);
    checkBr('cdp', await fetchBr(pageB));

    // Editor: menu "Inserir dado brasileiro" com rótulo; "Gerar com IA" sem a IA (headless não tem o modelo).
    const brEditorRule = makeRule({
      name: 'editor dados BR', mode: 'mock', match: { url: '/api/dados-br', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"cpf": ""}' } },
    });
    await setRules([brEditorRule]);
    const brPanel = await browser.newPage();
    await brPanel.setViewport({ width: 1400, height: 1000 });
    const brPanelErrors = [];
    brPanel.on('pageerror', (e) => brPanelErrors.push(e.message));
    await brPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${brEditorRule.id}`);
    await delay(500);
    await openEditorStep(brPanel, 'response');
    await brPanel.$eval('details.br-data-menu > summary', (summary) => { summary.scrollIntoView({ block: 'center' }); summary.click(); });
    await delay(150);
    await waitForCodeField(brPanel, '[data-code-field="body-replace"]');
    await brPanel.evaluate(() => {
      document.querySelector('[data-code-field="body-replace"]').webHuttBrCodeField.setCursorPosition(9);
      const label = document.querySelector('.br-data-label');
      label.value = 'cliente';
      label.dispatchEvent(new Event('input'));
    });
    await brPanel.$eval('[data-br-variable="cpf.formatado"]', (chip) => chip.scrollIntoView({ block: 'center' }));
    await brPanel.click('[data-br-variable="cpf.formatado"]');
    await delay(150);
    const brMenuState = await brPanel.evaluate(() => ({
      value: document.querySelector('[data-code-field="body-replace"]').webHuttBrCodeField.getValue(),
      chips: document.querySelectorAll('.br-data-chip').length,
      title: document.querySelector('[data-br-variable="cnpj.formatado"]')?.title ?? '',
      open: document.querySelector('details.br-data-menu').open,
    }));
    check('UI/dados BR: menu agrupado insere {{cpf.formatado#cliente}} no cursor; o título mostra um exemplo',
      brMenuState.value === '{"cpf": "{{cpf.formatado#cliente}}"}' && brMenuState.chips >= 30 && brMenuState.open
        && /\d{2}\.\d{3}\.\d{3}\/0001-\d{2}/.test(brMenuState.title),
      JSON.stringify(brMenuState));
    await delay(1600); // salvamento automático
    const savedBrBody = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].response.body);
    check('UI/dados BR: o texto inserido é salvo na regra', savedBrBody.content === '{"cpf": "{{cpf.formatado#cliente}}"}', JSON.stringify(savedBrBody));
    await brPanel.$eval('.body-generator-tools', (el) => el.scrollIntoView({ block: 'start' }));
    await brPanel.screenshot({ path: path.join(screenshotDir, 'dados-br-menu.png') });

    await brPanel.click('.ai-mock-open');
    await brPanel.waitForSelector('dialog.ai-mock-dialog[open]', { timeout: 3000 });
    await brPanel.waitForFunction(() => document.querySelector('.ai-mock-status')?.dataset.state !== 'checking', { timeout: 3000 });
    const aiUnavailable = await brPanel.evaluate(() => ({
      state: document.querySelector('.ai-mock-status').dataset.state,
      status: document.querySelector('.ai-mock-status').textContent,
      privacy: document.querySelector('.ai-mock-privacy')?.textContent ?? '',
      howToOpen: document.querySelector('.ai-mock-howto-details').open,
      generateDisabled: document.querySelector('.ai-mock-generate').disabled,
      focus: document.activeElement?.id,
      hasApi: 'LanguageModel' in globalThis,
    }));
    await brPanel.screenshot({ path: path.join(screenshotDir, 'ia-indisponivel.png') });
    check('UI/IA: sem a IA embutida, a janela diz o motivo, mostra como habilitar e desliga Gerar (nada sai da máquina)',
      ['unsupported', 'unavailable'].includes(aiUnavailable.state) && aiUnavailable.status.length > 20 && aiUnavailable.howToOpen
        && aiUnavailable.generateDisabled && aiUnavailable.privacy.includes('Nada') && aiUnavailable.focus === 'ai-mock-description',
      JSON.stringify(aiUnavailable));
    await brPanel.keyboard.press('Escape');
    await delay(200);
    const afterEscape = await brPanel.evaluate(() => ({
      open: !!document.querySelector('dialog.ai-mock-dialog'),
      focus: document.activeElement?.classList.contains('ai-mock-open'),
    }));
    check('UI/IA: Esc fecha a janela e o foco volta ao botão', !afterEscape.open && afterEscape.focus, JSON.stringify(afterEscape));
    await brPanel.close();

    // IA falsa injetada na página do painel: modelo por baixar (progresso) e resposta com CPF inválido do "modelo".
    const aiPanel = await browser.newPage();
    await aiPanel.setViewport({ width: 1400, height: 1000 });
    const aiPanelErrors = [];
    aiPanel.on('pageerror', (e) => aiPanelErrors.push(e.message));
    await aiPanel.evaluateOnNewDocument(() => {
      window.__aiCalls = [];
      globalThis.LanguageModel = {
        availability: async () => 'downloadable',
        create: async (options) => {
          window.__aiCalls.push({ create: { system: options.initialPrompts?.[0]?.role, outputs: options.expectedOutputs } });
          const monitor = { addEventListener: (_type, listener) => { window.__aiProgress = listener; } };
          options.monitor?.(monitor);
          for (const loaded of [0.25, 0.6, 1]) {
            window.__aiProgress?.({ loaded });
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
          return {
            prompt: async (input, promptOptions) => {
              window.__aiCalls.push({ prompt: input, hasConstraint: !!promptOptions?.responseConstraint });
              return '```json\n[{"id":1,"status":"pago","cliente":{"nome":"Fulano","cpf":"111.222.333-00"}},{"id":2,"status":"enviado","cliente":{"nome":"Ciclana","cpf":"000"}}]\n```';
            },
            destroy: () => window.__aiCalls.push('destroy'),
          };
        },
      };
    });
    await aiPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${brEditorRule.id}`);
    await delay(500);
    await openEditorStep(aiPanel, 'response');
    await aiPanel.$eval('.ai-mock-open', (button) => button.scrollIntoView({ block: 'center' }));
    await aiPanel.click('.ai-mock-open');
    await aiPanel.waitForSelector('dialog.ai-mock-dialog[open]', { timeout: 3000 });
    await aiPanel.waitForFunction(() => document.querySelector('.ai-mock-status')?.dataset.state === 'downloadable', { timeout: 3000 });
    await aiPanel.keyboard.type('lista de 2 pedidos com status e cliente');
    await aiPanel.click('.ai-mock-generate');
    await delay(150);
    const downloading = await aiPanel.evaluate(() => ({
      state: document.querySelector('.ai-mock-status').dataset.state,
      progressVisible: !document.querySelector('.ai-mock-progress').hidden,
      generateDisabled: document.querySelector('.ai-mock-generate').disabled,
    }));
    await aiPanel.waitForSelector('.ai-mock-accept:not([hidden])', { timeout: 5000 });
    const aiGenerated = await aiPanel.evaluate(() => ({
      preview: document.querySelector('.ai-mock-preview').textContent,
      note: document.querySelector('.ai-mock-preview-note').textContent,
      calls: window.__aiCalls,
      focus: document.activeElement?.classList.contains('ai-mock-accept'),
    }));
    check('UI/IA: modelo por baixar mostra o progresso; o clique em Gerar baixa e gera',
      downloading.state === 'downloading' && downloading.progressVisible && downloading.generateDisabled,
      JSON.stringify(downloading));
    let previewJson;
    try {
      previewJson = JSON.parse(aiGenerated.preview);
    } catch {
      previewJson = undefined;
    }
    check('UI/IA: prévia com o JSON validado (sem a cerca ```), CPF do modelo trocado por {{cpf}}, sessão destruída',
      previewJson?.length === 2 && previewJson[0].cliente.cpf === '{{cpf}}' && previewJson[0].cliente.nome === '{{nome.completo}}'
        && previewJson[1].status === 'enviado' && aiGenerated.note.includes('4') && aiGenerated.focus
        && aiGenerated.calls[0].create.system === 'system' && aiGenerated.calls[1].hasConstraint
        && aiGenerated.calls[1].prompt.includes('lista de 2 pedidos') && aiGenerated.calls.at(-1) === 'destroy',
      JSON.stringify(aiGenerated));
    await aiPanel.screenshot({ path: path.join(screenshotDir, 'ia-previa.png') });
    await aiPanel.click('.ai-mock-accept');
    await delay(200);
    const accepted = await aiPanel.evaluate(() => ({
      dialog: !!document.querySelector('dialog.ai-mock-dialog'),
      value: document.querySelector('[data-code-field="body-replace"]').webHuttBrCodeField.getValue(),
      badge: document.querySelector('.json-live-badge')?.textContent ?? '',
    }));
    check('UI/IA: "Usar este JSON" fecha a janela e põe o JSON no body (selo de JSON válido)',
      !accepted.dialog && JSON.parse(accepted.value)[1].cliente.cpf === '{{cpf}}' && accepted.badge.includes('JSON válido'),
      JSON.stringify(accepted));
    await delay(1600);
    const savedAiBody = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].response.body);
    check('UI/IA: o body gerado é salvo na regra e não há erros de JavaScript',
      savedAiBody.content.includes('{{nome.completo}}') && brPanelErrors.length === 0 && aiPanelErrors.length === 0,
      JSON.stringify({ savedAiBody, brPanelErrors, aiPanelErrors }));
    await aiPanel.close();
    await setRules([]);
  }

  // ── Mock com memória (CRUD) e limite de chamadas (429): fetch e XHR nos dois motores, reload, reset e janela ──
  {
    const crudSeed = '[{"id":1,"name":"Ana","status":"ativo"},{"id":2,"name":"Bia","status":"inativo"}]';
    const makeCrudRule = (engine, base) => makeRule({
      name: `crud ${engine}`, engine, mode: 'mock', match: { url: base, matchType: 'contains', methods: [] },
      response: { headers: [{ name: 'X-Crud', value: engine }], body: { type: 'none' } }, crud: { basePath: base, seed: crudSeed },
    });
    const pageCrud = makeCrudRule('page', '/api/crud-page/users');
    const cdpCrud = makeCrudRule('cdp', '/api/crud-cdp/users');
    const crudErrors = [];
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.crudResources'));
    await setRules([pageCrud, cdpCrud]);
    await delay(800); // reconciliação: debugger na aba nova
    const crudPage = await browser.newPage();
    crudPage.on('pageerror', (e) => crudErrors.push(e.message));
    await crudPage.goto(`${origin}/page?aba=crud`);
    await delay(300);

    const runCrudFetchFlow = (base) => crudPage.evaluate(async (b) => {
      const read = async (r) => ({ status: r.status, body: r.status === 204 ? null : await r.json(), total: r.headers.get('x-total-count'), engine: r.headers.get('x-crud') });
      const send = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).then(read);
      const list = await send(b, 'GET');
      const created = await send(b, 'POST', { name: 'Caio', status: 'ativo' });
      const one = await send(`${b}/${created.body.id}`, 'GET');
      const put = await send(`${b}/1`, 'PUT', { name: 'Ana Maria', status: 'ativo' });
      const patch = await send(`${b}/2`, 'PATCH', { status: 'ativo' });
      const removed = await send(`${b}/2`, 'DELETE');
      const missing = await send(`${b}/2`, 'GET');
      const filtered = await send(`${b}?status=ativo&_page=1&_limit=1`, 'GET');
      return { list, created, one, put, patch, removed, missing, filtered };
    }, base);
    const isCrudFetchFlowOk = (flow, engine) => flow.list.status === 200 && flow.list.body.length === 2 && flow.list.total === '2' && flow.list.engine === engine
      && flow.created.status === 201 && flow.created.body.id === 3 && flow.one.status === 200 && flow.one.body.name === 'Caio'
      && flow.put.status === 200 && flow.put.body.name === 'Ana Maria' && flow.put.body.id === 1
      && flow.patch.status === 200 && flow.patch.body.status === 'ativo' && flow.patch.body.name === 'Bia'
      && flow.removed.status === 204 && flow.missing.status === 404
      && flow.filtered.status === 200 && flow.filtered.total === '2' && flow.filtered.body.length === 1 && flow.filtered.body[0].id === 1;
    const runCrudXhrFlow = (base) => crudPage.evaluate((b) => {
      const send = (method, url, body) => new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url);
        xhr.setRequestHeader('content-type', 'application/json');
        xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
        xhr.onerror = () => resolve({ status: -1 });
        xhr.send(body === undefined ? null : JSON.stringify(body));
      });
      return (async () => {
        const created = await send('POST', b, { name: 'Xavier' });
        const list = await send('GET', b);
        const removed = await send('DELETE', `${b}/1`);
        const after = await send('GET', `${b}/1`);
        return { created: { status: created.status, body: JSON.parse(created.text) }, list: JSON.parse(list.text).map((u) => u.id), removed: removed.status, after: after.status };
      })();
    }, base);
    const isCrudXhrFlowOk = (flow) => flow.created.status === 201 && flow.created.body.id === 4 && flow.created.body.name === 'Xavier'
      && flow.list.join() === '1,3,4' && flow.removed === 204 && flow.after === 404;

    const pageFetchFlow = await runCrudFetchFlow(pageCrud.match.url);
    check('crud/page/fetch: lista, cria (201), lê, PUT, PATCH, DELETE (204), 404, filtro e paginação', isCrudFetchFlowOk(pageFetchFlow, 'page'), JSON.stringify(pageFetchFlow));
    const pageXhrFlow = await runCrudXhrFlow(pageCrud.match.url);
    check('crud/page/XHR: cria, lista, apaga e 404 depois', isCrudXhrFlowOk(pageXhrFlow), JSON.stringify(pageXhrFlow));
    const cdpFetchFlow = await runCrudFetchFlow(cdpCrud.match.url);
    check('crud/cdp/fetch: lista, cria (201), lê, PUT, PATCH, DELETE (204), 404, filtro e paginação', isCrudFetchFlowOk(cdpFetchFlow, 'cdp'), JSON.stringify(cdpFetchFlow));
    const cdpXhrFlow = await runCrudXhrFlow(cdpCrud.match.url);
    check('crud/cdp/XHR: cria, lista, apaga e 404 depois', isCrudXhrFlowOk(cdpXhrFlow), JSON.stringify(cdpXhrFlow));

    // Recarregar a página não perde os dados (ficam no service worker).
    await crudPage.reload();
    await delay(300);
    const listIds = (base) => crudPage.evaluate(async (b) => (await (await fetch(b)).json()).map((u) => u.id).join(), base);
    const afterReload = { page: await listIds(pageCrud.match.url), cdp: await listIds(cdpCrud.match.url) };
    check('crud: dados continuam depois de recarregar a página (page e cdp)', afterReload.page === '3,4' && afterReload.cdp === '3,4', JSON.stringify(afterReload));

    // Mesma regra trocando de motor: os dados são os mesmos (um só dono no service worker).
    await setRules([{ ...pageCrud, engine: 'cdp', response: { ...pageCrud.response, headers: [{ name: 'X-Crud', value: 'trocada' }] }, updatedAt: Date.now() }, cdpCrud]);
    await delay(800);
    const sameDataOtherEngine = await crudPage.evaluate(async (b) => {
      const r = await fetch(b);
      return { ids: (await r.json()).map((u) => u.id).join(), engine: r.headers.get('x-crud') };
    }, pageCrud.match.url);
    check('crud: a regra do motor página trocada para CDP enxerga os mesmos dados', sameDataOtherEngine.ids === '3,4' && sameDataOtherEngine.engine === 'trocada',
      JSON.stringify(sameDataOtherEngine));
    await setRules([pageCrud, cdpCrud]);
    await delay(500);

    // Painel: ver os dados atuais, resetar para o seed (janela própria) e a página volta ao seed.
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
    const crudPanel = await browser.newPage();
    await crudPanel.setViewport({ width: 1400, height: 1000 });
    crudPanel.on('pageerror', (e) => crudErrors.push(e.message));
    const crudNativeDialogs = [];
    crudPanel.on('dialog', (dialog) => {
      crudNativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await crudPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${pageCrud.id}`);
    await crudPanel.waitForSelector('.crud-card [data-action="crud-load"]', { timeout: 5000 });
    await openEditorStep(crudPanel, 'response');
    const crudPlacement = await crudPanel.evaluate(() => {
      const card = document.querySelector('.crud-card');
      const panel = card?.closest('[data-step-panel]');
      const modeIndex = [...(panel?.children ?? [])].findIndex((el) => el.querySelector('.mode-options'));
      return {
        step: panel?.dataset.stepPanel, afterMode: modeIndex >= 0 && [...panel.children].indexOf(card) === modeIndex + 1,
        previewNote: !!document.querySelector('.live-preview .crud-preview-note'),
      };
    });
    await crudPanel.screenshot({ path: path.join(screenshotDir, 'crud-rate-limit-layout-novo.png') });
    check('crud/layout: card na etapa Resposta logo depois do Modo; a prévia ao vivo avisa que não simula o CRUD',
      crudPlacement.step === 'response' && crudPlacement.afterMode && crudPlacement.previewNote, JSON.stringify(crudPlacement));
    await crudPanel.click('.crud-card [data-action="crud-load"]');
    await crudPanel.waitForFunction(() => document.querySelector('[data-field="crud-data"]')?.value.includes('Xavier'), { timeout: 3000 }).catch(() => undefined);
    const loadedData = await crudPanel.$eval('[data-field="crud-data"]', (el) => el.value);
    await crudPanel.$eval('.crud-card', (el) => el.scrollIntoView());
    await crudPanel.screenshot({ path: path.join(screenshotDir, 'crud-editor.png') });
    await crudPanel.click('.crud-card [data-action="crud-reset"]');
    await crudPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-action="confirm"]', { timeout: 3000 });
    const resetDialog = await crudPanel.$eval('dialog.app-dialog [data-dialog-action="confirm"]', (el) => el.className);
    await crudPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
    await crudPanel.waitForFunction(() => document.querySelector('[data-field="crud-data"]')?.value.includes('"Bia"'), { timeout: 3000 }).catch(() => undefined);
    const resetData = await crudPanel.$eval('[data-field="crud-data"]', (el) => el.value);
    const focusAfterReset = await crudPanel.evaluate(() => document.activeElement?.dataset.action);
    const afterReset = await listIds(pageCrud.match.url);
    check('crud/painel: "Ver dados atuais" mostra o que a página gravou; "Resetar para o seed" pede confirmação e volta ao seed',
      loadedData.includes('Xavier') && !loadedData.includes('"Bia"') && resetDialog.includes('btn-danger') && resetData.includes('"Bia"')
        && afterReset === '1,2' && focusAfterReset === 'crud-reset', JSON.stringify({ loadedData: loadedData.slice(0, 80), resetDialog, afterReset, focusAfterReset }));
    // Editar os dados no painel: a página enxerga na hora.
    await crudPanel.$eval('[data-field="crud-data"]', (el) => { el.value = '[{"id":7,"name":"Sete"}]'; el.dispatchEvent(new Event('input')); });
    await crudPanel.click('.crud-card [data-action="crud-save"]');
    await delay(300);
    check('crud/painel: salvar os dados editados troca o que a página recebe', await listIds(pageCrud.match.url) === '7');

    // ── Limite de chamadas: 429 com Retry-After depois de N chamadas, liberação depois da janela ──
    const pageLimited = makeRule({
      name: 'limite page', mode: 'mock', match: { url: '/api/rl-page', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"ok":true}' } },
      rateLimit: { maxRequests: 2, windowSeconds: 2, body: '{"erro":"devagar"}' },
    });
    const cdpLimited = makeRule({
      name: 'limite cdp', engine: 'cdp', match: { url: '/api/data?rl=cdp', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '1' }] } },
      rateLimit: { maxRequests: 2, windowSeconds: 2, retryAfterSeconds: 9 },
    });
    await setRules([pageLimited, cdpLimited]);
    await delay(800);
    await crudPage.reload();
    await delay(300);
    const runLimitedCalls = (url) => crudPage.evaluate(async (u) => {
      const viaFetch = async () => {
        const r = await fetch(u);
        return { status: r.status, retryAfter: r.headers.get('retry-after'), body: await r.text() };
      };
      const viaXhr = () => new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', u);
        xhr.onload = () => resolve({ status: xhr.status, retryAfter: xhr.getResponseHeader('retry-after'), body: xhr.responseText });
        xhr.onerror = () => resolve({ status: -1 });
        xhr.send();
      });
      const first = await viaFetch();
      const second = await viaXhr();
      const limitedFetch = await viaFetch();
      const limitedXhr = await viaXhr();
      await new Promise((resolve) => setTimeout(resolve, 2300));
      const freedXhr = await viaXhr();
      const freedFetch = await viaFetch();
      return { first, second, limitedFetch, limitedXhr, freedXhr, freedFetch };
    }, url);
    const pageCalls = await runLimitedCalls('/api/rl-page');
    check('rate limit/page: 2 chamadas passam (fetch e XHR), a 3ª e 4ª recebem 429 com Retry-After e body; depois da janela libera',
      pageCalls.first.status === 200 && pageCalls.second.status === 200 && pageCalls.limitedFetch.status === 429 && pageCalls.limitedXhr.status === 429
        && ['1', '2'].includes(pageCalls.limitedFetch.retryAfter) && pageCalls.limitedXhr.body === '{"erro":"devagar"}'
        && pageCalls.freedXhr.status === 200 && pageCalls.freedFetch.status === 200, JSON.stringify(pageCalls));
    const cdpCalls = await runLimitedCalls('/api/data?rl=cdp');
    const priceOf = (call) => { try { return JSON.parse(call.body).price; } catch { return undefined; } };
    check('rate limit/cdp: modify vai ao servidor até o limite; depois 429 com Retry-After configurado; libera depois da janela',
      cdpCalls.first.status === 200 && priceOf(cdpCalls.first) === 1 && priceOf(cdpCalls.second) === 1 && cdpCalls.limitedFetch.status === 429
        && cdpCalls.limitedFetch.retryAfter === '9' && cdpCalls.limitedXhr.status === 429 && cdpCalls.freedXhr.status === 200 && priceOf(cdpCalls.freedFetch) === 1,
      JSON.stringify(cdpCalls));
    await delay(1200); // log gravado em lotes
    const limitedHits = await worker.evaluate(async () => ((await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? [])
      .filter((hit) => hit.isRateLimited).map((hit) => `${hit.engine}:${hit.status}`));
    check('rate limit: os 429 do limite aparecem no Log marcados (page e cdp)',
      limitedHits.filter((h) => h === 'page:429').length === 2 && limitedHits.filter((h) => h === 'cdp:429').length === 2, JSON.stringify(limitedHits));

    // Editor: aviso claro do limite; Log com o selo "limite".
    await crudPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${pageLimited.id}`);
    await crudPanel.waitForSelector('.rate-limit-card .rate-limit-summary', { timeout: 5000 });
    await openEditorStep(crudPanel, 'advanced');
    const rateLimitStep = await crudPanel.$eval('.rate-limit-card', (el) => el.closest('[data-step-panel]')?.dataset.stepPanel);
    check('rate limit/layout: card na etapa Avançado', rateLimitStep === 'advanced', String(rateLimitStep));
    const limitSummary = await crudPanel.$eval('.rate-limit-card .rate-limit-summary', (el) => el.textContent);
    await crudPanel.$eval('.rate-limit-card', (el) => el.scrollIntoView());
    await crudPanel.screenshot({ path: path.join(screenshotDir, 'rate-limit-editor.png') });
    await crudPanel.$eval('.rate-limit-card [data-field="rate-limit-max"]', (el) => { el.value = '7'; el.dispatchEvent(new Event('input')); });
    const limitSummaryEdited = await crudPanel.$eval('.rate-limit-card .rate-limit-summary', (el) => el.textContent);
    check('rate limit/editor: aviso diz quantas chamadas, a janela e o 429, e acompanha o que é digitado',
      limitSummary.includes('2 chamadas') && limitSummary.includes('2 s') && limitSummary.includes('429') && limitSummaryEdited.includes('7 chamadas'),
      JSON.stringify({ limitSummary, limitSummaryEdited }));
    const logTab = await crudPanel.$('.app-rail .rail-item[data-view="log"]');
    if (logTab) {
      await logTab.click();
      await crudPanel.waitForSelector('.badge-rate-limit', { timeout: 3000 }).catch(() => undefined);
      const logBadges = await crudPanel.$$eval('.badge-rate-limit', (els) => els.length);
      await crudPanel.screenshot({ path: path.join(screenshotDir, 'rate-limit-log.png') });
      check('rate limit/Log: selo "limite" nas linhas de 429 do limite', logBadges === 4, String(logBadges));
    }
    check('crud e rate limit: sem janelas nativas nem erros de JavaScript', crudErrors.length === 0 && crudNativeDialogs.length === 0,
      JSON.stringify({ crudErrors, crudNativeDialogs }));
    await crudPanel.close();
    await crudPage.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.crudResources'));
  }

  // ── Escuta: contrato de JSON (referência, diferenças nos motores página e CDP) e "Gerar tipos" ──
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.trafficAssertions'));
    const contractPanel = await browser.newPage();
    await contractPanel.setViewport({ width: 1400, height: 1000 });
    const contractErrors = [];
    contractPanel.on('pageerror', (e) => contractErrors.push(e.message));
    await contractPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    const contractPage = await browser.newPage();
    await contractPage.goto(`${origin}/page?aba=contrato`);
    const contractTabId = await getTabId('aba=contrato');
    const setContractListen = (engine) => worker.evaluate((tabId, listenEngine) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: listenEngine, scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), contractTabId, engine);
    await setContractListen('page');
    await delay(400);
    await contractPage.evaluate(() => fetch('/api/contrato/1?v=1').then((r) => r.text()));
    await delay(700);
    const openContractItem = async (part) => {
      await contractPanel.bringToFront();
      await contractPanel.reload();
      await delay(700);
      // Cópia sem clipboard de verdade: guarda o texto copiado.
      await contractPanel.evaluate(() => {
        Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copiedText = text; } });
      });
      await contractPanel.evaluate((p) => {
        [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.querySelector('.listen-item-url')?.textContent.includes(p))?.click();
      }, part);
      await delay(400);
    };
    const readContractAssertions = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.trafficAssertions'))['webhutt.trafficAssertions'] ?? []);
    await openContractItem('/api/contrato/1?v=1');
    await contractPanel.click('[data-action="save-contract-reference"]');
    await delay(700);
    const [reference] = await readContractAssertions();
    const referenceCheck = reference?.checks?.[0];
    check('contrato: "Salvar como referência" cria a asserção da rota com ids generalizados e o formato (sem valores)',
      reference?.name === 'GET /api/contrato/:id' && reference.match.matchType === 'regex' && reference.match.methods.join() === 'GET'
        && referenceCheck?.type === 'jsonShape' && referenceCheck.sampleCount === 1 && referenceCheck.urlPattern === `${origin}/api/contrato/:id`
        && referenceCheck.shape.fields.map((f) => f.name).join() === 'id,name,email,createdAt,tags,address,x-trace'
        && !JSON.stringify(referenceCheck.shape).includes('Recife'),
      JSON.stringify(reference));
    const contractEditor = await contractPanel.evaluate(() => ({
      isOpen: !document.querySelector('#listen-assertions')?.classList.contains('hidden'),
      summary: document.querySelector('#listen-assertions .contract-check-summary')?.textContent,
      passes: document.querySelectorAll('.listen-assertions-card .listen-assertion-check-result.is-pass').length,
    }));
    check('contrato: a referência abre no editor de asserções com o resumo e a própria resposta passa',
      contractEditor.isOpen && contractEditor.summary === 'Formato do JSON: 8 campo(s), 1 amostra(s)' && contractEditor.passes === 1,
      JSON.stringify(contractEditor));

    // Gerar tipos pelo teclado: TypeScript, nome editável, Zod, JSON Schema, Copiar e Esc devolve o foco.
    await contractPanel.focus('[data-action="generate-types"]');
    await contractPanel.keyboard.press('Enter');
    await delay(300);
    const readTypesDialog = () => contractPanel.evaluate(() => ({
      isOpen: !!document.querySelector('dialog.json-types-dialog[open]'),
      name: document.querySelector('dialog.json-types-dialog [data-field="type-name"]')?.value,
      focused: document.activeElement?.getAttribute('data-field') ?? document.activeElement?.getAttribute('data-language'),
      output: document.querySelector('dialog.json-types-dialog [data-field="generated-types"]')?.textContent ?? '',
      checked: document.querySelector('dialog.json-types-dialog [role="radio"][aria-checked="true"]')?.dataset.language,
      source: document.querySelector('dialog.json-types-dialog .json-types-source')?.textContent,
    }));
    const tsDialog = await readTypesDialog();
    check('tipos: janela abre com o nome sugerido da rota e interfaces TypeScript (data ISO comentada, chave com aspas)',
      tsDialog.isOpen && tsDialog.name === 'Contrato' && tsDialog.focused === 'type-name' && tsDialog.checked === 'typescript'
        && tsDialog.output.startsWith('export interface Contrato {') && tsDialog.output.includes('  /** ISO 8601 date-time */\n  createdAt: string;')
        && tsDialog.output.includes('  address: ContratoAddress;') && tsDialog.output.includes('  "x-trace": string;')
        && tsDialog.source.includes('1 amostras'),
      JSON.stringify(tsDialog));
    await contractPanel.click('dialog.json-types-dialog [data-field="type-name"]', { clickCount: 3 });
    await contractPanel.type('dialog.json-types-dialog [data-field="type-name"]', 'Pessoa');
    await contractPanel.click('dialog.json-types-dialog [data-language="zod"]');
    const zodDialog = await readTypesDialog();
    await delay(250); // transição do .segmented
    await contractPanel.screenshot({ path: path.join(screenshotDir, 'contrato-gerar-tipos.png') });
    await contractPanel.keyboard.press('ArrowRight');
    const schemaDialog = await readTypesDialog();
    await contractPanel.click('dialog.json-types-dialog [data-action="copy-types"]');
    await delay(200);
    const copiedTypes = await contractPanel.evaluate(() => window.__copiedText ?? '');
    let schema = {};
    try {
      schema = JSON.parse(schemaDialog.output);
    } catch {
      // checado abaixo
    }
    check('tipos: nome editável, Zod e JSON Schema (setas trocam a aba) e Copiar',
      zodDialog.output.includes('export const PessoaSchema = z.object({') && zodDialog.output.includes('createdAt: z.string().datetime({ offset: true }),')
        && schemaDialog.checked === 'jsonSchema' && schemaDialog.focused === 'jsonSchema' && schema.title === 'Pessoa'
        && schema.properties?.createdAt?.format === 'date-time' && copiedTypes === schemaDialog.output,
      JSON.stringify({ zod: zodDialog.output.slice(0, 120), schema: schemaDialog.output.slice(0, 120), copied: copiedTypes.length }));
    await contractPanel.keyboard.press('Escape');
    await delay(200);
    const afterTypesClose = await readTypesDialog();
    const focusAfterClose = await contractPanel.evaluate(() => document.activeElement?.getAttribute('data-action'));
    check('tipos: Esc fecha a janela e o foco volta ao botão', !afterTypesClose.isOpen && focusAfterClose === 'generate-types', focusAfterClose);

    // Motor página: o servidor muda o formato → ✕ de contrato com a tabela de diferenças.
    await contractPage.evaluate(() => fetch('/api/contrato/2?v=2').then((r) => r.text()));
    await delay(900);
    const contractBadge = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), contractTabId);
    check('contrato: badge do ícone mostra ✕ quando o formato muda', contractBadge === '✕1', contractBadge);
    await openContractItem('/api/contrato/2?v=2');
    const readDiffs = () => contractPanel.evaluate(() => ({
      listBadge: document.querySelector('#listen-list .listen-item.is-selected .listen-assertion-badge')?.textContent ?? null,
      reason: document.querySelector('.listen-assertions-card .listen-assertion-check-result.is-fail')?.textContent ?? '',
      rows: [...document.querySelectorAll('.listen-assertions-card .contract-diff-table tbody tr')]
        .map((row) => [...row.cells].map((cell) => cell.textContent).join('|')),
    }));
    const pageDiffs = await readDiffs();
    const expectedRows = ['id|tipo mudou|number|string', 'name|sumiu|string|—', 'email|null inesperado|string|null', 'novo|campo novo|—|boolean'];
    check('contrato/página: selo ✕ na lista e inspetor com campo que sumiu, tipo trocado, null e campo novo (campo / esperado / obtido)',
      pageDiffs.rows.join(';') === expectedRows.join(';') && pageDiffs.reason.includes('4 diferença(s) no formato') && pageDiffs.listBadge === '✕ 1',
      JSON.stringify(pageDiffs));
    await contractPanel.screenshot({ path: path.join(screenshotDir, 'contrato-diferencas.png') });

    // Motor CDP (Completo): a mesma referência confere a resposta gravada pelo depurador.
    await setContractListen('cdp');
    await delay(900);
    await contractPage.evaluate(() => fetch('/api/contrato/3?v=2').then((r) => r.text()));
    await delay(1200);
    await openContractItem('/api/contrato/3?v=2');
    const cdpDiffs = await readDiffs();
    const cdpBadge = await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), contractTabId);
    check('contrato/CDP: resposta gravada pelo motor Completo também é comparada (tabela e badge)',
      cdpDiffs.rows.join(';') === expectedRows.join(';') && cdpBadge === '✕2', JSON.stringify({ cdpDiffs, cdpBadge }));
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));

    // Salvar a resposta nova também como amostra: combina (opcional/união) e a diferença some.
    await contractPanel.click('[data-action="save-contract-reference"]');
    await delay(900);
    const mergedList = await readContractAssertions();
    const mergedFields = Object.fromEntries((mergedList[0]?.checks?.[0]?.shape?.fields ?? []).map((f) => [f.name, `${f.optional ? '?' : ''}${f.shape.types.join('|')}`]));
    const afterMerge = await readDiffs();
    check('contrato: salvar outra amostra combina (2 amostras, opcionais e uniões) e a resposta passa a conferir',
      mergedList.length === 1 && mergedList[0].checks[0].sampleCount === 2 && mergedFields.id === 'string|number'
        && mergedFields.name === '?string' && mergedFields.email === 'string|null' && mergedFields.novo === '?boolean' && afterMerge.rows.length === 0,
      JSON.stringify({ mergedFields, afterMerge }));

    // Corrida: nome digitado no editor (salvamento automático pendente) e amostra combinada logo em seguida.
    await contractPanel.evaluate(() => {
      const toggle = document.querySelector('#listen-assertions-toggle');
      if (document.querySelector('#listen-assertions')?.classList.contains('hidden')) toggle?.click();
    });
    await delay(200);
    await contractPanel.click('#listen-assertions .listen-assertion-item');
    await delay(200);
    await contractPanel.click('#listen-assertions .assertion-name', { clickCount: 3 });
    await contractPanel.type('#listen-assertions .assertion-name', 'contrato renomeado');
    await contractPanel.click('[data-action="save-contract-reference"]');
    await delay(1500);
    const [afterRace] = await readContractAssertions();
    const raceEditor = await contractPanel.evaluate(() => document.querySelector('#listen-assertions .assertion-name')?.value);
    check('contrato: salvamento automático do editor não apaga a amostra combinada (nome editado e 3 amostras)',
      afterRace?.name === 'contrato renomeado' && afterRace.checks[0].sampleCount === 3 && raceEditor === 'contrato renomeado',
      JSON.stringify({ name: afterRace?.name, samples: afterRace?.checks[0].sampleCount, raceEditor }));
    check('contrato e tipos/painel: sem erros de JavaScript', contractErrors.length === 0, contractErrors.join(' | '));
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.trafficAssertions'));
    await contractPage.close();
    await contractPanel.close();
  }

  // ── Personas: salvar cookie HttpOnly + localStorage + sessionStorage, mudar tudo e entrar de novo pelo popup ──
  {
    const personaPage = await browser.newPage();
    const personaPageErrors = [];
    personaPage.on('pageerror', (e) => personaPageErrors.push(e.message));
    await personaPage.goto(`${origin}/persona-page`);
    const personaTabId = await getTabId('/persona-page');
    await personaPage.evaluate(async () => {
      await fetch('/persona/login?user=admin');
      localStorage.setItem('cart', 'cheio');
      sessionStorage.setItem('step', '3');
    });
    const personaPanel = await browser.newPage();
    await personaPanel.setViewport({ width: 1400, height: 900 });
    const personaPanelErrors = [];
    personaPanel.on('pageerror', (e) => personaPanelErrors.push(e.message));
    await personaPanel.goto(`chrome-extension://${extensionId}/panel.html?view=personas`);
    await personaPanel.waitForSelector('#personas-view:not(.hidden)', { timeout: 3000 });
    const hasCookiesBefore = await hasOptionalPermission('cookies');
    const isPersonaNoticeShown = await personaPanel.$('.permission-notice[data-permission="cookies"]') !== null;
    check('personas: "cookies" é opcional e a aba Personas mostra o aviso com "Permitir"', !hasCookiesBefore && isPersonaNoticeShown,
      JSON.stringify({ hasCookiesBefore, isPersonaNoticeShown }));
    await personaPanel.click('.permission-notice[data-permission="cookies"] .permission-notice-allow');
    await personaPanel.waitForSelector('#persona-save:not([disabled])', { timeout: 3000 }).catch(() => undefined);
    check('personas: "Permitir" concede a permissão cookies', await hasOptionalPermission('cookies'));
    await personaPanel.select('#persona-tab-select', String(personaTabId));
    await personaPanel.click('#persona-save');
    await personaPanel.waitForSelector('dialog.app-dialog [data-dialog-field="value"]', { timeout: 3000 });
    await personaPanel.type('dialog.app-dialog [data-dialog-field="value"]', 'admin');
    await personaPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
    await delay(600);
    const readPersonas = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.personas'))['webhutt.personas'] ?? []);
    const [savedPersona] = await readPersonas();
    const sidCookie = savedPersona?.cookies.find((cookie) => cookie.name === 'sid');
    check('personas: salvou o cookie HttpOnly, o localStorage e o sessionStorage da aba',
      savedPersona?.name === 'admin' && savedPersona.origin === origin && sidCookie?.value === 'admin' && sidCookie.httpOnly === true
      && savedPersona.cookies.some((cookie) => cookie.name === 'theme' && cookie.value === 'dark')
      && savedPersona.localStorage.some((entry) => entry.key === 'cart' && entry.value === 'cheio')
      && savedPersona.sessionStorage.some((entry) => entry.key === 'step' && entry.value === '3'),
      JSON.stringify(savedPersona));
    const personaListed = await personaPanel.$eval(`[data-persona-id="${savedPersona?.id}"] .persona-item-name`, (el) => el.textContent).catch(() => '');
    check('personas: a persona aparece na lista do painel com "Entrar" ligado', personaListed === 'admin'
      && await personaPanel.$(`[data-persona-id="${savedPersona?.id}"] [data-action="enter"]:not([disabled])`) !== null, personaListed);
    await personaPanel.screenshot({ path: path.join(screenshotDir, 'personas-painel.png') });

    // Exportar pede confirmação (leva sessões e tokens); cancelar não baixa nada.
    await personaPanel.click('#persona-export');
    await personaPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    const exportWarning = await personaPanel.$eval('.app-dialog-message', (el) => el.textContent);
    await personaPanel.click('dialog.app-dialog [data-dialog-action="cancel"]');
    check('personas: exportar avisa que o arquivo leva sessões e tokens', /tokens/.test(exportWarning) && /LGPD/.test(exportWarning), exportWarning);

    // Muda tudo: outro usuário, carrinho vazio, sem passo e um cookie a mais.
    await personaPage.evaluate(async () => {
      await fetch('/persona/login?user=cliente');
      localStorage.setItem('cart', 'vazio');
      localStorage.setItem('extra', 'sobrou');
      sessionStorage.removeItem('step');
      document.cookie = 'extra=1; path=/';
    });
    const changed = await personaPage.evaluate(async () => (await (await fetch('/api/echo')).json()).cookie);
    check('personas: estado mudou antes de restaurar', /sid=cliente/.test(changed) && /extra=1/.test(changed), changed);

    // Popup: sem a seção Personas; o atalho abre (reaproveita) o painel na tela Personas já na aba atual.
    const personaPopup = await browser.newPage();
    const personaPopupErrors = [];
    personaPopup.on('pageerror', (e) => personaPopupErrors.push(e.message));
    await personaPopup.setViewport({ width: 376, height: 900 });
    await personaPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await personaPage.bringToFront();
    await personaPopup.reload();
    await personaPopup.waitForSelector('#open-personas', { timeout: 3000 });
    const personaPopupState = await personaPopup.evaluate(() => ({
      section: !!document.querySelector('#personas-section, .popup-persona-item, #persona-save-current'),
      shortcut: document.getElementById('open-personas').textContent.trim(),
    }));
    check('popup simples: sem a seção "Personas deste site"; atalho "Personas" no lugar',
      !personaPopupState.section && personaPopupState.shortcut === 'Personas', JSON.stringify(personaPopupState));
    // Outra aba escolhida no painel antes: o atalho precisa trocar para a aba do popup.
    await personaPanel.evaluate(() => {
      const select = document.getElementById('persona-tab-select');
      const other = [...select.options].find((option) => option.value !== select.value);
      if (other) { select.value = other.value; select.dispatchEvent(new Event('change')); }
    });
    await personaPopup.evaluate(() => document.getElementById('open-personas').click());
    await delay(800);
    const personaShortcut = await personaPanel.evaluate(() => ({
      view: document.querySelector('.app-rail .rail-item[aria-current="page"]')?.dataset.view,
      selected: document.getElementById('persona-tab-select')?.value,
      firstOrigin: document.querySelector('.persona-origin-title')?.textContent.trim(),
      enterTitle: document.querySelector('.persona-item [data-action="enter"]')?.title ?? '',
    }));
    check('popup simples: atalho "Personas" reaproveita o painel aberto, na tela Personas, com a aba atual e o site dela no topo',
      personaShortcut.view === 'personas' && personaShortcut.selected === String(personaTabId) && personaShortcut.firstOrigin === origin,
      JSON.stringify({ personaShortcut, personaTabId }));
    await personaPanel.bringToFront();
    await personaPanel.click(`[data-persona-id="${savedPersona?.id}"] [data-action="enter"]`);
    await personaPanel.waitForSelector('dialog.app-dialog[open]', { timeout: 3000 });
    const enterDialogTitle = await personaPanel.$eval('.app-dialog-title', (el) => el.textContent);
    const reloaded = personaPage.waitForNavigation({ timeout: 5000 }).then(() => true).catch(() => false);
    await personaPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
    const didReload = await reloaded;
    await delay(300);
    const restored = await personaPage.evaluate(async () => ({
      cart: localStorage.getItem('cart'), extra: localStorage.getItem('extra'), step: sessionStorage.getItem('step'),
      cookie: (await (await fetch('/api/echo')).json()).cookie,
    }));
    check('personas: entrar pede confirmação, limpa o estado atual, aplica o salvo (HttpOnly incluso) e recarrega a aba',
      /admin/.test(enterDialogTitle) && didReload && restored.cart === 'cheio' && restored.extra === null && restored.step === '3'
      && /sid=admin/.test(restored.cookie) && /theme=dark/.test(restored.cookie) && !/extra=1/.test(restored.cookie) && !/sid=cliente/.test(restored.cookie),
      JSON.stringify({ enterDialogTitle, didReload, restored }));
    check('personas: sem erros de JavaScript no painel, no popup e na página',
      personaPanelErrors.length === 0 && personaPopupErrors.length === 0 && personaPageErrors.length === 0,
      JSON.stringify({ personaPanelErrors, personaPopupErrors, personaPageErrors }));
    await personaPopup.close().catch(() => undefined);
    await personaPanel.close();
    await personaPage.close();
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.personas'));
  }

  // ── Feature flags: Escuta lê LaunchDarkly (busca + streaming SSE) e Unleash; forçar chega à página nos dois motores ──
  {
    await setRules([]);
    const ffPanel = await browser.newPage();
    await ffPanel.setViewport({ width: 1400, height: 1000 });
    const ffPanelErrors = [];
    ffPanel.on('pageerror', (e) => ffPanelErrors.push(e.message));
    await ffPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await ffPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => resolve();
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies'], 'readwrite');
        tx.objectStore('exchanges').clear();
        tx.objectStore('bodies').clear();
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    const ffPage = await browser.newPage();
    const ffPageErrors = [];
    ffPage.on('pageerror', (e) => ffPageErrors.push(e.message));
    await ffPage.goto(`${origin}/ff-page`);
    const ffTabId = await getTabId('/ff-page');
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), ffTabId);
    await delay(400);
    const readFlagsOnPage = async () => {
      await ffPage.waitForFunction(() => document.title === 'pronto', { timeout: 5000 }).catch(() => undefined);
      return ffPage.evaluate(() => ({
        ld: JSON.parse(document.getElementById('ld').textContent || '{}'),
        un: JSON.parse(document.getElementById('un').textContent || '{}'),
        stream: document.getElementById('ld-stream').textContent,
      }));
    };
    await ffPage.reload();
    const original = await readFlagsOnPage();
    check('flags: página de teste lê os SDKs sem regra (valores do servidor)', original.ld.checkout === false && original.ld.banner === 'Bem-vindo'
      && original.un.newUi === true && original.un.dark === false, JSON.stringify(original));
    await delay(1500); // o streaming SSE manda o `put` e a escuta grava a conexão

    await ffPanel.bringToFront();
    await ffPanel.click('#listen-feature-flags-toggle');
    await ffPanel.waitForSelector('.feature-flag-source[data-source-id^="unleashFrontend:"]', { timeout: 5000 }).catch(() => undefined);
    const listed = await ffPanel.evaluate(() => [...document.querySelectorAll('.feature-flag-source')].map((card) => ({
      id: card.dataset.sourceId,
      flags: Object.fromEntries([...card.querySelectorAll('tr[data-flag-key]')].map((row) => [row.dataset.flagKey, row.querySelector('.feature-flag-seen').textContent])),
      switches: card.querySelectorAll('input[role="switch"]').length,
    })));
    const ldCard = listed.find((card) => card.id?.startsWith('launchDarkly:'));
    const unleashCard = listed.find((card) => card.id?.startsWith('unleashFrontend:'));
    const isFlagsToggleExpanded = await ffPanel.$('#listen-feature-flags-toggle[aria-expanded="true"]') !== null;
    check('flags/UI: lista as flags do LaunchDarkly e do Unleash vistas no tráfego, com o valor atual',
      ldCard?.flags['new-checkout'] === 'false' && ldCard.flags['banner.text'] === 'Bem-vindo' && unleashCard?.flags['new-ui'] === 'true'
      && isFlagsToggleExpanded, JSON.stringify(listed));

    const ldSelector = '.feature-flag-source[data-source-id^="launchDarkly:"]';
    const unleashSelector = '.feature-flag-source[data-source-id^="unleashFrontend:"]';
    const readRules = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    // Motor página: switch do booleano, flag nova pelo "Forçar flag".
    await ffPanel.click(`${ldSelector} tr[data-flag-key="new-checkout"] .switch`);
    await delay(300);
    await ffPanel.click(`${unleashSelector} tr[data-flag-key="new-ui"] .switch`);
    await delay(300);
    await ffPanel.type(`${unleashSelector} .feature-flag-add input:first-child`, 'dark-mode');
    await ffPanel.click(`${unleashSelector} .feature-flag-add button[type="submit"]`);
    await delay(400);
    const pageRules = await readRules();
    const groups = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'] ?? []);
    check('flags: forçar cria regras de JSON Patch no grupo "Feature flags" (busca no motor escolhido, streaming no motor página)',
      groups.some((group) => group.id === 'webhutt-feature-flags' && group.enabled)
      && pageRules.length === 3 && pageRules.every((rule) => rule.groupId === 'webhutt-feature-flags' && rule.engine === 'page')
      && pageRules.some((rule) => rule.mode === 'stream' && rule.stream?.protocol === 'sse' && rule.stream.incoming?.type === 'jsonPatch')
      && pageRules.filter((rule) => rule.mode === 'modify').every((rule) => rule.response.body.type === 'jsonPatch'),
      JSON.stringify(pageRules.map((rule) => ({ name: rule.name, engine: rule.engine, mode: rule.mode, url: rule.match.url }))));
    const forcedBadges = await ffPanel.$$eval('.feature-flag-table tr.is-forced', (rows) => rows.map((row) => row.dataset.flagKey));
    check('flags/UI: as forçadas ficam marcadas (e a que não veio aparece na lista)',
      ['new-checkout', 'new-ui', 'dark-mode'].every((key) => forcedBadges.includes(key)), JSON.stringify(forcedBadges));
    await ffPanel.screenshot({ path: path.join(screenshotDir, 'feature-flags-painel.png') });
    await ffPage.reload();
    const forcedPage = await readFlagsOnPage();
    await ffPage.waitForFunction(() => document.getElementById('ld-stream').textContent !== '', { timeout: 4000 }).catch(() => undefined);
    const streamValue = await ffPage.$eval('#ld-stream', (el) => el.textContent);
    check('flags/página: valores forçados chegam ao SDK (LaunchDarkly e Unleash, inclusive a flag que o servidor não mandou)',
      forcedPage.ld.checkout === true && forcedPage.ld.banner === 'Bem-vindo' && forcedPage.un.newUi === false && forcedPage.un.dark === true,
      JSON.stringify(forcedPage));
    check('flags/página: o streaming SSE do LaunchDarkly (`put`) também chega forçado', streamValue === 'true', streamValue);

    // Motor CDP: troca o motor e altera as flags; as regras de busca passam para o CDP.
    await ffPanel.click('.feature-flag-engine button:last-child');
    await ffPanel.waitForSelector(`${ldSelector} tr[data-flag-key="banner.text"] input.feature-flag-value-input`, { timeout: 3000 });
    await ffPanel.click(`${ldSelector} tr[data-flag-key="banner.text"] input.feature-flag-value-input`, { clickCount: 3 });
    await ffPanel.type(`${ldSelector} tr[data-flag-key="banner.text"] input.feature-flag-value-input`, 'Promo CDP');
    await ffPanel.keyboard.press('Enter');
    await delay(400);
    await ffPanel.click(`${unleashSelector} tr[data-flag-key="new-ui"] [data-focus-key$="|reset"]`);
    await delay(400);
    const cdpRules = await readRules();
    const fetchRules = cdpRules.filter((rule) => rule.mode === 'modify');
    check('flags: com o motor CDP escolhido, as regras de busca passam para o CDP', fetchRules.length === 2 && fetchRules.every((rule) => rule.engine === 'cdp'),
      JSON.stringify(fetchRules.map((rule) => ({ engine: rule.engine, ops: rule.response.body.operations?.length }))));
    await delay(800);
    await ffPage.reload();
    const cdpPage = await readFlagsOnPage();
    check('flags/CDP: valores forçados chegam à página pelo motor CDP (e a flag que voltou ao original segue o servidor)',
      cdpPage.ld.checkout === true && cdpPage.ld.banner === 'Promo CDP' && cdpPage.un.newUi === true && cdpPage.un.dark === true,
      JSON.stringify(cdpPage));
    check('flags: sem erros de JavaScript no painel e na página', ffPanelErrors.length === 0 && ffPageErrors.length === 0,
      JSON.stringify({ ffPanelErrors, ffPageErrors }));
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.featureFlagSources']));
    await ffPage.close();
    await ffPanel.close();
    await delay(300);
  }

  // ── Layout novo: barra lateral de ícones, editor em etapas, prévia ao vivo fixa, Modo em uma linha e barra de status ──
  {
    const layoutRule = makeRule({
      name: 'layout novo', mode: 'mock', match: { url: `${origin}/api/data`, matchType: 'contains', methods: ['GET'] },
      curl: { url: `${origin}/api/data`, method: 'GET', headers: [] },
      response: { status: 201, headers: [], body: { type: 'replace', content: '{"user": {"name": "Bia"}, "price": 10}' } },
    });
    await setRules([layoutRule]);
    const layoutPanel = await browser.newPage();
    await layoutPanel.setViewport({ width: 1400, height: 900 });
    const layoutErrors = [];
    layoutPanel.on('pageerror', (e) => layoutErrors.push(e.message));
    await layoutPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${layoutRule.id}`);
    await layoutPanel.waitForSelector('.rule-editor .live-preview', { timeout: 3000 }).catch(() => undefined);
    const readLayout = () => layoutPanel.evaluate(() => {
      const box = (selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), width: Math.round(rect.width) } : null;
      };
      const rail = box('.app-rail');
      const railItems = [...document.querySelectorAll('.app-rail .rail-item:not(.hidden)')];
      const footer = document.querySelector('.status-bar');
      const version = footer?.querySelector('.made-by-version');
      const credit = footer?.querySelector('.made-by');
      const versionRect = version?.getBoundingClientRect();
      const creditRect = credit?.getBoundingClientRect();
      return {
        railWidth: rail?.width, railLeft: rail?.left,
        railViews: railItems.map((item) => item.dataset.view).join(','),
        railCurrent: document.querySelector('.app-rail [aria-current="page"]')?.dataset.view,
        topTabs: document.querySelectorAll('.topbar [role="tab"], .view-tabs').length,
        searchInTopbar: !!document.querySelector('.topbar #rule-search'),
        steps: [...document.querySelectorAll('.editor-steps [data-step]')].map((tab) => tab.textContent.trim()).join('|'),
        visiblePanels: [...document.querySelectorAll('.editor-step-panel')].filter((panel) => !panel.hidden).map((panel) => panel.dataset.stepPanel),
        dots: [...document.querySelectorAll('.editor-steps [data-step]')].filter((tab) => tab.querySelector('.editor-step-dot')).map((tab) => tab.dataset.step),
        headActions: [...document.querySelectorAll('.editor-head .editor-actions .btn')].map((button) => button.getAttribute('aria-label') || button.textContent.trim()),
        stickyFooterActions: document.querySelectorAll('#editor-container .sticky-actions').length,
        form: box('.editor-form'), preview: box('.live-preview'), head: box('.editor-head'),
        previewPosition: getComputedStyle(document.querySelector('.live-preview')).position,
        previewHasSend: !!document.querySelector('.live-preview .pm-send[data-shortcut="send"]'),
        modeRows: new Set([...document.querySelectorAll('.editor-mode .mode-option')].map((b) => Math.round(b.getBoundingClientRect().top))).size,
        modeColumns: new Set([...document.querySelectorAll('.editor-mode .mode-option')].map((b) => Math.round(b.getBoundingClientRect().left))).size,
        modeHeight: Math.round(document.querySelector('.editor-mode .mode-options')?.getBoundingClientRect().height ?? 0),
        modeDescriptionsInText: [...document.querySelectorAll('.editor-mode .mode-option')].some((b) => b.textContent.includes(b.title)),
        modeTitles: [...document.querySelectorAll('.editor-mode .mode-option')].every((b) => b.title.length > 0),
        modeHelpLines: document.querySelectorAll('.editor-mode > .help').length,
        activeModeBorder: getComputedStyle(document.querySelector('.editor-mode .mode-option.active')).borderTopColor,
        activeModeBackground: getComputedStyle(document.querySelector('.editor-mode .mode-option.active')).backgroundColor,
        selectedBackground: (() => {
          const probe = document.createElement('div');
          probe.style.background = 'var(--bg-selected)';
          document.body.append(probe);
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        })(),
        statusItems: [...(footer?.querySelectorAll('.status-bar-item') ?? [])].map((item) => item.textContent.trim()),
        footerAtBottom: footer ? Math.round(footer.getBoundingClientRect().bottom) === window.innerHeight : false,
        version: version?.textContent, credit: credit?.textContent, creditHref: credit?.getAttribute('href'),
        coffee: footer?.querySelector('.buy-coffee')?.textContent,
        // Crédito "ao lado da versão": mesma linha, a versão logo à direita do crédito (nada entre os dois).
        creditBesideVersion: !!(versionRect && creditRect && versionRect.left >= creditRect.right
          && Math.abs((versionRect.top + versionRect.bottom) / 2 - (creditRect.top + creditRect.bottom) / 2) < 4 && versionRect.left - creditRect.right < 24),
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    const wide = await readLayout();
    await layoutPanel.screenshot({ path: path.join(screenshotDir, 'layout-novo-1400.png') });
    check('layout: barra lateral de ícones (76 px) com as áreas, Regras marcada e sem abas no topo; busca no topo',
      wide.railWidth === 76 && wide.railLeft === 0 && wide.railViews === 'rules,listen,collections,recordings,library,sessions,personas,log,timeTravel,proxy,routines,pageTests,chaos,settings,help'
        && wide.railCurrent === 'rules' && wide.topTabs === 0 && wide.searchInTopbar, JSON.stringify(wide));
    check('layout: editor em 5 etapas, só a Resposta aberta, ponto nas etapas configuradas e ações no cabeçalho (sem rodapé fixo)',
      wide.steps === 'Quando|Requisição|Resposta|Sequência|Avançado' && wide.visiblePanels.join() === 'response'
        && wide.dots.join() === 'when,response' && wide.stickyFooterActions === 0
        && ['Salvar', 'Histórico', 'Duplicar', 'Comparar', 'Excluir'].every((label) => wide.headActions.some((action) => action.includes(label))),
      JSON.stringify(wide));
    check('layout: prévia ao vivo fixa (sticky) à direita do formulário, com o Enviar',
      wide.previewPosition === 'sticky' && wide.previewHasSend && wide.preview.left >= wide.form.right
        && Math.abs(wide.preview.top - wide.form.top) < 4, JSON.stringify({ form: wide.form, preview: wide.preview }));
    check('layout: Modo em uma linha (4 opções lado a lado, só o título; descrição no tooltip e uma frase abaixo), escolhido com fundo selecionado e borda laranja',
      wide.modeRows === 1 && wide.modeColumns === 4 && wide.modeHeight <= 44 && !wide.modeDescriptionsInText && wide.modeTitles
        && wide.modeHelpLines === 1 && wide.activeModeBorder === 'rgb(249, 115, 22)' && wide.activeModeBackground === wide.selectedBackground,
      JSON.stringify(wide));
    check('layout: barra de status no rodapé com regras ativas, CDP e respostas alteradas; crédito "com ♥ de Starley - Mestre Jedi" ao lado da versão',
      wide.footerAtBottom && wide.statusItems.some((item) => item.includes('regra(s) ativa(s)')) && wide.statusItems.some((item) => item.startsWith('CDP'))
        && wide.statusItems.some((item) => item.includes('resposta(s) alterada(s)'))
        && wide.version === `v${(await worker.evaluate(() => chrome.runtime.getManifest().version))}` && wide.credit?.includes('com ♥ de Starley - Mestre Jedi')
        && wide.creditHref === 'https://github.com/StarleyDev' && wide.coffee === '☕ Um café?' && wide.creditBesideVersion && !wide.pageOverflow,
      JSON.stringify(wide));

    // Trocar de etapa não redesenha: o que foi digitado continua; a prévia segue visível em todas.
    const previewVisibleByStep = {};
    for (const step of ['when', 'request', 'response', 'sequence', 'advanced']) {
      await openEditorStep(layoutPanel, step);
      previewVisibleByStep[step] = await layoutPanel.evaluate(() => ({
        panel: document.querySelector('.editor-step-panel:not([hidden])')?.dataset.stepPanel,
        preview: !!document.querySelector('.live-preview')?.getClientRects().length,
      }));
      await layoutPanel.screenshot({ path: path.join(screenshotDir, `layout-novo-etapa-${step}.png`) });
    }
    check('layout: cada etapa mostra o próprio conteúdo (padrão em Quando, URL em Requisição, breakpoint em Avançado) com a prévia ao lado',
      Object.entries(previewVisibleByStep).every(([step, state]) => state.panel === step && state.preview)
        && await layoutPanel.evaluate(() => !!document.querySelector('[data-step-panel="when"] .pm-intercept')
          && !!document.querySelector('[data-step-panel="request"] .pm-url')
          && !!document.querySelector('[data-step-panel="advanced"] .breakpoint-rule-card')
          && !!document.querySelector('[data-step-panel="advanced"] .cookies-ua-card')),
      JSON.stringify(previewVisibleByStep));

    // Prévia ao vivo: Enviar mostra o antes × depois e ele muda sozinho ao digitar no body (sem salvar nem redesenhar o formulário).
    await openEditorStep(layoutPanel, 'response');
    await layoutPanel.click('.live-preview .pm-send');
    await layoutPanel.waitForSelector('.live-preview .rule-preview pre.diff', { timeout: 5000 }).catch(() => undefined);
    const readPreviewDiff = () => layoutPanel.$$eval('.live-preview .rule-preview pre.diff > div', (lines) => lines.map((line) => `${line.className}|${line.textContent}`));
    const diffBefore = await readPreviewDiff();
    await setCodeFieldValue(layoutPanel, '[data-step-panel="response"] [data-code-field="body-replace"]', '{"user": {"name": "Caio"}, "price": 10}');
    await delay(500);
    const diffAfter = await readPreviewDiff();
    const focusAfterLiveUpdate = await layoutPanel.evaluate(() => (document.activeElement?.classList.contains('cm-content') ? 'EDITOR' : document.activeElement?.tagName));
    check('layout: prévia ao vivo atualiza o antes × depois a cada alteração, sem tirar o foco do campo',
      diffBefore.some((line) => line.startsWith('diff-added') && line.includes('Bia'))
        && diffAfter.some((line) => line.startsWith('diff-added') && line.includes('Caio')) && focusAfterLiveUpdate === 'EDITOR',
      JSON.stringify({ diffBefore, diffAfter, focusAfterLiveUpdate }));

    // 1100 px: tudo cabe sem rolagem lateral; Histórico/Duplicar/Comparar ficam só com ícone (com nome acessível).
    await layoutPanel.setViewport({ width: 1100, height: 900 });
    await delay(300);
    const narrow = await readLayout();
    const compactActions = await layoutPanel.evaluate(() => [...document.querySelectorAll('.editor-head .editor-actions .btn')]
      .filter((button) => !button.querySelector('.editor-action-label')?.getClientRects().length && button.querySelector('.editor-action-label'))
      .map((button) => button.getAttribute('aria-label')));
    await layoutPanel.screenshot({ path: path.join(screenshotDir, 'layout-novo-1100.png') });
    check('layout: em 1100 px sem rolagem lateral, barra lateral e rodapé mantidos, ações compactas com aria-label',
      !narrow.pageOverflow && narrow.railWidth === 76 && narrow.creditBesideVersion && narrow.footerAtBottom
        && compactActions.join() === 'Histórico,Duplicar,Comparar,Código de teste,Compartilhar', JSON.stringify({ narrow, compactActions }));
    check('layout: sem erros de JavaScript', layoutErrors.length === 0, layoutErrors.join(' | '));
    await layoutPanel.close();
    await setRules([]);
  }

  // ── Popup simples: Gravar | Escutar lado a lado, sem Personas/Viagem no tempo, cabe em 600 px (pt-BR, en e Claro) ──
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.set({
      'webhutt.groups': [{ id: 'grupo-simples', name: 'Icons4u', enabled: true, collapsed: false, createdAt: 1 }],
      'webhutt.rules': [{
        id: 'regra-simples', name: 'GET /api/users', enabled: true, groupId: 'grupo-simples', scope: { type: 'global' }, engine: 'page',
        match: { url: '/api/users', matchType: 'contains', methods: ['GET'] }, mode: 'modify', response: { headers: [], body: { type: 'none' } },
        delayMs: 0, createdAt: 1, updatedAt: 1,
      }],
    }));
    const simplePage = await browser.newPage();
    await simplePage.goto(`${origin}/api/data?popup-simples=1`);
    const simplePopup = await browser.newPage();
    const simplePopupErrors = [];
    simplePopup.on('pageerror', (e) => simplePopupErrors.push(e.message));
    await simplePopup.setViewport({ width: 376, height: 200 });
    const variants = [['pt-BR', undefined], ['en', undefined], ['pt-BR', 'light']];
    for (const [language, palette] of variants) {
      await worker.evaluate((l, p) => Promise.all([
        chrome.storage.local.set({ 'webhutt.language': l }),
        p ? chrome.storage.local.set({ 'webhutt.appearance': { palette: p } }) : chrome.storage.local.remove('webhutt.appearance'),
      ]), language, palette);
      await simplePopup.goto(`chrome-extension://${extensionId}/popup.html`);
      await simplePage.bringToFront();
      await simplePopup.reload();
      await delay(700);
      const simple = await simplePopup.evaluate(() => {
        const session = document.getElementById('session-toggle');
        const listen = document.getElementById('listen-toggle');
        const sessionRect = session.getBoundingClientRect();
        const listenRect = listen.getBoundingClientRect();
        const fits = (el) => el.scrollWidth <= el.clientWidth + 1;
        return {
          sameRow: Math.abs(sessionRect.top - listenRect.top) < 1 && Math.abs(sessionRect.height - listenRect.height) < 1,
          sameWidth: Math.abs(sessionRect.width - listenRect.width) < 1, sideBySide: sessionRect.right <= listenRect.left,
          pressed: [session.getAttribute('aria-pressed'), listen.getAttribute('aria-pressed')],
          describedBy: [session.getAttribute('aria-describedby'), listen.getAttribute('aria-describedby')],
          hints: [session.title, listen.title, document.getElementById('session-status').textContent],
          statusHidden: ['session-status', 'listen-status'].every((id) => document.getElementById(id).classList.contains('hidden')),
          labels: [...document.querySelectorAll('.popup-capture-label')].map((el) => el.textContent),
          labelsFit: [...document.querySelectorAll('.popup-capture-label, .popup-capture-link, .popup-tab-status, .popup-section-head')].every(fits),
          linksTop: [...document.querySelectorAll('.popup-capture-link')].map((el) => Math.round(el.getBoundingClientRect().top)),
          removed: !!document.querySelector('#time-travel-card, #personas-section, .popup-persona-item, #time-travel-toggle, [data-i18n="popup.listenSection"]'),
          shortcuts: [...document.querySelectorAll('.popup-shortcut')].map((el) => el.textContent.trim()),
          pill: document.querySelector('.popup-engine-pill')?.textContent, pillTitle: document.querySelector('.popup-engine-pill')?.title ?? '',
          hitsEmpty: !document.getElementById('hits-empty').classList.contains('hidden') && document.getElementById('hits-list').classList.contains('hidden'),
          groupSwitch: !!document.querySelector('.group-card .popup-group-switch input'), footer: document.querySelectorAll('.popup-actions .btn').length,
          height: Math.ceil(document.documentElement.scrollHeight), pageFits: document.documentElement.scrollWidth <= 376,
        };
      });
      const isEnglish = language === 'en';
      const name = `${language}${palette ? `-${palette}` : ''}`;
      await simplePopup.screenshot({ path: path.join(screenshotDir, `popup-simples-${name}.png`), fullPage: true });
      check(`popup simples (${name}): "Gravar sessão" e "Escutar esta aba" lado a lado, mesma linha e mesmo tamanho; links na mesma linha`,
        simple.sameRow && simple.sameWidth && simple.sideBySide && simple.linksTop.length === 2 && simple.linksTop[0] === simple.linksTop[1]
          && simple.labels.join('|') === (isEnglish ? 'Record session|Listen to this tab' : 'Gravar sessão|Escutar esta aba'), JSON.stringify(simple));
      check(`popup simples (${name}): explicações no title/aria-describedby, aria-pressed="false" parado, nada cortado`,
        simple.pressed.join() === 'false,false' && simple.describedBy.join() === 'session-status,listen-status' && simple.statusHidden
          && simple.hints[0] === simple.hints[2] && simple.hints[1].length > 20 && simple.labelsFit && simple.pageFits, JSON.stringify(simple));
      check(`popup simples (${name}): sem Personas/Viagem no tempo/cartão Escuta; atalhos, selo do motor com title, grupos, rodapé`,
        !simple.removed && simple.shortcuts.join('|') === (isEnglish ? 'Personas|Time travel' : 'Personas|Viagem no tempo')
          && simple.pill === (isEnglish ? 'Discreet' : 'Discreto') && simple.pillTitle.includes('fetch/XHR') && simple.hitsEmpty
          && simple.groupSwitch && simple.footer === 3, JSON.stringify(simple));
      check(`popup simples (${name}): altura total ${simple.height} px, cabe nos 600 px do popup (antes: 816 px)`, simple.height <= 600, String(simple.height));
    }
    // Teclado: Tab chega aos dois botões e aos atalhos, com o anel de foco visível.
    await simplePopup.bringToFront();
    await simplePopup.focus('#session-toggle');
    await simplePopup.keyboard.press('Tab');
    const focusOrder = [await simplePopup.evaluate(() => document.activeElement?.id)];
    for (let i = 0; i < 4; i++) {
      await simplePopup.keyboard.press('Tab');
      focusOrder.push(await simplePopup.evaluate(() => document.activeElement?.id));
    }
    const focusRing = await simplePopup.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    check('popup simples: Tab percorre Ver sessões → Escutar → Ver gravações → Personas → Viagem no tempo com foco visível',
      focusOrder.join(',') === 'open-sessions,listen-toggle,open-listen,open-personas,open-time-travel' && focusRing !== 'none',
      JSON.stringify({ focusOrder, focusRing }));
    check('popup simples: sem erros de JavaScript', simplePopupErrors.length === 0, simplePopupErrors.join(' | '));
    await worker.evaluate(() => Promise.all([
      chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }), chrome.storage.local.remove(['webhutt.appearance', 'webhutt.groups']),
    ]));
    await setRules([]);
    await simplePopup.close();
    await simplePage.close();
  }

  // ── Painéis ajustáveis: divisor da prévia ao vivo e da Escuta (arrastar, teclado, salvar/restaurar, duplo clique),
  //    largura limitada ao espaço em 1100 px, Modo em uma linha com setas e barra de ícones recolhível ──
  {
    const paneRule = makeRule({
      name: 'painéis ajustáveis', mode: 'mock', match: { url: `${origin}/api/data`, matchType: 'contains', methods: ['GET'] },
      curl: { url: `${origin}/api/data`, method: 'GET', headers: [] },
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"ok": true}' } },
    });
    await setRules([paneRule]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.paneWidths', 'webhutt.railCollapsed']));
    const panePanel = await browser.newPage();
    await panePanel.setViewport({ width: 1400, height: 900 });
    const paneErrors = [];
    panePanel.on('pageerror', (e) => paneErrors.push(e.message));
    const openPaneEditor = async () => {
      await panePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${paneRule.id}`);
      await panePanel.waitForSelector('.rule-editor .live-preview', { timeout: 3000 }).catch(() => undefined);
      await delay(250);
      await openEditorStep(panePanel, 'response');
    };
    const readSavedWidths = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.paneWidths'))['webhutt.paneWidths'] ?? {});
    const readPreview = () => panePanel.evaluate(() => {
      const handle = document.querySelector('.editor-body > .pane-resizer');
      const form = document.querySelector('.editor-form')?.getBoundingClientRect();
      const preview = document.querySelector('.live-preview')?.getBoundingClientRect();
      return {
        width: Math.round(preview?.width ?? 0), formWidth: Math.round(form?.width ?? 0),
        side: preview && form ? preview.left >= form.right && Math.abs(preview.top - form.top) < 4 : false,
        role: handle?.getAttribute('role'), orientation: handle?.getAttribute('aria-orientation'), tabIndex: handle?.tabIndex,
        now: Number(handle?.getAttribute('aria-valuenow')), min: Number(handle?.getAttribute('aria-valuemin')), max: Number(handle?.getAttribute('aria-valuemax')),
        cursor: handle ? getComputedStyle(handle).cursor : null, label: handle?.getAttribute('aria-label'),
        focused: document.activeElement === handle,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    const dragHandle = async (selector, dx) => {
      const box = await (await panePanel.$(selector)).boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + Math.min(80, box.height / 2);
      await panePanel.mouse.move(x, y);
      await panePanel.mouse.down();
      await panePanel.mouse.move(x + dx, y, { steps: 8 });
      await panePanel.mouse.up();
      await delay(250);
    };
    const pressOn = async (selector, key, times = 1) => {
      await panePanel.focus(selector);
      for (let i = 0; i < times; i++) await panePanel.keyboard.press(key);
      await delay(250);
    };

    await openPaneEditor();
    const previewDefault = await readPreview();
    const handles = await panePanel.evaluate(() => [...document.querySelectorAll('.pane-resizer[role="separator"]')].map((h) => h.dataset.pane).sort().join());
    await panePanel.screenshot({ path: path.join(screenshotDir, 'ajustes-layout-editor-1400.png') });
    check('painéis: divisor em todo painel lateral (regras, prévia, Escuta, Coleções, Gravações, Sessões, Pausas, Ajuda), separator vertical focável com aria-value*, cursor col-resize',
      handles === 'collectionsList,helpIndex,libraryList,listenList,livePreview,pausesList,recordingsList,routinesList,rules,sessionsList'
        && previewDefault.role === 'separator' && previewDefault.orientation === 'vertical' && previewDefault.tabIndex === 0
        && previewDefault.cursor === 'col-resize' && previewDefault.label === 'Largura da prévia ao vivo'
        && previewDefault.width === 360 && previewDefault.now === 360 && previewDefault.min === 260 && previewDefault.max > 360 && previewDefault.side,
      JSON.stringify({ handles, previewDefault }));

    // Arrastar o divisor da prévia para a esquerda alarga a prévia (o formulário estreita) e salva.
    await dragHandle('.editor-body > .pane-resizer', -120);
    const previewDragged = await readPreview();
    const savedAfterDrag = await readSavedWidths();
    check('painéis: arrastar o divisor da prévia 120 px para a esquerda alarga a prévia e salva a largura',
      previewDragged.width === 480 && previewDragged.now === 480 && previewDragged.formWidth < previewDefault.formWidth
        && savedAfterDrag.livePreview === 480 && previewDragged.side, JSON.stringify({ previewDragged, savedAfterDrag }));

    // Teclado: → move o divisor para a direita (prévia estreita 24 px), Home = mínimo, End = máximo.
    await pressOn('.editor-body > .pane-resizer', 'ArrowRight');
    const previewArrow = await readPreview();
    await pressOn('.editor-body > .pane-resizer', 'Home');
    const previewHome = await readPreview();
    await pressOn('.editor-body > .pane-resizer', 'End');
    const previewEnd = await readPreview();
    await pressOn('.editor-body > .pane-resizer', 'Home');
    await pressOn('.editor-body > .pane-resizer', 'ArrowLeft', 2);
    const previewKeyboard = await readPreview();
    check('painéis: teclado no divisor da prévia (→ estreita 24 px, Home = mínimo, End = máximo, ← alarga) com aria-valuenow junto',
      previewArrow.width === 456 && previewHome.width === 260 && previewHome.now === 260 && previewEnd.width === previewEnd.max
        && previewEnd.max >= 500 && !previewEnd.pageOverflow && previewKeyboard.width === 308 && previewKeyboard.focused,
      JSON.stringify({ previewArrow, previewHome, previewEnd, previewKeyboard }));

    // Recarregar: a largura volta; trocar o Modo redesenha o editor e mantém a largura.
    await openPaneEditor();
    const previewReloaded = await readPreview();
    await panePanel.focus('.editor-mode .mode-option.active');
    await panePanel.keyboard.press('ArrowRight');
    await delay(200);
    const modeAfterArrow = await panePanel.evaluate(() => ({
      checked: document.querySelector('.editor-mode [role="radio"][aria-checked="true"]')?.dataset.mode,
      focused: document.activeElement?.dataset.mode,
      tabbable: [...document.querySelectorAll('.editor-mode [role="radio"]')].filter((b) => b.tabIndex === 0).length,
    }));
    await panePanel.keyboard.press('ArrowLeft');
    await delay(200);
    const modeBack = await panePanel.evaluate(() => document.querySelector('.editor-mode [aria-checked="true"]')?.dataset.mode);
    const previewAfterMode = await readPreview();
    check('painéis: largura da prévia restaurada ao recarregar e mantida ao redesenhar o editor',
      previewReloaded.width === 308 && previewAfterMode.width === 308, JSON.stringify({ previewReloaded, previewAfterMode }));
    check('modo: setas no radiogroup do Modo escolhem o vizinho e levam o foco (só o escolhido no Tab)',
      modeAfterArrow.checked === 'fail' && modeAfterArrow.focused === 'fail' && modeAfterArrow.tabbable === 1 && modeBack === 'mock',
      JSON.stringify({ modeAfterArrow, modeBack }));

    // Duplo clique: volta ao padrão e some do storage.
    const previewHandleBox = await (await panePanel.$('.editor-body > .pane-resizer')).boundingBox();
    await panePanel.mouse.click(previewHandleBox.x + previewHandleBox.width / 2, previewHandleBox.y + 60, { clickCount: 2 });
    await delay(250);
    const previewReset = await readPreview();
    const savedAfterReset = await readSavedWidths();
    check('painéis: duplo clique no divisor da prévia volta ao padrão (360 px) e apaga a largura salva',
      previewReset.width === 360 && !('livePreview' in savedAfterReset), JSON.stringify({ previewReset, savedAfterReset }));

    // Escuta: lista × inspetor (padrão 5/12), arrastar, teclado, recarregar e duplo clique.
    const openListen = async () => {
      await panePanel.click('.app-rail [data-view="listen"]');
      await delay(250);
    };
    const readListen = () => panePanel.evaluate(() => {
      const split = document.querySelector('#listen-view .listen-split').getBoundingClientRect();
      const list = document.getElementById('listen-list').getBoundingClientRect();
      const detail = document.getElementById('listen-detail').getBoundingClientRect();
      const handle = document.querySelector('#listen-view .listen-split > .pane-resizer');
      const handleRect = handle.getBoundingClientRect();
      return {
        split: Math.round(split.width), list: Math.round(list.width), detail: Math.round(detail.width),
        handleAtEdge: Math.abs(handleRect.left + handleRect.width / 2 - list.right) <= 1, handleHeight: Math.round(handleRect.height),
        now: Number(handle.getAttribute('aria-valuenow')), cursor: getComputedStyle(handle).cursor,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    await openListen();
    const listenDefault = await readListen();
    await dragHandle('#listen-view .listen-split > .pane-resizer', 100);
    const listenDragged = await readListen();
    await pressOn('#listen-view .listen-split > .pane-resizer', 'ArrowRight');
    const listenKeyboard = await readListen();
    await panePanel.hover('#listen-view .listen-split > .pane-resizer');
    await panePanel.screenshot({ path: path.join(screenshotDir, 'ajustes-layout-escuta.png') });
    const savedListen = await readSavedWidths();
    check('painéis: Escuta começa em 5/12, arrastar 100 px e → (24 px) alargam a lista e salvam; divisor na borda e na altura toda',
      Math.abs(listenDefault.list - Math.round(listenDefault.split * 5 / 12)) <= 2 && listenDefault.handleAtEdge
        && listenDefault.handleHeight >= listenDefault.split / 4 && listenDefault.cursor === 'col-resize'
        && Math.abs(listenDragged.list - (listenDefault.list + 100)) <= 1 && listenKeyboard.list === listenDragged.list + 24
        && listenKeyboard.now === listenKeyboard.list && savedListen.listenList === listenKeyboard.list && listenKeyboard.handleAtEdge,
      JSON.stringify({ listenDefault, listenDragged, listenKeyboard, savedListen }));
    await panePanel.reload();
    await delay(400);
    await openListen();
    const listenReloaded = await readListen();
    const listenHandleBox = await (await panePanel.$('#listen-view .listen-split > .pane-resizer')).boundingBox();
    await panePanel.mouse.click(listenHandleBox.x + listenHandleBox.width / 2, listenHandleBox.y + 60, { clickCount: 2 });
    await delay(250);
    const listenReset = await readListen();
    check('painéis: Escuta restaura a largura ao recarregar e o duplo clique volta aos 5/12',
      listenReloaded.list === listenKeyboard.list && Math.abs(listenReset.list - listenDefault.list) <= 2 && !('listenList' in await readSavedWidths()),
      JSON.stringify({ listenReloaded, listenReset }));

    // 1100 px com a lista de regras salva bem larga: mostra no máximo o que cabe (editor com 480 px), sem rolagem
    // lateral; a largura escolhida continua salva para quando a janela crescer. Modo em uma linha, sem cortar texto.
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.paneWidths': { rules: 700 } }));
    await panePanel.setViewport({ width: 1100, height: 900 });
    await openPaneEditor();
    const narrowLayout = await panePanel.evaluate(() => {
      const aside = document.querySelector('#rules-view > aside').getBoundingClientRect();
      const main = document.getElementById('editor-container').getBoundingClientRect();
      const modes = [...document.querySelectorAll('.editor-mode .mode-option')];
      return {
        aside: Math.round(aside.width), main: Math.round(main.width),
        modeRows: new Set(modes.map((b) => Math.round(b.getBoundingClientRect().top))).size,
        modeClipped: modes.some((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1),
        modeVisible: modes.every((b) => {
          const rect = b.getBoundingClientRect();
          const row = b.parentElement.getBoundingClientRect();
          return rect.left >= row.left - 1 && rect.right <= row.right + 1;
        }),
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    const savedWide = await readSavedWidths();
    check('painéis: em 1100 px a lista salva com 700 px aparece com o máximo que cabe, sem rolagem lateral, e o Modo fica numa linha inteira',
      narrowLayout.aside === 1100 - 76 - 480 && narrowLayout.main >= 480 && !narrowLayout.pageOverflow && savedWide.rules === 700
        && narrowLayout.modeRows === 1 && !narrowLayout.modeClipped && narrowLayout.modeVisible, JSON.stringify({ narrowLayout, savedWide }));
    // Print do editor em 1100 px com a lista no padrão (o caso comum).
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.paneWidths'));
    await openPaneEditor();
    const defaultNarrow = await panePanel.evaluate(() => {
      const modes = [...document.querySelectorAll('.editor-mode .mode-option')];
      return {
        modeRows: new Set(modes.map((b) => Math.round(b.getBoundingClientRect().top))).size,
        modeClipped: modes.some((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1),
        previewBeside: document.querySelector('.live-preview').getBoundingClientRect().left >= document.querySelector('.editor-form').getBoundingClientRect().right,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    await panePanel.screenshot({ path: path.join(screenshotDir, 'ajustes-layout-editor-1100.png') });
    check('painéis: em 1100 px no padrão a prévia fica ao lado, o Modo numa linha sem cortar texto e sem rolagem lateral',
      defaultNarrow.modeRows === 1 && !defaultNarrow.modeClipped && defaultNarrow.previewBeside && !defaultNarrow.pageOverflow,
      JSON.stringify(defaultNarrow));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.paneWidths': { rules: 700 } }));
    await openPaneEditor();
    await panePanel.setViewport({ width: 1400, height: 900 });
    await delay(300);
    const wideAgain = await panePanel.$eval('#rules-view > aside', (el) => Math.round(el.getBoundingClientRect().width));
    check('painéis: a janela crescendo de novo devolve a largura escolhida (700 px)', wideAgain === 700, String(wideAgain));

    // Barra de ícones: recolhe para só ícones (nome no tooltip e no nome acessível), fica salva e expande de novo.
    const readRail = () => panePanel.evaluate(() => {
      const toggle = document.querySelector('.app-rail .rail-toggle');
      const item = document.querySelector('.app-rail .rail-item[data-view="listen"]');
      return {
        width: Math.round(document.querySelector('.app-rail').getBoundingClientRect().width),
        expanded: toggle?.getAttribute('aria-expanded'), toggleLabel: toggle?.getAttribute('aria-label'),
        itemName: item?.textContent.trim(), itemTitle: item?.getAttribute('title'),
        itemHeight: Math.round(item?.getBoundingClientRect().height ?? 0),
      };
    });
    const railBefore = await readRail();
    await panePanel.click('.app-rail .rail-toggle');
    await delay(250);
    const railCollapsed = await readRail();
    await panePanel.reload();
    await delay(400);
    const railReloaded = await readRail();
    await panePanel.click('.app-rail .rail-toggle');
    await delay(250);
    const railExpanded = await readRail();
    check('painéis: barra de ícones recolhe (52 px, só ícones, nome acessível mantido), fica salva e expande (76 px)',
      railBefore.width === 76 && railBefore.expanded === 'true' && railCollapsed.width === 52 && railCollapsed.expanded === 'false'
        && railCollapsed.itemName === 'Escuta' && !!railCollapsed.itemTitle && railCollapsed.itemHeight < railBefore.itemHeight
        && railReloaded.width === 52 && railExpanded.width === 76 && railExpanded.expanded === 'true'
        && railCollapsed.toggleLabel?.startsWith('Expandir') && railBefore.toggleLabel?.startsWith('Recolher'),
      JSON.stringify({ railBefore, railCollapsed, railReloaded, railExpanded }));
    check('painéis: sem erros de JavaScript', paneErrors.length === 0, paneErrors.join(' | '));
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.paneWidths', 'webhutt.railCollapsed']));
    await panePanel.close();
    await setRules([]);
  }

  // ── DevTools, analytics e JWT ──
  // No headless o DevTools não abre (chrome.devtools.panels.create não tem onde desenhar): o painel do DevTools é o próprio
  // panel.html em modo DevTools, então a página é aberta direto com a aba "inspecionada" na URL — o mesmo endereço que
  // src/devtools/devtools.ts passa para panels.create (?devtools=1&devtoolsTab=<id>&devtoolsTheme=…).
  // O Meta Pixel de verdade é https num domínio com HSTS (o servidor local não consegue se passar por ele): o disparo
  // para facebook.com/tr é respondido por uma regra de mock; o GA4 vai para o /g/collect do servidor de teste.
  {
    const devtoolsErrors = [];
    const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const nowSeconds = Math.floor(Date.now() / 1000);
    const jwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: '42', email: 'ana@exemplo.com', role: 'user', scope: 'read write', iat: nowSeconds - 60, exp: nowSeconds + 3600 })}.assinatura-original`;
    const inspectedPage = await browser.newPage();
    await inspectedPage.goto(`${origin}/analytics-page?aba=inspecionada`);
    const otherPage = await browser.newPage();
    await otherPage.goto(`${origin}/page?aba=outra-devtools`);
    const inspectedTabId = await getTabId('aba=inspecionada');
    const otherTabId = await getTabId('aba=outra-devtools');
    await setRules([
      makeRule({ name: 'pixel meta (mock)', mode: 'mock', match: { url: 'https://www.facebook.com/tr/', matchType: 'contains', methods: [] },
        response: { status: 200, headers: [{ name: 'content-type', value: 'image/gif' }], body: { type: 'replace', content: 'GIF89a' } } }),
      makeRule({ name: 'só na aba inspecionada', scope: { type: 'tab', tabId: inspectedTabId }, match: { url: '/api/nada-devtools-a', matchType: 'contains', methods: [] } }),
      makeRule({ name: 'só na outra aba', scope: { type: 'tab', tabId: otherTabId }, match: { url: '/api/nada-devtools-b', matchType: 'contains', methods: [] } }),
    ]);

    const panel = await browser.newPage();
    await panel.setViewport({ width: 1400, height: 950 });
    panel.on('pageerror', (e) => devtoolsErrors.push(e.message));
    await panel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await panel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => resolve();
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies'], 'readwrite');
        tx.objectStore('exchanges').clear();
        tx.objectStore('bodies').clear();
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    await worker.evaluate(() => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'global' }, startedAt: Date.now() },
    }));
    await delay(400);
    await inspectedPage.reload();
    await otherPage.reload();
    await delay(300);
    await inspectedPage.evaluate(async (token) => {
      const page = encodeURIComponent(location.href);
      await fetch(`/g/collect?v=2&tid=G-E2E123&cid=555.777&uid=user-42&dt=Loja&dl=${page}`, {
        method: 'POST', body: 'en=add_to_cart&epn.value=10&ep.item=camiseta\nen=purchase&ep.transaction_id=T-77&epn.value=10',
      });
      await fetch('/g/collect?v=2&tid=G-E2E123&cid=555.777&en=erro_teste', { method: 'POST' });
      await fetch(`https://www.facebook.com/tr/?id=998877&ev=Purchase&cd[value]=10&cd[currency]=BRL&fbp=fb.1.123.456&dl=${page}`);
      await fetch('/api/whoami', { headers: { Authorization: `Bearer ${token}` } });
    }, jwt);
    await otherPage.evaluate(() => fetch('/api/data?origem=outra-aba-devtools'));
    await delay(900);

    // Analytics na Escuta do painel: tipo "Analytics", selos, seção com eventos por ferramenta e a falha.
    await panel.reload();
    await delay(800);
    await panel.select('#listen-type-filter', 'analytics');
    await delay(200);
    const analyticsList = await panel.evaluate(() => [...document.querySelectorAll('#listen-list .listen-item')].map((item) => ({
      url: item.querySelector('.listen-item-url')?.textContent ?? '', badge: item.querySelector('.listen-analytics-badge')?.textContent ?? '',
    })));
    check('analytics: o tipo "Analytics" da Escuta lista só os disparos (GA4 e Meta Pixel), com o selo da ferramenta',
      analyticsList.length === 3 && analyticsList.filter((item) => item.badge === 'GA4').length === 2 && analyticsList.some((item) => item.badge === 'Meta Pixel'),
      JSON.stringify(analyticsList));
    await panel.click('#listen-analytics-toggle');
    await panel.waitForSelector('.analytics-row', { timeout: 4000 }).catch(() => undefined);
    const readAnalyticsRows = () => panel.evaluate(() => [...document.querySelectorAll('#listen-analytics .analytics-row')].map((row) => ({
      name: row.dataset.eventName, failed: row.classList.contains('is-failed'),
      params: Object.fromEntries([...row.querySelectorAll('tr[data-param]')].map((tr) => [tr.dataset.param, tr.querySelector('td').textContent])),
    })));
    const maskedRows = await readAnalyticsRows();
    const purchase = maskedRows.find((row) => row.name === 'purchase');
    const meta = maskedRows.find((row) => row.name === 'Purchase');
    const isExpanded = await panel.$eval('#listen-analytics-toggle', (button) => button.getAttribute('aria-expanded'));
    check('analytics: seção lista os eventos (batch do GA4 vira um por linha), parâmetros legíveis e a falha 500',
      maskedRows.map((row) => row.name).sort().join() === 'Purchase,add_to_cart,erro_teste,purchase'
        && maskedRows.filter((row) => row.failed).map((row) => row.name).join() === 'erro_teste'
        && purchase?.params['ep.transaction_id'] === 'T-77' && purchase.params['epn.value'] === '10' && purchase.params.tid === 'G-E2E123'
        && meta?.params['cd[currency]'] === 'BRL' && isExpanded === 'true',
      JSON.stringify(maskedRows));
    check('analytics/LGPD: ids do visitante (cid, uid, fbp) mascarados com a máscara ligada',
      purchase?.params.cid === '••••••' && purchase.params.uid === '••••••' && meta?.params.fbp === '••••••', JSON.stringify({ purchase, meta }));
    await panel.click('#listen-analytics .listen-chip[data-analytics-tool="metaPixel"]');
    await delay(200);
    const metaOnly = await readAnalyticsRows();
    check('analytics: chip da ferramenta filtra (Meta Pixel)', metaOnly.length === 1 && metaOnly[0].name === 'Purchase', JSON.stringify(metaOnly));
    await panel.click('#listen-analytics .listen-chip[data-analytics-tool="all"]');
    await delay(200);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.privacy': { maskSensitiveData: false } }));
    await delay(500);
    const rawPurchase = (await readAnalyticsRows()).find((row) => row.name === 'purchase');
    check('analytics/LGPD: com a máscara desligada os ids aparecem', rawPurchase?.params.cid === '555.777' && rawPurchase.params.uid === 'user-42',
      JSON.stringify(rawPurchase));
    await panel.evaluate(() => {
      const row = document.querySelector('#listen-analytics .analytics-row[data-event-name="purchase"]');
      row.open = true;
      row.querySelector('[data-action="show-analytics-request"]').click();
    });
    await delay(500);
    const analyticsCard = await panel.evaluate(() => ({
      tool: document.querySelector('#listen-detail .analytics-card')?.dataset.analyticsTool,
      events: [...document.querySelectorAll('#listen-detail .analytics-card .analytics-hit-name')].map((el) => el.textContent),
    }));
    check('analytics/inspetor: "Ver requisição" abre o disparo com o cartão GA4 e os dois eventos do batch',
      analyticsCard.tool === 'ga4' && analyticsCard.events.join() === 'add_to_cart,purchase', JSON.stringify(analyticsCard));
    await panel.screenshot({ path: path.join(screenshotDir, 'devtools-analytics.png') });
    await panel.click('#listen-analytics-toggle');

    // JWT no inspetor: datas, papel, "vence em"; "Regra: token vencido" troca o Authorization nos dois motores.
    await panel.select('#listen-type-filter', 'all');
    await delay(200);
    await panel.evaluate(() => [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.textContent.includes('/api/whoami'))?.click());
    await delay(500);
    const jwtCard = await panel.evaluate(() => ({
      location: document.querySelector('.jwt-card')?.dataset.jwtLocation,
      exp: document.querySelector('.jwt-card dd[data-claim="exp"]')?.textContent ?? '',
      roles: [...document.querySelectorAll('.jwt-card .jwt-role')].map((el) => el.textContent).join(),
      payload: document.querySelector('.jwt-card .jwt-payload')?.textContent ?? '',
      note: document.querySelector('.jwt-card .jwt-signature-note')?.textContent ?? '',
    }));
    check('jwt/inspetor: token do Authorization decodificado com "vence em", papéis/escopos e o aviso da assinatura',
      jwtCard.location === 'requestHeader' && jwtCard.exp.includes('vence em') && jwtCard.roles === 'user,read,write'
        && jwtCard.payload.includes('ana@exemplo.com') && jwtCard.note.includes('não é verificada'), JSON.stringify(jwtCard));
    await panel.screenshot({ path: path.join(screenshotDir, 'devtools-jwt.png') });
    await panel.click('[data-action="jwt-expired"]');
    await delay(500);
    const [createJwtRule] = await panel.$$('xpath/.//div[contains(@class,"editor-actions")]//button[contains(., "Criar regra")]');
    await createJwtRule?.click();
    await delay(600);
    const jwtRule = (await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']))
      .find((rule) => rule.request?.headers?.some((header) => header.name.toLowerCase() === 'authorization'));
    const ruleToken = jwtRule?.request.headers[0].value.replace(/^Bearer /, '') ?? '';
    const rulePayload = ruleToken ? JSON.parse(Buffer.from(ruleToken.split('.')[1], 'base64url').toString()) : {};
    check('jwt: "Regra: token vencido" cria regra de alteração de requisição (Authorization com exp no passado, assinatura original)',
      jwtRule?.mode === 'modify' && jwtRule.engine === 'page' && jwtRule.match.url === `${origin}/api/whoami` && rulePayload.exp < Date.now() / 1000
        && rulePayload.sub === '42' && ruleToken.endsWith('.assinatura-original'), JSON.stringify(jwtRule));
    const callWhoami = () => inspectedPage.evaluate(async (token) => (await fetch('/api/whoami', { headers: { Authorization: `Bearer ${token}` } })).json(), jwt);
    const viaPage = await callWhoami();
    check('jwt/página: o servidor recebe o token vencido no lugar do original', viaPage.expired === true && viaPage.decoded?.payload.role === 'user',
      JSON.stringify(viaPage));
    await worker.evaluate(async () => {
      const rules = (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'];
      await chrome.storage.local.set({ 'webhutt.rules': rules.map((rule) => (rule.request?.headers?.length ? { ...rule, engine: 'cdp' } : rule)) });
    });
    await delay(900);
    const viaCdp = await callWhoami();
    check('jwt/CDP: a mesma regra no motor CDP também troca o token', viaCdp.expired === true, JSON.stringify(viaCdp));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.privacy': { maskSensitiveData: true } }));

    // Painel do DevTools: preso à aba inspecionada, compacto e no tema do DevTools.
    const devtools = await browser.newPage();
    await devtools.setViewport({ width: 1000, height: 720 });
    devtools.on('pageerror', (e) => devtoolsErrors.push(e.message));
    devtools.on('dialog', (dialog) => void dialog.accept()); // rascunho não salvo ("Criar mock") ao recarregar
    const devtoolsUrl = (theme) => `chrome-extension://${extensionId}/panel.html?devtools=1&devtoolsTab=${inspectedTabId}&devtoolsTheme=${theme}&view=listen`;
    await devtools.goto(devtoolsUrl('default'));
    await delay(900);
    const devtoolsState = await devtools.evaluate(() => ({
      isDevtools: document.documentElement.classList.contains('is-devtools'),
      palette: document.documentElement.dataset.palette ?? '',
      rail: [...document.querySelectorAll('.app-rail .rail-item:not(.hidden)')].map((item) => item.dataset.view).join(),
      urls: [...document.querySelectorAll('#listen-list .listen-item-url')].map((el) => el.textContent),
      scope: document.querySelector('#listen-controls select')?.textContent ?? '',
      scopeDisabled: document.querySelector('#listen-controls select')?.disabled,
      mascotHidden: getComputedStyle(document.querySelector('.brand-mascot')).display === 'none',
    }));
    check('devtools: painel compacto, áreas Regras/Escuta/Log/Ajuda e tema claro do DevTools',
      devtoolsState.isDevtools && devtoolsState.palette === 'light' && devtoolsState.rail === 'rules,listen,log,help' && devtoolsState.mascotHidden,
      JSON.stringify(devtoolsState));
    check('devtools/Escuta: só o tráfego da aba inspecionada, com o escopo travado nela',
      devtoolsState.urls.length >= 5 && devtoolsState.urls.every((url) => !url.includes('outra-aba-devtools'))
        && devtoolsState.urls.some((url) => url.includes('/api/whoami')) && devtoolsState.scopeDisabled && devtoolsState.scope.includes(`#${inspectedTabId}`),
      JSON.stringify(devtoolsState));
    await devtools.evaluate(() => [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.textContent.includes('/api/whoami'))?.click());
    await delay(500);
    const devtoolsInspector = await devtools.evaluate(() => ({
      jwt: !!document.querySelector('#listen-detail .jwt-card'),
      maskedPayload: document.querySelector('#listen-detail .jwt-payload')?.textContent ?? '',
    }));
    check('devtools/inspetor: cartão JWT com a Máscara LGPD (e-mail e sub mascarados)',
      devtoolsInspector.jwt && devtoolsInspector.maskedPayload.includes('"email": "••••••"') && !devtoolsInspector.maskedPayload.includes('ana@exemplo.com'),
      JSON.stringify(devtoolsInspector));
    await devtools.screenshot({ path: path.join(screenshotDir, 'devtools-painel-escuta.png') });
    await devtools.evaluate(() => [...document.querySelectorAll('#listen-detail .listen-actions button')].find((button) => button.textContent.includes('Criar mock'))?.click());
    await delay(500);
    const devtoolsEditor = await devtools.evaluate(() => ({
      rulesVisible: !document.getElementById('rules-view').classList.contains('hidden'),
      hasEditor: !!document.querySelector('#editor-container .editor'),
    }));
    check('devtools: "Criar mock" da requisição abre o editor ali mesmo', devtoolsEditor.rulesVisible && devtoolsEditor.hasEditor, JSON.stringify(devtoolsEditor));
    const devtoolsRules = await devtools.evaluate(() => ({
      titles: [...document.querySelectorAll('#rule-list .rule-row .rule-title')].map((el) => el.textContent),
      help: document.querySelector('#rules-view .sidebar-help')?.textContent ?? '',
    }));
    check('devtools/Regras: lista só as regras que valem na aba (globais e desta aba), com a explicação',
      devtoolsRules.titles.includes('só na aba inspecionada') && devtoolsRules.titles.includes('pixel meta (mock)')
        && !devtoolsRules.titles.includes('só na outra aba') && devtoolsRules.help.includes(`#${inspectedTabId}`), JSON.stringify(devtoolsRules));
    await devtools.screenshot({ path: path.join(screenshotDir, 'devtools-painel-regras.png') });
    await devtools.evaluate(() => {
      const row = [...document.querySelectorAll('#rule-list .rule-row')].find((item) => item.querySelector('.rule-title')?.textContent === 'só na aba inspecionada');
      row?.querySelector('.switch input')?.click();
    });
    await delay(500);
    const toggledRule = (await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']))
      .find((rule) => rule.name === 'só na aba inspecionada');
    check('devtools/Regras: o switch liga/desliga a regra', toggledRule?.enabled === false, JSON.stringify(toggledRule));

    // Gravar pelo DevTools grava só a aba inspecionada; tema escuro do DevTools não usa a paleta clara.
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    await devtools.goto(devtoolsUrl('dark'));
    await delay(800);
    await devtools.click('#listen-controls .listen-action-button-primary');
    await delay(400);
    const devtoolsListen = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.listenState'))['webhutt.listenState']);
    const darkPalette = await devtools.evaluate(() => document.documentElement.dataset.palette ?? '');
    check('devtools: "Gravar" grava a aba inspecionada; tema escuro do DevTools fica com a paleta escura',
      devtoolsListen?.active === true && devtoolsListen.scope.type === 'tab' && devtoolsListen.scope.tabId === inspectedTabId && darkPalette !== 'light',
      JSON.stringify({ devtoolsListen, darkPalette }));
    await devtools.screenshot({ path: path.join(screenshotDir, 'devtools-painel-escuro.png') });
    check('devtools, analytics e JWT: sem erros de JavaScript', devtoolsErrors.length === 0, devtoolsErrors.join(' | '));

    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }));
    await setRules([]);
    await devtools.close();
    await panel.close();
    await inspectedPage.close();
    await otherPage.close();
  }

  // ── Regras como código (.webhutt/ numa pasta do OPFS) e sincronizar entre computadores (chrome.storage.sync) ──
  // No headless não há janela de seleção de pasta: o showDirectoryPicker devolve uma pasta do OPFS (mesma API de
  // handle; a autorização do usuário e o "Autorizar de novo" só dão para testar à mão). O "outro computador" do
  // sync é simulado gravando itens no chrome.storage.sync, que dispara o storage.onChanged (área sync) no SW.
  {
    const syncPanel = await browser.newPage();
    await syncPanel.setViewport({ width: 1400, height: 1000 });
    const syncErrors = [];
    syncPanel.on('pageerror', (e) => syncErrors.push(e.message));
    await syncPanel.evaluateOnNewDocument(() => {
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('projeto-e2e', { create: true });
    });
    const syncGroup = {
      id: crypto.randomUUID(), name: 'Pagamentos PIX', enabled: true, collapsed: true, createdAt: Date.now(),
      variables: [{ name: 'baseUrl', value: 'http://x' }, { name: 'apiToken', value: 'segredo-123' }],
    };
    const folderPageRule = makeRule({
      name: 'pasta página', groupId: syncGroup.id, mode: 'mock', match: { url: '/api/pasta-pagina', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"origem":"local"}' } },
      curl: { url: 'http://x/api', method: 'GET', headers: [{ name: 'Cookie', value: 'sid=segredo-curl' }] },
    });
    const folderCdpRule = makeRule({
      name: 'pasta cdp', groupId: syncGroup.id, engine: 'cdp', mode: 'mock', match: { url: '/api/pasta-cdp', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"origem":"local-cdp"}' } },
    });
    await worker.evaluate((groups, environments) => chrome.storage.local.set({ 'webhutt.groups': groups, 'webhutt.environments': environments }),
      [syncGroup], [{ id: 'dev', name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://dev' }, { name: 'senha', value: 's3cr3t-env' }] }]);
    await setRules([folderPageRule, folderCdpRule]);
    await syncPanel.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
    await syncPanel.waitForSelector('#project-folder-connect', { timeout: 5000 });
    const readFolderStatus = () => syncPanel.$eval('#project-folder-status', (el) => el.textContent.trim()).catch(() => '');
    const readOpfsFiles = () => syncPanel.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('projeto-e2e');
      const folder = await root.getDirectoryHandle('.webhutt');
      const files = {};
      for await (const entry of folder.values()) files[entry.name] = await (await entry.getFile()).text();
      return files;
    });
    const writeOpfsFile = (name, text) => syncPanel.evaluate(async (fileName, content) => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('projeto-e2e');
      const folder = await root.getDirectoryHandle('.webhutt');
      const writable = await (await folder.getFileHandle(fileName, { create: true })).createWritable();
      await writable.write(content);
      await writable.close();
    }, name, text);
    const confirmAppDialog = async () => {
      await syncPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-action="confirm"]', { timeout: 3000 });
      await syncPanel.click('dialog.app-dialog[open] [data-dialog-action="confirm"]');
      await delay(500);
    };

    await syncPanel.click('#project-folder-connect');
    await syncPanel.waitForSelector('#project-folder-push', { timeout: 5000 });
    await delay(300);
    const statusConnected = await readFolderStatus();
    await syncPanel.click('#project-folder-push');
    await syncPanel.waitForSelector('dialog.app-dialog[open] .folder-preview-list', { timeout: 3000 });
    const pushPreview = await syncPanel.$$eval('dialog.app-dialog[open] .folder-preview-item', (items) => items.map((li) => li.dataset.change + ':' + li.querySelector('strong').textContent));
    await syncPanel.screenshot({ path: path.join(screenshotDir, 'sync-previa-enviar.png') });
    await confirmAppDialog();
    const filesAfterPush = await readOpfsFiles();
    const groupFileName = 'grupo-pagamentos-pix.json';
    const groupFile = JSON.parse(filesAfterPush[groupFileName] ?? '{}');
    const allText = Object.values(filesAfterPush).join('\n');
    const isSorted = (object) => JSON.stringify(Object.keys(object)) === JSON.stringify(Object.keys(object).sort());
    check('pasta do projeto: conectar (OPFS) e "Enviar" com prévia grava um arquivo por grupo, ambientes.json e README.md',
      statusConnected.includes('para enviar') && pushPreview.length === 2 && pushPreview.every((item) => item.startsWith('added:'))
        && Object.keys(filesAfterPush).sort().join(',') === `README.md,ambientes.json,${groupFileName}`
        && groupFile.format === 'webhuttbr-folder' && groupFile.rules?.length === 2 && (await readFolderStatus()).includes('Sincronizado'),
      JSON.stringify({ statusConnected, pushPreview, files: Object.keys(filesAfterPush) }));
    check('pasta do projeto: JSON estável (chaves em ordem, 2 espaços, quebra de linha no fim) e sem segredos (token, senha, cURL)',
      isSorted(groupFile) && isSorted(groupFile.rules[0]) && isSorted(groupFile.rules[0].match) && filesAfterPush[groupFileName].endsWith('}\n')
        && filesAfterPush[groupFileName].includes('\n  "format"') && !/segredo-123|s3cr3t-env|sid=segredo-curl|"collapsed"/.test(allText)
        && allText.includes('http://dev'),
      allText.slice(0, 200));

    // Um colega mudou os arquivos (git pull): o mock da página e o do CDP mudam e chega um grupo novo, escrito à mão.
    const editedGroup = JSON.parse(filesAfterPush[groupFileName]);
    editedGroup.rules[0].response.body.content = '{"origem":"disco"}';
    editedGroup.rules[1].response.body.content = '{"origem":"disco-cdp"}';
    await writeOpfsFile(groupFileName, `${JSON.stringify(editedGroup, null, 2)}\n`);
    await writeOpfsFile('grupo-time.json', JSON.stringify({ format: 'webhuttbr-folder', version: 1, group: { name: 'Do time' }, rules: [
      { name: 'do time', mode: 'mock', match: { url: '/api/pasta-time', matchType: 'contains' }, response: { headers: [], body: { type: 'replace', content: '{"time":true}' } } },
      { name: 'quebrada', match: { url: 42 }, response: {} },
    ] }));
    await syncPanel.click('#project-folder-reread');
    await delay(400);
    const statusDisk = await readFolderStatus();
    await syncPanel.click('#project-folder-pull');
    await syncPanel.waitForSelector('dialog.app-dialog[open] .folder-preview-list', { timeout: 3000 });
    const pullPreview = await syncPanel.evaluate(() => ({
      items: [...document.querySelectorAll('dialog.app-dialog[open] .folder-preview-item')].map((li) => li.textContent),
      warnings: document.querySelector('dialog.app-dialog[open] .folder-preview-warnings')?.textContent ?? '',
    }));
    await syncPanel.screenshot({ path: path.join(screenshotDir, 'sync-previa-puxar.png') });
    await confirmAppDialog();
    await delay(800);
    const pulled = await worker.evaluate(async () => {
      const data = await chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']);
      return { rules: data['webhutt.rules'], groups: data['webhutt.groups'] };
    });
    const pulledPage = await fetchJson(pageF, '/api/pasta-pagina');
    const pulledCdp = await fetchJson(pageB, '/api/pasta-cdp');
    const pulledTeam = await fetchJson(pageF, '/api/pasta-time');
    const localGroup = pulled.groups.find((g) => g.id === syncGroup.id);
    check('pasta do projeto: "Puxar" mostra a prévia (alterado/adicionado e regra inválida ignorada) e aplica nos motores página e CDP',
      statusDisk.includes('no disco para puxar') && pullPreview.items.length === 2 && pullPreview.warnings.includes('1 regra')
        && pulledPage.origem === 'disco' && pulledCdp.origem === 'disco-cdp' && pulledTeam.time === true,
      JSON.stringify({ statusDisk, pullPreview, pulledPage, pulledCdp, pulledTeam }));
    check('pasta do projeto: o que é só local fica (cURL da regra, "recolhido" e a variável secreta do grupo)',
      pulled.rules.find((r) => r.id === folderPageRule.id)?.curl?.headers?.[0]?.value === 'sid=segredo-curl'
        && localGroup?.collapsed === true && localGroup?.variables?.some((v) => v.name === 'apiToken' && v.value === 'segredo-123'),
      JSON.stringify(localGroup));

    // Conflito: muda a mesma regra aqui e no disco desde a última sincronização.
    await worker.evaluate(async (ruleId) => {
      const rules = (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'];
      await chrome.storage.local.set({ 'webhutt.rules': rules.map((r) => (r.id === ruleId ? { ...r, name: 'mudou aqui', updatedAt: Date.now() } : r)) });
    }, folderPageRule.id);
    const conflictGroup = JSON.parse((await readOpfsFiles())[groupFileName]);
    conflictGroup.rules[0].name = 'mudou no disco';
    await writeOpfsFile(groupFileName, `${JSON.stringify(conflictGroup, null, 2)}\n`);
    await delay(1900);
    await syncPanel.click('#project-folder-reread');
    await delay(400);
    const statusConflict = await readFolderStatus();
    await syncPanel.click('#project-folder-pull');
    await syncPanel.waitForSelector('dialog.app-dialog[open] [data-conflict-key]', { timeout: 3000 });
    await syncPanel.click('dialog.app-dialog[open] [data-conflict-key]');
    await confirmAppDialog();
    await delay(500);
    const afterConflict = await worker.evaluate(async (ruleId) => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'].find((r) => r.id === ruleId)?.name, folderPageRule.id);
    check('pasta do projeto: mudou dos dois lados = conflito; marcar "usar a versão do disco" resolve',
      statusConflict.includes('conflito') && afterConflict === 'mudou no disco' && (await readFolderStatus()).includes('Sincronizado'),
      JSON.stringify({ statusConflict, afterConflict }));

    // Arquivo quebrado (conflito do git não resolvido): erro na tela e nada é puxado nem enviado até corrigir.
    const goodGroupText = (await readOpfsFiles())[groupFileName];
    await writeOpfsFile(groupFileName, '<<<<<<< HEAD\n{}\n');
    await syncPanel.click('#project-folder-reread');
    await delay(400);
    const brokenState = await syncPanel.evaluate(() => ({
      status: document.getElementById('project-folder-status')?.textContent ?? '',
      errors: document.querySelector('.folder-file-errors')?.textContent ?? '',
    }));
    await syncPanel.click('#project-folder-pull');
    await delay(400);
    const blockedDialog = await syncPanel.$eval('dialog.app-dialog[open] .app-dialog-title', (el) => el.textContent).catch(() => '');
    await confirmAppDialog();
    const groupsAfterBroken = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'].length);
    check('pasta do projeto: JSON quebrado mostra o erro do arquivo e bloqueia o "Puxar" (não apaga o grupo)',
      brokenState.status.includes('com problema') && brokenState.errors.includes(groupFileName) && blockedDialog.includes('problema') && groupsAfterBroken === 2,
      JSON.stringify({ brokenState, blockedDialog, groupsAfterBroken }));

    // Envio automático: corrigido o arquivo, muda uma regra aqui e, depois da espera, o arquivo é regravado.
    await writeOpfsFile(groupFileName, goodGroupText);
    await syncPanel.click('#project-folder-reread');
    await delay(400);
    await syncPanel.click('#project-folder-auto-write');
    await delay(200);
    await worker.evaluate(async (ruleId) => {
      const rules = (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'];
      await chrome.storage.local.set({ 'webhutt.rules': rules.map((r) => (r.id === ruleId ? { ...r, name: 'automático', updatedAt: Date.now() } : r)) });
    }, folderCdpRule.id);
    await delay(3000);
    const autoFile = JSON.parse((await readOpfsFiles())[groupFileName] ?? '{}');
    // A pasta continua conectada depois de recarregar (handle no IndexedDB).
    await syncPanel.reload();
    await syncPanel.waitForSelector('#project-folder-pull', { timeout: 5000 });
    await delay(300);
    const reloadedStatus = await readFolderStatus();
    await syncPanel.screenshot({ path: path.join(screenshotDir, 'sync-pasta-projeto.png'), fullPage: true });
    check('pasta do projeto: "Enviar sozinho ao mudar" regrava o arquivo e a pasta continua conectada ao recarregar',
      autoFile.rules?.some((r) => r.name === 'automático') && reloadedStatus.includes('Sincronizado'),
      JSON.stringify({ names: autoFile.rules?.map((r) => r.name), reloadedStatus }));

    // ── Sincronizar entre computadores ──
    const readSyncState = () => worker.evaluate(async () => {
      const items = await chrome.storage.sync.get(null);
      const metas = Object.keys(items).filter((key) => key.startsWith('webhutt.sync.meta.'));
      // Junta e descomprime cada entidade (base64 + gzip) para conferir o conteúdo.
      const texts = [];
      for (const metaKey of metas) {
        const entityKey = metaKey.slice('webhutt.sync.meta.'.length);
        const meta = items[metaKey];
        if (meta.deleted) continue;
        const base64 = Array.from({ length: meta.chunks }, (_, i) => items[`webhutt.sync.data.${entityKey}.${i}`]).join('');
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const stream = meta.encoding === 'gzip' ? new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')) : new Blob([bytes]).stream();
        texts.push(await new Response(stream).text());
      }
      const status = (await chrome.storage.local.get('webhutt.browserSyncStatus'))['webhutt.browserSyncStatus'];
      return { metas, text: texts.join('\n'), status };
    });
    const syncOff = await readSyncState();
    await syncPanel.click('#browser-sync-enabled');
    await delay(2500);
    const syncOn = await readSyncState();
    const usageText = await syncPanel.$eval('#browser-sync-usage', (el) => el.textContent).catch(() => '');
    check('sync: desligado por padrão; ligar publica grupos, ambientes e configurações no chrome.storage.sync, sem segredos',
      syncOff.metas.length === 0 && syncOn.metas.length >= 3 && syncOn.status?.state === 'synced' && syncOn.text.includes('Pagamentos PIX')
        && !/segredo-123|s3cr3t-env|sid=segredo-curl/.test(syncOn.text) && /KB de 100 KB/.test(usageText),
      JSON.stringify({ metas: syncOn.metas, status: syncOn.status, usageText }));

    // Outro computador publica um grupo novo (com regras dos dois motores): chega pelo storage.onChanged (sync) e é aplicado.
    await worker.evaluate(async () => {
      const entity = { kind: 'group', group: { id: 'grupo-remoto', name: 'Do outro computador', enabled: true, createdAt: 1 }, rules: [
        { id: 'remota-pagina', name: 'remota página', enabled: true, scope: { type: 'global' }, engine: 'page', mode: 'mock',
          match: { url: '/api/sync-pagina', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'replace', content: '{"sync":"pagina"}' } },
          delayMs: 0, createdAt: 1, updatedAt: 1 },
        { id: 'remota-cdp', name: 'remota cdp', enabled: true, scope: { type: 'global' }, engine: 'cdp', mode: 'mock',
          match: { url: '/api/sync-cdp', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'replace', content: '{"sync":"cdp"}' } },
          delayMs: 0, createdAt: 1, updatedAt: 1 },
      ] };
      const bytes = new TextEncoder().encode(JSON.stringify(entity));
      const base64 = btoa(String.fromCharCode(...bytes));
      await chrome.storage.sync.set({
        'webhutt.sync.meta.group:grupo-remoto': { hash: 'do-outro-computador', updatedAt: Date.now(), chunks: 1, encoding: 'plain' },
        'webhutt.sync.data.group:grupo-remoto.0': base64,
      });
    });
    await delay(2500);
    const remoteApplied = await worker.evaluate(async () => {
      const data = await chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']);
      return { group: data['webhutt.groups'].find((g) => g.id === 'grupo-remoto')?.name, rules: data['webhutt.rules'].filter((r) => r.groupId === 'grupo-remoto').map((r) => r.name) };
    });
    const remotePage = await fetchJson(pageF, '/api/sync-pagina');
    const remoteCdp = await fetchJson(pageB, '/api/sync-cdp');
    check('sync: mudança vinda de outro computador (storage.onChanged, área sync) é aplicada e age nos motores página e CDP',
      remoteApplied.group === 'Do outro computador' && remoteApplied.rules.length === 2 && remotePage.sync === 'pagina' && remoteCdp.sync === 'cdp',
      JSON.stringify({ remoteApplied, remotePage, remoteCdp }));

    // Item corrompido vindo do sync: nada local é apagado; o estado fica "pendente".
    await worker.evaluate(() => chrome.storage.sync.set({
      'webhutt.sync.meta.group:grupo-remoto': { hash: 'corrompido', updatedAt: Date.now(), chunks: 2, encoding: 'gzip' },
      'webhutt.sync.data.group:grupo-remoto.0': '%%%',
    }));
    await delay(2000);
    const corrupted = await worker.evaluate(async () => {
      const data = await chrome.storage.local.get(['webhutt.groups', 'webhutt.browserSyncStatus']);
      return { hasGroup: data['webhutt.groups'].some((g) => g.id === 'grupo-remoto'), status: data['webhutt.browserSyncStatus'] };
    });
    await delay(300);
    const syncStatusText = await syncPanel.$eval('#browser-sync-status', (el) => el.textContent).catch(() => '');
    await syncPanel.screenshot({ path: path.join(screenshotDir, 'sync-computadores.png'), fullPage: true });
    check('sync: item corrompido não apaga dado local e o indicador mostra "Pendente"',
      corrupted.hasGroup && corrupted.status?.state === 'pending' && corrupted.status?.unreadableCount === 1 && syncStatusText.includes('Pendente'),
      JSON.stringify({ corrupted, syncStatusText }));
    check('pasta do projeto e sync: sem erros de JavaScript', syncErrors.length === 0, syncErrors.join(' | '));

    // Limpa: desliga o sync, desconecta a pasta e apaga o que ficou.
    await syncPanel.click('#browser-sync-enabled');
    await delay(500);
    await syncPanel.click('#project-folder-disconnect');
    await delay(300);
    await worker.evaluate(() => Promise.all([
      chrome.storage.sync.clear(),
      chrome.storage.local.remove(['webhutt.groups', 'webhutt.environments', 'webhutt.browserSyncSettings', 'webhutt.browserSyncStatus',
        'webhutt.browserSyncBase', 'webhutt.projectFolderSettings', 'webhutt.projectFolderBase']),
    ]));
    await syncPanel.close();
    await setRules([]);
  }

  // ── Proxy por domínio (PAC, senha, popup e barra de status) e Map Remote (motores DNR, CDP e página) ──
  {
    const proxyErrors = [];
    const listenOn = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
    // Dois servidores de "site": A responde pela origem, B é o destino do Map Remote. Nenhum manda CORS.
    const makeEchoServer = (name) => http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>${name}</title><h1>${name}</h1>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ servedBy: name, host: req.headers.host, path: url.pathname, query: url.search }));
    });
    const echoA = makeEchoServer('A');
    const echoB = makeEchoServer('B');
    const portA = await listenOn(echoA);
    const portB = await listenOn(echoB);
    // Proxy HTTP mínimo: conta por host, repassa ao 127.0.0.1 e marca a resposta. O segundo exige senha.
    const expectedAuth = `Basic ${Buffer.from('ana:s3nha').toString('base64')}`;
    const makeProxy = (requireAuth) => {
      const hits = [];
      const srv = http.createServer((req, res) => {
        let target;
        try {
          target = new URL(req.url);
        } catch {
          res.writeHead(400);
          res.end();
          return;
        }
        const auth = req.headers['proxy-authorization'];
        if (requireAuth && auth !== expectedAuth) {
          hits.push({ host: target.host, path: `${target.pathname}${target.search}`, auth: auth ?? null, ok: false });
          res.writeHead(407, { 'proxy-authenticate': 'Basic realm="webhutt"', 'content-length': '0' });
          res.end();
          return;
        }
        hits.push({ host: target.host, path: `${target.pathname}${target.search}`, auth: auth ?? null, ok: true });
        const headers = { ...req.headers };
        delete headers['proxy-authorization'];
        delete headers['proxy-connection'];
        const upstream = http.request({ host: '127.0.0.1', port: Number(target.port) || 80, path: `${target.pathname}${target.search}`, method: req.method, headers }, (up) => {
          res.writeHead(up.statusCode, { ...up.headers, 'x-via-proxy': requireAuth ? 'auth' : 'open' });
          up.pipe(res);
        });
        upstream.on('error', () => { res.writeHead(502); res.end(); });
        req.pipe(upstream);
      });
      return { srv, hits };
    };
    const openProxy = makeProxy(false);
    const authProxy = makeProxy(true);
    const openProxyPort = await listenOn(openProxy.srv);
    const authProxyPort = await listenOn(authProxy.srv);
    const proxiedHost = `proxied.webhutt.test:${portA}`;
    const directHost = `direct.webhutt.test:${portA}`;
    const readProxyControl = () => worker.evaluate(() => new Promise((resolve) => chrome.proxy.settings.get({}, (d) => resolve({ level: d.levelOfControl, mode: d.value?.mode }))));
    const readProxyStorage = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.proxyConfig'))['webhutt.proxyConfig']);
    const readBodyJson = (page) => page.evaluate(() => JSON.parse(document.body.innerText));

    // Painel: perfil e regra pela tela, salvar e ligar "Por regras".
    const proxyPanel = await browser.newPage();
    await proxyPanel.setViewport({ width: 1400, height: 1100 });
    proxyPanel.on('pageerror', (e) => proxyErrors.push(e.message));
    await proxyPanel.goto(`chrome-extension://${extensionId}/panel.html?view=proxy`);
    await delay(500);
    const isRailItemShown = await proxyPanel.$eval('.app-rail .rail-item[data-view="proxy"]', (b) => b.classList.contains('active') && b.getAttribute('aria-current') === 'page').catch(() => false);
    const isRulesRadioDisabled = await proxyPanel.$eval('#proxy-mode-rules', (r) => r.disabled);
    check('proxy/tela: item "Proxy" no rail abre a tela; sem perfil salvo, o modo não liga', isRailItemShown && isRulesRadioDisabled);
    await proxyPanel.click('#proxy-add-profile');
    await delay(150);
    const focusedAfterAdd = await proxyPanel.evaluate(() => document.activeElement?.id);
    await proxyPanel.$eval('#proxy-profile-name-0', (i) => { i.value = ''; });
    await proxyPanel.type('#proxy-profile-name-0', 'Aberto');
    await proxyPanel.type('#proxy-profile-host-0', '127.0.0.1');
    await proxyPanel.$eval('#proxy-profile-port-0', (i, port) => { i.value = String(port); i.dispatchEvent(new Event('input')); }, openProxyPort);
    await proxyPanel.click('#proxy-add-route');
    await delay(150);
    await proxyPanel.type('#proxy-route-pattern-0', 'proxied.webhutt.test');
    // Primeiro um erro de validação (host inválido) e depois o certo.
    await proxyPanel.type('#proxy-profile-host-0', ' x');
    await proxyPanel.click('#proxy-save');
    await delay(200);
    const saveErrors = await proxyPanel.$eval('#proxy-errors', (box) => ({ hidden: box.classList.contains('hidden'), text: box.textContent, focused: document.activeElement === box }));
    await proxyPanel.$eval('#proxy-profile-host-0', (i) => { i.value = '127.0.0.1'; i.dispatchEvent(new Event('input')); });
    await proxyPanel.click('#proxy-save');
    await delay(400);
    const savedConfig = await readProxyStorage();
    check('proxy/tela: "Perfil" foca o nome; host inválido mostra o erro (focado) e não salva; corrigido, salva perfil e regra',
      focusedAfterAdd === 'proxy-profile-name-0' && !saveErrors.hidden && /host inválido/.test(saveErrors.text) && saveErrors.focused
        && savedConfig?.profiles?.[0]?.port === openProxyPort && savedConfig?.routes?.[0]?.pattern === 'proxied.webhutt.test' && savedConfig?.mode === 'off',
      JSON.stringify({ focusedAfterAdd, saveErrors, savedConfig }));
    await proxyPanel.click('#proxy-mode-rules');
    await delay(600);
    const controlOn = await readProxyControl();
    const statusItem = await proxyPanel.$eval('#status-bar-items .status-bar-proxy', (el) => el.textContent).catch(() => null);
    check('proxy: "Por regras" entrega o PAC ao navegador (controlado por esta extensão) e o rodapé mostra o proxy',
      controlOn.level === 'controlled_by_this_extension' && controlOn.mode === 'pac_script' && statusItem === 'Proxy: por regras',
      JSON.stringify({ controlOn, statusItem }));
    // Teste "Para onde vai esta URL?"
    await proxyPanel.type('#proxy-test-url', `http://${proxiedHost}/x`);
    await proxyPanel.keyboard.press('Enter');
    await delay(100);
    const testRouted = await proxyPanel.$eval('#proxy-test-result', (el) => el.textContent);
    await proxyPanel.$eval('#proxy-test-url', (i) => { i.value = ''; });
    await proxyPanel.type('#proxy-test-url', 'http://localhost:3000/');
    await proxyPanel.click('#proxy-test-run');
    await delay(100);
    const testBypass = await proxyPanel.$eval('#proxy-test-result', (el) => el.textContent);
    check('proxy/teste: "Para onde vai esta URL?" mostra a regra e o destino; localhost vai direto pela exceção',
      testRouted === `Regra 1 casa: PROXY 127.0.0.1:${openProxyPort}` && testBypass === 'Vai DIRETO: casa com a exceção localhost.',
      JSON.stringify({ testRouted, testBypass }));
    await (await proxyPanel.$('.proxy-view')).screenshot({ path: path.join(screenshotDir, 'proxy-tela.png') });

    // Tráfego de verdade: o host da regra passa pelo proxy; o outro vai direto.
    const trafficPage = await browser.newPage();
    trafficPage.on('pageerror', (e) => proxyErrors.push(e.message));
    await trafficPage.goto(`http://${proxiedHost}/echo?via=proxy`);
    const proxiedBody = await readBodyJson(trafficPage);
    const proxiedHits = openProxy.hits.filter((hit) => hit.host === proxiedHost).length;
    await trafficPage.goto(`http://${directHost}/echo?via=direto`);
    const directBody = await readBodyJson(trafficPage);
    const directHits = openProxy.hits.filter((hit) => hit.host === directHost).length;
    check('proxy/PAC: o host da regra passa pelo proxy HTTP; outro host vai direto',
      proxiedBody.servedBy === 'A' && proxiedHits >= 1 && directBody.servedBy === 'A' && directHits === 0,
      JSON.stringify({ proxiedHits, directHits, hosts: openProxy.hits.map((h) => h.host) }));

    // Popup: uma linha com o perfil e "Desligar".
    const proxyPopup = await browser.newPage();
    proxyPopup.on('pageerror', (e) => proxyErrors.push(e.message));
    await proxyPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await delay(500);
    const popupLine = await proxyPopup.$eval('#proxy-notice', (el) => ({ hidden: el.classList.contains('hidden'), text: el.textContent }));
    await (await proxyPopup.$('#proxy-notice')).screenshot({ path: path.join(screenshotDir, 'proxy-popup.png') });
    await proxyPopup.click('#proxy-turn-off');
    await delay(600);
    const popupLineAfter = await proxyPopup.$eval('#proxy-notice', (el) => el.classList.contains('hidden'));
    const controlOff = await readProxyControl();
    await trafficPage.goto(`http://${proxiedHost}/echo?depois=desligar`);
    // Só a navegação depois de desligar (o favicon da página anterior pode chegar atrasado).
    const hitsAfterOff = openProxy.hits.filter((hit) => hit.path.includes('depois=desligar')).length;
    check('proxy/popup: linha "Proxy: por regras · Desligar"; Desligar limpa o proxy (chrome.proxy.settings.clear) e o tráfego vai direto',
      !popupLine.hidden && popupLine.text === 'Proxy: por regrasDesligar' && popupLineAfter && controlOff.level !== 'controlled_by_this_extension'
        && (await readProxyStorage()).mode === 'off' && hitsAfterOff === 0,
      JSON.stringify({ popupLine, popupLineAfter, controlOff, hitsAfterOff, proxiedHits }));
    await proxyPopup.close();

    // Proxy com senha: perfil HTTP com usuário/senha, permissão opcional pelo aviso e modo "tudo por este perfil".
    await proxyPanel.bringToFront();
    await proxyPanel.click('#proxy-add-profile');
    await delay(150);
    await proxyPanel.$eval('#proxy-profile-name-1', (i) => { i.value = ''; });
    await proxyPanel.type('#proxy-profile-name-1', 'Com senha');
    await proxyPanel.type('#proxy-profile-host-1', '127.0.0.1');
    await proxyPanel.$eval('#proxy-profile-port-1', (i, port) => { i.value = String(port); i.dispatchEvent(new Event('input')); }, authProxyPort);
    await proxyPanel.type('#proxy-profile-user-1', 'ana');
    await proxyPanel.type('#proxy-profile-password-1', 's3nha');
    await proxyPanel.click('#proxy-save');
    await delay(500);
    const storedCredentials = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.proxyCredentials'))['webhutt.proxyCredentials']);
    const authNotice = await proxyPanel.$('.permission-notice[data-permission="webRequestAuthProvider"]');
    if (authNotice) {
      await proxyPanel.click('.permission-notice[data-permission="webRequestAuthProvider"] .permission-notice-allow');
      await delay(600);
    }
    const hasAuthPermission = await worker.evaluate(() => chrome.permissions.contains({ permissions: ['webRequest', 'webRequestAuthProvider'] }));
    check('proxy/senha: credenciais salvas na chave própria; aviso de permissão "Permitir" concede webRequest + webRequestAuthProvider',
      Object.values(storedCredentials ?? {})[0]?.password === 's3nha' && !!authNotice && hasAuthPermission
        && await proxyPanel.$('.permission-notice[data-permission="webRequestAuthProvider"]') === null,
      JSON.stringify({ storedCredentials: Object.keys(storedCredentials ?? {}), authNotice: !!authNotice, hasAuthPermission }));
    const authProfileId = (await readProxyStorage()).profiles[1].id;
    await proxyPanel.select('#proxy-fixed-profile', authProfileId);
    await proxyPanel.click('#proxy-mode-fixed');
    await delay(600);
    await trafficPage.goto(`http://${directHost}/echo?via=senha`);
    const authBody = await readBodyJson(trafficPage).catch(() => ({}));
    const authHits = authProxy.hits.filter((hit) => hit.host === directHost);
    check('proxy/senha: "tudo por este perfil" usa o proxy que exige Proxy-Authorization e a extensão responde com a senha salva',
      authBody.servedBy === 'A' && authHits.some((hit) => hit.ok && hit.auth === expectedAuth) && authHits.filter((hit) => !hit.ok).length <= 1,
      JSON.stringify({ authBody, authHits }));
    // Exceção: 127.0.0.1 segue direto mesmo no modo fixo (o servidor principal do e2e não passa pelo proxy).
    await trafficPage.goto(`${origin}/api/data?via=bypass`);
    const bypassBody = await readBodyJson(trafficPage).catch((error) => ({ error: String(error) }));
    check('proxy/exceções: 127.0.0.1 vai direto no modo fixo', !!bypassBody.user && !authProxy.hits.some((hit) => hit.host.startsWith('127.0.0.1')),
      JSON.stringify(bypassBody));

    // Exportar sem senha: o JSON não leva credenciais.
    const exportedProxy = await proxyPanel.evaluate(async () => {
      let captured;
      const original = URL.createObjectURL;
      URL.createObjectURL = (blob) => { captured = blob; return original.call(URL, blob); };
      document.getElementById('proxy-export').click();
      await new Promise((r) => setTimeout(r, 300));
      URL.createObjectURL = original;
      return captured ? JSON.parse(await captured.text()) : null;
    });
    check('proxy/exportar: sem senhas e sem o modo', exportedProxy?.format === 'webhuttbr-proxy' && !('credentials' in exportedProxy)
      && exportedProxy.config.profiles.length === 2 && !('mode' in exportedProxy.config), JSON.stringify(exportedProxy));

    // Chave geral da extensão desligada: o proxy sai; ligada de novo, volta.
    const settingsBeforeProxy = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.settings'))['webhutt.settings']) ?? { enabled: true };
    await worker.evaluate((s) => chrome.storage.local.set({ 'webhutt.settings': { ...s, enabled: false } }), settingsBeforeProxy);
    await delay(600);
    const controlExtensionOff = await readProxyControl();
    await worker.evaluate((s) => chrome.storage.local.set({ 'webhutt.settings': s }), settingsBeforeProxy);
    await delay(600);
    const controlExtensionOn = await readProxyControl();
    check('proxy: desligar a extensão limpa o proxy (chrome.proxy.settings.clear); ligar de novo reaplica',
      controlExtensionOff.level !== 'controlled_by_this_extension' && controlExtensionOn.level === 'controlled_by_this_extension',
      JSON.stringify({ controlExtensionOff, controlExtensionOn }));
    await proxyPanel.click('#proxy-mode-off');
    await delay(500);
    const controlAfterOff = await readProxyControl();
    check('proxy: modo desligado limpa o proxy da extensão', controlAfterOff.level !== 'controlled_by_this_extension', JSON.stringify(controlAfterOff));

    // ── Map Remote ──
    const sourceOrigin = `http://maponly.webhutt.test:${portA}`;
    const targetOrigin = `http://127.0.0.1:${portB}`;
    const saveMappings = async (mappings) => {
      await worker.evaluate((m) => chrome.storage.local.set({ 'webhutt.mapRemotes': m }), mappings);
      await delay(700);
    };
    // Pela tela: incluir um mapeamento DNR e salvar.
    await proxyPanel.click('#map-remote-add');
    await delay(150);
    const mapFocus = await proxyPanel.evaluate(() => document.activeElement?.id);
    await proxyPanel.type('#map-remote-source-0', sourceOrigin);
    await proxyPanel.type('#map-remote-target-0', targetOrigin);
    const mapPreview = await proxyPanel.$eval('#map-remote-preview-0', (el) => el.textContent);
    await proxyPanel.click('#map-remote-save');
    await delay(700);
    const storedMappings = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.mapRemotes'))['webhutt.mapRemotes']);
    const dnrRules = await worker.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 7200000 && r.id <= 7209999));
    check('Map Remote/tela: incluir foca a origem, mostra a prévia e salvar cria a regra do declarativeNetRequest',
      mapFocus === 'map-remote-source-0' && mapPreview === `→ ${targetOrigin}/caminho?q=1` && storedMappings?.[0]?.engine === 'dnr'
        && dnrRules.length === 1 && dnrRules[0].action.type === 'redirect',
      JSON.stringify({ mapFocus, mapPreview, storedMappings, dnrRules }));
    await (await proxyPanel.$('#map-remote-card')).screenshot({ path: path.join(screenshotDir, 'proxy-map-remote.png') });
    // DNR: até a navegação vai para o destino (a barra de endereço muda), com caminho e query.
    await trafficPage.goto(`${sourceOrigin}/echo?x=1`);
    const dnrBody = await readBodyJson(trafficPage);
    check('Map Remote/DNR: navegação vai para o destino mantendo caminho e query',
      dnrBody.servedBy === 'B' && dnrBody.path === '/echo' && dnrBody.query === '?x=1' && trafficPage.url() === `${targetOrigin}/echo?x=1`,
      JSON.stringify({ dnrBody, url: trafficPage.url() }));

    // DNR com "Manter o Host": o destino recebe o Host da origem.
    const mapId = storedMappings[0].id;
    await saveMappings([{ id: mapId, enabled: true, source: sourceOrigin, target: targetOrigin, engine: 'dnr', keepHostHeader: true }]);
    await trafficPage.goto(`${sourceOrigin}/echo?host=1`);
    const keepHostBody = await readBodyJson(trafficPage);
    check('Map Remote/DNR: "Manter o header Host original" manda o Host da origem ao destino',
      keepHostBody.servedBy === 'B' && keepHostBody.host === `maponly.webhutt.test:${portA}`, JSON.stringify(keepHostBody));

    // CDP: troca por baixo (a URL da página continua a da origem; sem CORS).
    await saveMappings([{ id: mapId, enabled: true, source: sourceOrigin, target: targetOrigin, engine: 'cdp' }]);
    const dnrRulesAfterCdp = await worker.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 7200000 && r.id <= 7209999).length);
    await trafficPage.goto(`${sourceOrigin}/page`);
    await delay(800);
    await trafficPage.goto(`${sourceOrigin}/echo?motor=cdp`);
    const cdpBody = await readBodyJson(trafficPage);
    const cdpFetch = await trafficPage.evaluate(() => fetch('/echo?via=fetch').then((r) => r.json()));
    check('Map Remote/CDP: documento e fetch vão para o destino sem mudar a URL da página (e sem CORS)',
      dnrRulesAfterCdp === 0 && cdpBody.servedBy === 'B' && trafficPage.url() === `${sourceOrigin}/echo?motor=cdp`
        && cdpFetch.servedBy === 'B' && cdpFetch.query === '?via=fetch',
      JSON.stringify({ dnrRulesAfterCdp, cdpBody, cdpFetch, url: trafficPage.url() }));

    // Página: só fetch/XHR; a navegação fica na origem. Com "Corrigir CORS", a resposta do destino chega.
    await saveMappings([{ id: mapId, enabled: true, source: sourceOrigin, target: targetOrigin, engine: 'page', fixCors: true }]);
    await delay(500);
    await trafficPage.goto(`${sourceOrigin}/echo?motor=pagina`);
    const pageNavBody = await readBodyJson(trafficPage);
    const pageFetch = await trafficPage.evaluate(() => fetch('/echo?via=pagina').then((r) => r.json()).catch((error) => ({ error: String(error) })));
    const pageXhr = await xhrJson(trafficPage, '/echo?via=xhr').catch((error) => ({ error: String(error) }));
    check('Map Remote/página: navegação fica na origem; fetch e XHR vão para o destino (CORS corrigido pelo DNR)',
      pageNavBody.servedBy === 'A' && pageFetch.servedBy === 'B' && pageFetch.query === '?via=pagina' && pageXhr.body?.servedBy === 'B',
      JSON.stringify({ pageNavBody, pageFetch, pageXhr }));
    await saveMappings([{ id: mapId, enabled: true, source: sourceOrigin, target: targetOrigin, engine: 'page' }]);
    await trafficPage.reload();
    await delay(500);
    const pageFetchNoCors = await trafficPage.evaluate(() => fetch('/echo?sem=cors').then((r) => r.json()).catch(() => 'bloqueado'));
    check('Map Remote/página: sem "Corrigir CORS", o navegador bloqueia a resposta do destino (outra origem)', pageFetchNoCors === 'bloqueado',
      JSON.stringify(pageFetchNoCors));
    const hitLog = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? []);
    const usage = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.ruleUsage'))['webhutt.ruleUsage'] ?? {});
    check('Map Remote: aparece no Log como "Map Remote: origem → destino" e não entra no uso das regras',
      hitLog.some((hit) => hit.ruleName === `Map Remote: ${sourceOrigin} → ${targetOrigin}`) && !Object.keys(usage).some((id) => id.startsWith('map-remote-')),
      JSON.stringify(hitLog.slice(-3).map((hit) => hit.ruleName)));

    // Limpeza: sem proxy, sem mapeamentos, sem regras do DNR na faixa do Map Remote.
    await saveMappings([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.proxyConfig', 'webhutt.proxyCredentials']));
    await delay(500);
    const finalControl = await readProxyControl();
    const finalDnr = await worker.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 7200000 && r.id <= 7209999).length);
    check('proxy: limpeza deixa o proxy do sistema e nenhuma regra do Map Remote', finalControl.level !== 'controlled_by_this_extension' && finalDnr === 0,
      JSON.stringify({ finalControl, finalDnr }));
    check('proxy/Map Remote: sem erros de JavaScript', proxyErrors.length === 0, proxyErrors.join(' | '));
    await trafficPage.close();
    await proxyPanel.close();
    for (const srv of [echoA, echoB, openProxy.srv, authProxy.srv]) srv.close();
    await setRules([]);
  }

  // ── Gravações: salvar a Escuta com nome, comparar duas gravações (diferença conhecida), comparar ambientes
  //    (Escuta e Coleções) e replay offline com o servidor de teste fora do ar (motores página e CDP) ──
  {
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.apiCollections', 'webhutt.environments', 'webhutt.activeEnvironmentId']));
    // Servidor próprio desta seção: no fim ele sai do ar e o replay precisa responder sozinho.
    let cmpVersion = 1;
    let replayCounter = 0;
    const recServer = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const json = (status, body, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...headers });
        res.end(JSON.stringify(body));
      };
      let requestBody = '';
      req.on('data', (chunk) => { requestBody += chunk; });
      req.on('end', () => {
        if (url.pathname === '/replay/page') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><title>carregando</title><pre id="out"></pre><script>(async () => { const out = {}; try {'
            + ' out.items = await (await fetch("/replay/api/items")).json();'
            + ' out.c1 = await (await fetch("/replay/api/counter")).json(); out.c2 = await (await fetch("/replay/api/counter")).json();'
            + ' out.a = await (await fetch("/replay/api/search", { method: "POST", body: JSON.stringify({ q: "a" }) })).json();'
            + ' out.b = await (await fetch("/replay/api/search", { method: "POST", body: JSON.stringify({ q: "b" }) })).json();'
            + ' } catch (e) { out.error = String(e); } document.getElementById("out").textContent = JSON.stringify(out); document.title = "pronto"; })();</script>');
        } else if (url.pathname === '/replay/api/items') {
          replayCounter = 0;
          json(200, { items: [{ id: 1, name: 'Café' }, { id: 2, name: 'Chá' }] }, { 'x-replay': 'gravado' });
        } else if (url.pathname === '/replay/api/counter') {
          json(200, { n: ++replayCounter });
        } else if (url.pathname === '/replay/api/search') {
          json(200, { q: JSON.parse(requestBody || '{}').q ?? null, results: requestBody.includes('"a"') ? ['alfa'] : ['beta'] });
        } else if (url.pathname === '/replay/api/clock') {
          json(200, { now: new Date().toISOString() });
        } else if (url.pathname.startsWith('/cmp/users/')) {
          json(200, cmpVersion === 1 ? { id: 1, name: 'Ana', tags: ['a'] } : { id: '2', tags: ['b'], novo: true });
        } else if (url.pathname === '/cmp/status') {
          json(cmpVersion === 1 ? 200 : 500, { ok: cmpVersion === 1 });
        } else if (url.pathname === '/cmp/slow') {
          setTimeout(() => json(200, { slow: true }), cmpVersion === 1 ? 0 : 700);
        } else if (url.pathname === '/cmp/cache') {
          json(200, { cache: true }, { 'cache-control': cmpVersion === 1 ? 'no-cache' : 'no-store' });
        } else if (url.pathname === '/cmp/same' || url.pathname === '/cmp/only-a' || url.pathname === '/cmp/only-b') {
          json(200, { same: true });
        } else if (url.pathname === '/env/info') {
          // Ambientes: 127.0.0.1 e localhost são o "mesmo" servidor com respostas diferentes.
          const isB = (req.headers.host ?? '').startsWith('localhost');
          json(isB ? 201 : 200, isB ? { env: 'b', price: 12, items: [1, 2], extra: true } : { env: 'a', price: 10, items: [1] }, { 'x-env': isB ? 'b' : 'a' });
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise((resolve) => recServer.listen(0, '127.0.0.1', resolve));
    const recPort = recServer.address().port;
    const recOrigin = `http://127.0.0.1:${recPort}`;
    const recPanel = await browser.newPage();
    await recPanel.setViewport({ width: 1400, height: 1000 });
    const recErrors = [];
    recPanel.on('pageerror', (e) => recErrors.push(e.message));
    await recPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await recPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-recordings');
      open.onsuccess = () => { open.result.close(); indexedDB.deleteDatabase('webhutt-recordings').onsuccess = () => resolve(); };
      open.onerror = () => resolve();
    }));
    const clearListenCapture = () => recPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => resolve();
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies'], 'readwrite');
        tx.objectStore('exchanges').clear();
        tx.objectStore('bodies').clear();
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    const setRecListen = (tabId, engine, active = true) => worker.evaluate((id, listenEngine, isActive) => chrome.storage.session.set({
      'webhutt.listenState': { active: isActive, engine: listenEngine, scope: { type: 'tab', tabId: id }, startedAt: Date.now() },
    }), tabId, engine, active);
    /** Recarrega a Escuta, clica em "Salvar gravação" e dá o nome na janela. */
    const saveListenAsRecording = async (name) => {
      await recPanel.bringToFront();
      await recPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
      await delay(800);
      await recPanel.click('#listen-save-recording');
      await recPanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
      await recPanel.click('dialog.app-dialog [data-dialog-field="value"]', { clickCount: 3 });
      await recPanel.type('dialog.app-dialog [data-dialog-field="value"]', name);
      await recPanel.click('dialog.app-dialog [data-dialog-action="confirm"]');
      await delay(600);
    };
    const readRecordings = () => recPanel.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-recordings');
      open.onsuccess = () => {
        const request = open.result.transaction('recordings').objectStore('recordings').getAll();
        request.onsuccess = () => { open.result.close(); resolve(request.result); };
      };
    }));

    // 1) Duas gravações da mesma "tela" com o servidor mudando entre elas (ontem × hoje), pelo motor página.
    const cmpPage = await browser.newPage();
    await cmpPage.goto(`${origin}/page?aba=gravacoes`);
    const cmpTabId = await getTabId('aba=gravacoes');
    const runCmpCalls = (base, paths) => cmpPage.evaluate(async (b, list) => {
      for (const p of list) await fetch(b + p).then((r) => r.text()).catch(() => '');
    }, base, paths);
    await clearListenCapture();
    await setRecListen(cmpTabId, 'page');
    await delay(400);
    await runCmpCalls(recOrigin, ['/cmp/users/1', '/cmp/status', '/cmp/slow', '/cmp/only-a', '/cmp/cache', '/cmp/same']);
    await delay(700);
    await setRecListen(cmpTabId, 'page', false);
    await saveListenAsRecording('Ontem');
    cmpVersion = 2;
    await clearListenCapture();
    await setRecListen(cmpTabId, 'page');
    await delay(400);
    await runCmpCalls(recOrigin, ['/cmp/users/2', '/cmp/status', '/cmp/slow', '/cmp/only-b', '/cmp/cache', '/cmp/same', '/env/info']);
    await delay(700);
    await setRecListen(cmpTabId, 'page', false);
    await saveListenAsRecording('Hoje');
    const savedRecordings = await readRecordings();
    check('gravações: "Salvar gravação" na Escuta guarda com nome o que a lista mostra (banco próprio)',
      savedRecordings.length === 2 && savedRecordings.some((r) => r.name === 'Ontem' && r.exchangeCount === 6)
        && savedRecordings.some((r) => r.name === 'Hoje' && r.exchangeCount === 7 && r.origins.join() === recOrigin),
      JSON.stringify(savedRecordings.map((r) => [r.name, r.exchangeCount, r.origins])));

    // 2) Comparar ambientes pelo inspetor da Escuta: a origem da URL vira {{env.baseUrl}} de cada ambiente.
    const environments = [
      { id: 'env-a', name: 'Local A', variables: [{ name: 'baseUrl', value: recOrigin }] },
      { id: 'env-b', name: 'Local B', variables: [{ name: 'baseUrl', value: `http://localhost:${recPort}` }] },
    ];
    await worker.evaluate((list) => chrome.storage.local.set({ 'webhutt.environments': list }), environments);
    await recPanel.reload();
    await delay(800);
    await recPanel.evaluate(() => {
      [...document.querySelectorAll('#listen-list .listen-item')].find((item) => item.querySelector('.listen-item-url')?.textContent.includes('/env/info'))?.click();
    });
    await delay(400);
    await recPanel.click('[data-action="compare-environments"]');
    await recPanel.waitForSelector('dialog.env-compare-dialog[open]', { timeout: 3000 });
    const envDialogOpen = await recPanel.evaluate(() => ({
      focused: document.activeElement?.dataset.action,
      origin: document.querySelector('dialog.env-compare-dialog [data-field="origin-variable"]')?.value,
      checked: [...document.querySelectorAll('dialog.env-compare-dialog [data-environment-id]')].filter((box) => box.checked).length,
    }));
    await recPanel.keyboard.press('Enter');
    await recPanel.waitForSelector('dialog.env-compare-dialog .env-compare-columns', { timeout: 8000 });
    const readEnvCompare = () => recPanel.evaluate(() => {
      const dialog = document.querySelector('dialog.env-compare-dialog');
      return {
        summary: dialog?.querySelector('[data-field="summary"]')?.textContent ?? '',
        columns: [...(dialog?.querySelectorAll('.env-compare-column') ?? [])].map((column) => ({
          name: column.dataset.environmentName, status: column.querySelector('[data-field="status"]')?.textContent,
          url: column.querySelector('.env-compare-url')?.textContent, body: column.querySelector('.env-compare-body')?.textContent ?? '',
        })),
        fields: [...(dialog?.querySelectorAll('[data-diff-table="fields"] tbody tr') ?? [])].map((row) => row.dataset.diffName),
        headers: [...(dialog?.querySelectorAll('[data-diff-table="headers"] tbody tr') ?? [])].map((row) => row.dataset.diffName),
      };
    });
    const listenEnvCompare = await readEnvCompare();
    await recPanel.screenshot({ path: path.join(screenshotDir, 'replay-comparar-ambientes.png') });
    check('comparar ambientes (Escuta): Enter compara; origem trocada por {{env.baseUrl}}; respostas lado a lado com o diff por campo e header',
      envDialogOpen.focused === 'run-environment-compare' && envDialogOpen.origin === 'baseUrl' && envDialogOpen.checked === 2
        && listenEnvCompare.columns.length === 2
        && listenEnvCompare.columns[0].status === '200' && listenEnvCompare.columns[0].url.includes(`127.0.0.1:${recPort}/env/info`)
        && listenEnvCompare.columns[1].status === '201' && listenEnvCompare.columns[1].url.includes(`localhost:${recPort}/env/info`)
        && listenEnvCompare.columns[1].body.includes('"extra": true')
        && listenEnvCompare.fields.join() === 'env,price,items[1],extra' && listenEnvCompare.headers.join() === 'x-env'
        && listenEnvCompare.summary.startsWith('Status diferente'),
      JSON.stringify({ envDialogOpen, listenEnvCompare }));
    await recPanel.keyboard.press('Escape');
    await delay(200);
    const envFocusBack = await recPanel.evaluate(() => ({
      isOpen: !!document.querySelector('dialog.env-compare-dialog'), focused: document.activeElement?.dataset.action,
    }));
    check('comparar ambientes: Esc fecha e o foco volta ao botão', !envFocusBack.isOpen && envFocusBack.focused === 'compare-environments',
      JSON.stringify(envFocusBack));

    // 3) Comparar ambientes numa requisição de Coleções com {{env.baseUrl}} na URL.
    await worker.evaluate((url) => chrome.storage.local.set({ 'webhutt.apiCollections': [{
      id: 'col-env', name: 'Ambientes', requests: [{ id: 'req-env', name: 'Info', request: { url, method: 'GET', headers: [] } }],
    }] }), '{{env.baseUrl}}/env/info');
    await recPanel.goto(`chrome-extension://${extensionId}/panel.html?view=collections`);
    await delay(700);
    await recPanel.click('[data-request-id="req-env"]');
    await delay(300);
    await recPanel.click('.collection-editor [data-action="compare-environments"]');
    await recPanel.waitForSelector('dialog.env-compare-dialog[open]', { timeout: 3000 });
    await recPanel.select('dialog.env-compare-dialog [data-field="origin-variable"]', '');
    await recPanel.click('dialog.env-compare-dialog [data-action="run-environment-compare"]');
    await recPanel.waitForSelector('dialog.env-compare-dialog .env-compare-columns', { timeout: 8000 });
    const collectionEnvCompare = await readEnvCompare();
    check('comparar ambientes (Coleções): {{env.baseUrl}} trocado em cada ambiente e as diferenças aparecem',
      collectionEnvCompare.columns.map((column) => column.status).join() === '200,201'
        && collectionEnvCompare.columns[1].url.includes(`localhost:${recPort}/env/info`) && collectionEnvCompare.fields.length === 4,
      JSON.stringify(collectionEnvCompare));
    await recPanel.keyboard.press('Escape');
    await delay(200);

    // 4) Comparar as duas gravações: diferença conhecida (só numa, status, tempo, formato do JSON e header).
    await recPanel.goto(`chrome-extension://${extensionId}/panel.html?view=recordings`);
    await delay(800);
    await recPanel.evaluate(() => [...document.querySelectorAll('.recordings-item')].find((item) => item.textContent.includes('Ontem'))?.click());
    await delay(300);
    await recPanel.click('[data-action="open-compare"]');
    await delay(300);
    const otherOption = await recPanel.evaluate(() => [...document.querySelectorAll('[data-field="compare-other"] option')].find((o) => o.textContent.includes('Hoje'))?.value);
    await recPanel.select('[data-field="compare-other"]', otherOption);
    await recPanel.click('[data-action="run-compare"]');
    await recPanel.waitForSelector('[data-field="compare-result"] table', { timeout: 5000 });
    const readCompareRows = () => recPanel.evaluate(() => [...document.querySelectorAll('[data-field="compare-result"] tbody tr')].map((row) => ({
      path: new URL(row.dataset.compareKey.split(' ')[1]).pathname, kind: row.dataset.compareKind, changes: row.dataset.compareChanges,
    })));
    const compareRows = await readCompareRows();
    const byPath = Object.fromEntries(compareRows.map((row) => [row.path, row]));
    const compareSummary = await recPanel.$eval('[data-field="compare-summary"]', (el) => el.textContent);
    await recPanel.evaluate(() => document.querySelector('[data-field="compare-result"] details')?.setAttribute('open', ''));
    await recPanel.screenshot({ path: path.join(screenshotDir, 'replay-comparar-gravacoes.png') });
    check('comparar gravações: só em A, só em B, status, tempo, formato do JSON e header diferentes (iguais escondidos)',
      compareRows.length === 7 && byPath['/cmp/only-a']?.kind === 'onlyA' && byPath['/cmp/only-b']?.kind === 'onlyB'
        && byPath['/env/info']?.kind === 'onlyB' && byPath['/cmp/users/:id']?.changes === 'shape'
        && byPath['/cmp/status']?.changes.includes('status') && byPath['/cmp/slow']?.changes === 'duration'
        && byPath['/cmp/cache']?.changes === 'headers' && !byPath['/cmp/same']
        && compareSummary.includes('1 só em A, 2 só em B, 4 diferente(s), 1 igual(is)'),
      JSON.stringify({ compareRows, compareSummary }));
    await recPanel.click('[data-compare-filter="onlyB"]');
    const onlyBRows = await readCompareRows();
    await recPanel.click('[data-compare-filter="all"]');
    await recPanel.type('[data-field="compare-search"]', 'same');
    const searchRows = await readCompareRows();
    await recPanel.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__copiedText = text; } });
    });
    await recPanel.click('[data-field="compare-search"]', { clickCount: 3 });
    await recPanel.keyboard.press('Backspace');
    await recPanel.click('[data-compare-filter="differences"]');
    await recPanel.click('[data-action="copy-compare-markdown"]');
    await delay(200);
    const compareMarkdown = await recPanel.evaluate(() => window.__copiedText ?? '');
    check('comparar gravações: filtro (só em B), busca e Markdown exportado com a tabela',
      onlyBRows.length === 2 && onlyBRows.every((row) => row.kind === 'onlyB') && searchRows.length === 1 && searchRows[0].kind === 'same'
        && compareMarkdown.startsWith('# Comparação de capturas') && compareMarkdown.includes('| Requisição | Mudança | Ontem | Hoje | Detalhes |')
        && compareMarkdown.includes(`\`GET ${recOrigin}/cmp/users/:id\` | formato do JSON |`) && compareMarkdown.includes('`name` sumiu')
        && compareMarkdown.includes('`cache-control`: no-cache → no-store') && !compareMarkdown.includes('/cmp/same'),
      JSON.stringify({ onlyBRows, searchRows, compareMarkdown: compareMarkdown.slice(0, 600) }));

    // 5) Gravar para o replay: motor página (fetch da página para o servidor) e completo (CDP, documento incluído).
    await clearListenCapture();
    const replayPageTab = await browser.newPage();
    await replayPageTab.goto(`${origin}/page?aba=replay-pagina`);
    const replayPageTabId = await getTabId('aba=replay-pagina');
    await setRecListen(replayPageTabId, 'page');
    await delay(400);
    const runReplayCalls = (page, base, isMissingCalled = true) => page.evaluate(async (b, callMissing) => {
      const read = async (url, init) => {
        try {
          return await (await fetch(url, init)).json();
        } catch {
          return 'erro';
        }
      };
      return {
        items: await read(`${b}/replay/api/items`),
        c1: await read(`${b}/replay/api/counter`), c2: await read(`${b}/replay/api/counter`), c3: await read(`${b}/replay/api/counter`),
        a: await read(`${b}/replay/api/search`, { method: 'POST', body: JSON.stringify({ q: 'a' }) }),
        b: await read(`${b}/replay/api/search`, { method: 'POST', body: JSON.stringify({ q: 'b' }) }),
        clock: await read(`${b}/replay/api/clock`),
        missing: callMissing ? await read(`${b}/replay/api/nao-gravado`) : undefined,
      };
    }, base, isMissingCalled);
    const recordedCalls = await runReplayCalls(replayPageTab, recOrigin, false);
    await delay(700);
    await setRecListen(replayPageTabId, 'page', false);
    await saveListenAsRecording('Replay página');

    await clearListenCapture();
    const replayCdpTab = await browser.newPage();
    await replayCdpTab.goto(`${recOrigin}/replay/page?aba=replay-cdp`);
    const replayCdpTabId = await getTabId('aba=replay-cdp');
    await setRecListen(replayCdpTabId, 'cdp');
    await delay(800);
    await replayCdpTab.reload();
    await replayCdpTab.waitForFunction(() => document.title === 'pronto', { timeout: 8000 }).catch(() => undefined);
    await delay(1000);
    await setRecListen(replayCdpTabId, 'cdp', false);
    await delay(300);
    await saveListenAsRecording('Replay completo');

    // 6) Criar os replays pela tela (estrito, casando pelo body) e ver o relatório.
    await recPanel.goto(`chrome-extension://${extensionId}/panel.html?view=recordings`);
    await delay(800);
    const createReplayFor = async (recordingName) => {
      await recPanel.evaluate((name) => [...document.querySelectorAll('.recordings-item')].find((item) => item.textContent.includes(name))?.click(), recordingName);
      await delay(300);
      await recPanel.click('[data-action="open-replay"]');
      await recPanel.waitForSelector('[data-field="replay-form"]', { timeout: 3000 });
      const form = await recPanel.evaluate(() => ({
        engine: document.querySelector('[data-field="replay-engine"]')?.value,
        strict: document.querySelector('[data-field="replay-strict"]')?.checked,
        body: document.querySelector('[data-field="replay-body"]')?.checked,
      }));
      await recPanel.click('[data-action="create-replay"]');
      await recPanel.waitForSelector('[data-field="replay-report"]', { timeout: 5000 });
      const report = await recPanel.evaluate(() => ({
        summary: document.querySelector('[data-field="replay-summary"]')?.textContent ?? '',
        warnings: document.querySelector('[data-field="replay-warnings"]')?.textContent ?? '',
        skipped: document.querySelector('[data-field="replay-skipped"]')?.textContent ?? '',
      }));
      return { form, report };
    };
    const pageReplay = await createReplayFor('Replay página');
    await recPanel.screenshot({ path: path.join(screenshotDir, 'replay-criar.png') });
    const readReplayState = async () => {
      const { 'webhutt.rules': rules = [], 'webhutt.groups': groups = [] } = await worker.evaluate(() => chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']));
      return { rules, groups };
    };
    const afterPageReplay = await readReplayState();
    const pageGroup = afterPageReplay.groups.find((group) => group.name === 'Replay offline: Replay página');
    const pageRules = afterPageReplay.rules.filter((rule) => rule.groupId === pageGroup?.id);
    // "Ligar replay" liga o grupo; "Desligar replay" desliga (o teste offline liga de novo abaixo).
    await recPanel.click('[data-action="toggle-replay"]');
    await delay(400);
    const toggledOn = {
      enabled: (await readReplayState()).groups.find((group) => group.id === pageGroup?.id)?.enabled,
      label: await recPanel.$eval('[data-action="toggle-replay"]', (el) => el.textContent.trim()),
    };
    await recPanel.click('[data-action="toggle-replay"]');
    await delay(400);
    const toggledOff = (await readReplayState()).groups.find((group) => group.id === pageGroup?.id)?.enabled;
    check('replay: "Ligar replay" liga o grupo e vira "Desligar replay"; clicar de novo desliga',
      toggledOn.enabled === true && toggledOn.label === 'Desligar replay' && toggledOff === false, JSON.stringify({ toggledOn, toggledOff }));
    check('replay: motor página sugerido, estrito e casando pelo body; grupo desligado com uma regra por chamada + "falhar o resto"',
      pageReplay.form.engine === 'page' && pageReplay.form.strict && pageReplay.form.body && pageGroup?.enabled === false
        && pageRules.length === 6 && pageRules.at(-1)?.mode === 'fail' && pageRules.at(-1)?.match.url === `${recOrigin}/`
        && pageRules.filter((rule) => rule.match.bodyContains).length === 2
        && pageRules.find((rule) => rule.match.url.endsWith('/counter'))?.sequence?.steps.length === 2
        && pageReplay.report.summary.includes('6 regra(s)') && pageReplay.report.warnings.includes('datas/horas'),
      JSON.stringify({ pageReplay, pageRules: pageRules.map((rule) => [rule.mode, rule.match.url, rule.match.bodyContains, rule.sequence?.steps.length]) }));
    const cdpReplay = await createReplayFor('Replay completo');
    const afterCdpReplay = await readReplayState();
    const cdpGroup = afterCdpReplay.groups.find((group) => group.name === 'Replay offline: Replay completo');
    const cdpRules = afterCdpReplay.rules.filter((rule) => rule.groupId === cdpGroup?.id);
    check('replay: gravação com documento sugere o motor completo (CDP) e inclui o HTML',
      cdpReplay.form.engine === 'cdp' && cdpRules.length >= 6 && cdpRules.every((rule) => rule.engine === 'cdp')
        && cdpRules.some((rule) => rule.match.url === `${recOrigin}/replay/page?aba=replay-cdp`),
      JSON.stringify({ cdpReplay, cdpRules: cdpRules.map((rule) => [rule.mode, rule.match.url, rule.response.body?.content, rule.sequence?.steps.map((step) => step.body.content)]) }));

    // 7) Servidor fora do ar: sem replay a chamada falha; com o replay (motor página) a aba funciona.
    await new Promise((resolve) => { recServer.close(resolve); recServer.closeAllConnections(); });
    const offlinePage = await browser.newPage();
    await offlinePage.goto(`${origin}/page?aba=replay-offline`);
    const withoutReplay = await runReplayCalls(offlinePage, recOrigin);
    await worker.evaluate((groupId) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((group) => (group.id === groupId ? { ...group, enabled: true } : group)),
    })), pageGroup?.id);
    await delay(500);
    await offlinePage.bringToFront();
    await offlinePage.reload();
    await delay(500);
    const withPageReplay = await runReplayCalls(offlinePage, recOrigin);
    check('replay offline (motor página): com o servidor fora do ar a aba recebe as respostas gravadas, em sequência e pelo body',
      withoutReplay.items === 'erro'
        && JSON.stringify(withPageReplay.items) === JSON.stringify(recordedCalls.items)
        && withPageReplay.c1?.n === 1 && withPageReplay.c2?.n === 2 && withPageReplay.c3?.n === 3 && recordedCalls.c3?.n === 3
        && withPageReplay.a?.results?.[0] === 'alfa' && withPageReplay.b?.results?.[0] === 'beta'
        && withPageReplay.clock?.now === recordedCalls.clock?.now && withPageReplay.missing === 'erro',
      JSON.stringify({ withoutReplay: withoutReplay.items, recordedCalls, withPageReplay }));
    await worker.evaluate((groupId) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((group) => (group.id === groupId ? { ...group, enabled: false } : group)),
    })), pageGroup?.id);

    // Motor completo: o documento também vem do replay (o servidor nem existe mais).
    await worker.evaluate((groupId) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((group) => (group.id === groupId ? { ...group, enabled: true } : group)),
    })), cdpGroup?.id);
    await delay(1200);
    const cdpOfflineTab = await browser.newPage();
    await delay(800);
    await cdpOfflineTab.goto(`${recOrigin}/replay/page?aba=replay-cdp`).catch(() => undefined);
    let isCdpPageReady = await cdpOfflineTab.waitForFunction(() => document.title === 'pronto', { timeout: 6000 }).then(() => true).catch(() => false);
    if (!isCdpPageReady) {
      // A 1ª navegação pode sair antes de o debugger prender a aba nova: recarrega uma vez.
      await cdpOfflineTab.reload().catch(() => undefined);
      isCdpPageReady = await cdpOfflineTab.waitForFunction(() => document.title === 'pronto', { timeout: 6000 }).then(() => true).catch(() => false);
    }
    const cdpOffline = await cdpOfflineTab.evaluate(() => ({ title: document.title, out: document.getElementById('out')?.textContent ?? '' })).catch((e) => ({ error: e.message }));
    let cdpOut = {};
    try {
      cdpOut = JSON.parse(cdpOffline.out);
    } catch {
      // checado abaixo
    }
    // A ordem da sequência no CDP depende de quando o contador da aba zera (status "loading"): confere as duas respostas gravadas.
    check('replay offline (motor completo/CDP): o HTML, as duas respostas gravadas da chamada repetida e os POSTs por body vêm do replay com o servidor fora do ar',
      cdpOffline.title === 'pronto' && cdpOut.items?.items?.length === 2 && [cdpOut.c1?.n, cdpOut.c2?.n].sort().join() === '1,2'
        && cdpOut.a?.results?.[0] === 'alfa' && cdpOut.b?.results?.[0] === 'beta' && !cdpOut.error,
      JSON.stringify({ ...cdpOffline, isCdpPageReady }));
    await cdpOfflineTab.close();
    check('gravações: sem erros de JavaScript no painel', recErrors.length === 0, recErrors.join(' | '));

    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.apiCollections', 'webhutt.environments']));
    await setRules([]);
    for (const page of [cmpPage, replayPageTab, replayCdpTab, offlinePage, recPanel]) await page.close().catch(() => undefined);
  }

  // ── Exportar e compartilhar: código de teste (MSW/Playwright/Cypress/Puppeteer), link de cenário pelo site
  //    (content script em web.huttbr.com/importar → painel pergunta → grupo desligado; regras nos motores página e CDP)
  //    e coleções do Postman/Insomnia (importar com relatório, variáveis ao Enviar, exportar) ──
  {
    const shotDir = process.env.SCREENSHOT_DIR ?? screenshotDir;
    const shareErrors = [];
    const shareNativeDialogs = [];
    const watchPage = (page) => {
      page.on('pageerror', (e) => shareErrors.push(e.message));
      page.on('dialog', (dialog) => { shareNativeDialogs.push(dialog.type()); void dialog.dismiss(); });
    };
    const shareGroupId = crypto.randomUUID();
    const pageRule = makeRule({
      name: 'share página', groupId: shareGroupId, mode: 'mock', match: { url: '/api/share-page', matchType: 'contains', methods: ['GET'] },
      response: { status: 201, headers: [{ name: 'Content-Type', value: 'application/json' }], body: { type: 'replace', content: '{"via":"page","cpf":"123.456.789-09"}' } },
    });
    const cdpRule = makeRule({
      name: 'share CDP', groupId: shareGroupId, engine: 'cdp', mode: 'mock', match: { url: '/api/share-cdp', matchType: 'contains', methods: [] },
      response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: { type: 'replace', content: '{"via":"cdp"}' } },
    });
    const scriptRule = makeRule({
      name: 'share script', groupId: shareGroupId, mode: 'modify', match: { url: '/api/share-script', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'script', code: 'return { ...response.json, hacked: true };' } },
    });
    await worker.evaluate((groupId) => chrome.storage.local.set({
      'webhutt.groups': [{ id: groupId, name: 'Checkout QA', enabled: false, collapsed: false, createdAt: Date.now() }],
    }), shareGroupId);
    await setRules([pageRule, cdpRule, scriptRule]);

    // 1. Código de teste pelo editor: abas por ferramenta (teclado), código da regra e foco que volta ao fechar.
    const codePanel = await browser.newPage();
    watchPage(codePanel);
    await codePanel.setViewport({ width: 1400, height: 950 });
    await codePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${pageRule.id}`);
    await codePanel.waitForSelector('[data-action="rule-test-code"]', { timeout: 5000 });
    await codePanel.click('[data-action="rule-test-code"]');
    await codePanel.waitForSelector('dialog.test-code-dialog[open]', { timeout: 3000 });
    const readCode = () => codePanel.evaluate(() => ({
      code: document.querySelector('.test-code-output')?.textContent ?? '',
      selected: document.querySelector('.test-code-tabs [aria-selected="true"]')?.textContent,
      focused: document.activeElement?.getAttribute('data-tool'),
      status: document.querySelector('[data-test-code-status]')?.textContent ?? '',
      checked: [...document.querySelectorAll('.test-code-rule input:checked')].length,
    }));
    const mswCode = await readCode();
    await codePanel.keyboard.press('ArrowRight');
    await delay(80);
    const playwrightCode = await readCode();
    await codePanel.keyboard.press('ArrowRight');
    await delay(80);
    const cypressCode = await readCode();
    await codePanel.keyboard.press('End');
    await delay(80);
    const puppeteerCode = await readCode();
    await codePanel.screenshot({ path: path.join(shotDir, 'export-codigo-teste.png') });
    check('código de teste: MSW, Playwright, Cypress e Puppeteer da regra aberta, trocando a aba pelo teclado',
      mswCode.selected === 'MSW' && mswCode.checked === 1 && mswCode.code.includes("from 'msw'") && mswCode.code.includes('http.get(/\\/api\\/share-page/')
        && mswCode.code.includes('status: 201')
        && playwrightCode.selected === 'Playwright' && playwrightCode.focused === 'playwright' && playwrightCode.code.includes('route.fulfill(')
        && cypressCode.selected === 'Cypress' && cypressCode.code.includes('cy.intercept(') && cypressCode.code.includes('req.reply(')
        && puppeteerCode.selected === 'Puppeteer' && puppeteerCode.code.includes('setRequestInterception(true)'),
      JSON.stringify({ msw: mswCode.code.slice(0, 300), status: mswCode.status, tabs: [playwrightCode.selected, cypressCode.selected, puppeteerCode.selected] }));
    // Marcar todas: o código JS da regra "share script" vira comentário de "sem equivalente".
    await codePanel.evaluate(() => {
      document.querySelector('.test-code-selection').open = true;
      [...document.querySelectorAll('.test-code-selection-actions button')][0].click();
    });
    await delay(100);
    const allCode = await readCode();
    check('código de teste: marcar todas inclui as 3 regras e comenta o que não tem equivalente (código JS)',
      allCode.checked === 3 && allCode.code.includes('share script') && /Sem equivalente:.*JS/.test(allCode.code) && allCode.status.includes('3 regra'),
      allCode.status);
    await codePanel.keyboard.press('Escape');
    await delay(150);
    const afterCodeClose = await codePanel.evaluate(() => ({
      isOpen: !!document.querySelector('dialog.test-code-dialog'), focus: document.activeElement?.getAttribute('data-action'),
    }));
    check('código de teste: Esc fecha e o foco volta ao botão do editor', !afterCodeClose.isOpen && afterCodeClose.focus === 'rule-test-code',
      JSON.stringify(afterCodeClose));

    // 2. Link do grupo pelo menu ⋯: máscara LGPD, aviso do código JS e o link no fragmento de web.huttbr.com/importar.
    await codePanel.click(`[data-focus-key="group-menu:${shareGroupId}"]`);
    await codePanel.waitForSelector('[data-action="group-share-link"]', { timeout: 3000 });
    await codePanel.click('[data-action="group-share-link"]');
    await codePanel.waitForSelector('dialog.share-link-dialog[open] [data-share-link]', { timeout: 5000 });
    const shareDialog = await codePanel.evaluate(() => ({
      link: document.querySelector('[data-share-link]').value,
      text: document.querySelector('dialog.share-link-dialog').textContent,
      focus: document.activeElement?.getAttribute('data-action'),
    }));
    await codePanel.screenshot({ path: path.join(shotDir, 'export-link-gerado.png') });
    check('link: gera web.huttbr.com/importar#1.… com aviso de código JS e máscara LGPD',
      /^https:\/\/web\.huttbr\.com\/importar#1\.[A-Za-z0-9_-]+$/.test(shareDialog.link) && shareDialog.text.includes('código JS')
        && shareDialog.text.includes('LGPD') && shareDialog.focus === 'copy-share-link',
      JSON.stringify({ length: shareDialog.link.length, focus: shareDialog.focus }));
    await codePanel.click('[data-action="close-share-link"]');
    await codePanel.close();

    // 3. Abrir o link: a página do site (dist-site, servida pela interceptação) com a extensão instalada mostra o botão;
    //    o clique abre o painel com a confirmação (o que vem, código JS destacado e desmarcado).
    const siteBuild = spawnSync(process.execPath, ['scripts/build-site.mjs'], { encoding: 'utf8' });
    check('link: o site gera a página /importar nos dois idiomas', siteBuild.status === 0, siteBuild.stderr?.slice(0, 300));
    const siteFiles = { '/importar': 'dist-site/importar.html', '/pt-BR/importar': 'dist-site/pt-BR/importar.html', '/styles.css': 'dist-site/styles.css' };
    const sitePage = await browser.newPage();
    watchPage(sitePage);
    await sitePage.evaluateOnNewDocument(() => Object.defineProperty(navigator, 'language', { get: () => 'en-US' }));
    await sitePage.setRequestInterception(true);
    sitePage.on('request', async (request) => {
      const url = new URL(request.url());
      if (url.host !== 'web.huttbr.com') return request.continue();
      const file = siteFiles[url.pathname];
      if (!file) return request.respond({ status: 404, body: '' });
      const body = await readFile(file);
      return request.respond({ status: 200, contentType: file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8', body });
    });
    await sitePage.goto(shareDialog.link, { waitUntil: 'domcontentloaded' });
    await sitePage.waitForSelector('html[data-webhuttbr-extension="installed"]', { timeout: 5000 }).catch(() => null);
    const siteState = await sitePage.evaluate(() => ({
      installed: document.documentElement.getAttribute('data-webhuttbr-extension'),
      buttonVisible: !!document.querySelector('button[data-webhuttbr-import]')?.offsetParent,
      missingHidden: document.querySelector('[data-webhuttbr-missing]')?.hidden,
    }));
    await sitePage.screenshot({ path: path.join(shotDir, 'export-site-importar.png') });
    check('link: na página /importar a extensão aparece instalada (botão visível, instruções escondidas)',
      siteState.installed === 'installed' && siteState.buttonVisible && siteState.missingHidden === true, JSON.stringify(siteState));
    await sitePage.click('button[data-webhuttbr-import]');
    // O service worker abre um painel novo (ou reaproveita um já aberto): vale o que mostrar a confirmação.
    let importPanel;
    for (let attempt = 0; attempt < 50 && !importPanel; attempt++) {
      await delay(150);
      for (const candidate of (await browser.pages()).filter((p) => p.url().includes('/panel.html'))) {
        if (await candidate.$('dialog.share-import-dialog[open]').catch(() => null)) importPanel = candidate;
      }
    }
    if (importPanel) {
      watchPage(importPanel);
      await importPanel.setViewport({ width: 1400, height: 950 });
    }
    const isConfirmOpen = !!importPanel;
    const confirmState = isConfirmOpen ? await importPanel.evaluate(() => ({
      rules: document.querySelectorAll('.share-rule').length,
      scripts: document.querySelectorAll('.share-rule [data-has-script]').length,
      scriptChecked: document.querySelector('[data-action="include-shared-scripts"]')?.checked,
      confirm: document.querySelector('[data-action="confirm-shared-import"]')?.textContent,
      focus: document.activeElement?.getAttribute('data-action'),
      url: location.search,
    })) : null;
    if (isConfirmOpen) await importPanel.screenshot({ path: path.join(shotDir, 'export-link-confirmar.png') });
    check('link: o painel abre com a confirmação, 3 regras, a de código JS destacada e desmarcada',
      confirmState?.rules === 3 && confirmState.scripts === 1 && confirmState.scriptChecked === false && confirmState.confirm === 'Importar 2 regra(s)'
        && confirmState.focus === 'confirm-shared-import' && !confirmState.url.includes('sharedImport'),
      JSON.stringify(confirmState));
    if (isConfirmOpen) await importPanel.click('[data-action="confirm-shared-import"]');
    await delay(500);
    const afterShare = await worker.evaluate(async () => ({
      ...(await chrome.storage.local.get(['webhutt.rules', 'webhutt.groups'])),
      pending: (await chrome.storage.session.get('webhutt.sharedScenarioImport'))['webhutt.sharedScenarioImport'],
    }));
    const sharedGroup = afterShare['webhutt.groups'].find((g) => g.name === 'Compartilhado — Checkout QA');
    const sharedRules = afterShare['webhutt.rules'].filter((r) => r.groupId === sharedGroup?.id);
    const sharedPageRule = sharedRules.find((r) => r.name === 'share página');
    check('link: importa num grupo novo desligado, sem a regra de código JS, com a máscara LGPD e sem payload pendente',
      sharedGroup?.enabled === false && sharedRules.length === 2 && !sharedRules.some((r) => r.name === 'share script')
        && sharedPageRule?.response.body.content === '{"via":"page","cpf":"123.***.***-09"}' && afterShare.pending === undefined,
      JSON.stringify({ group: sharedGroup, rules: sharedRules.map((r) => r.name) }));

    // As regras importadas funcionam nos dois motores depois de ligar o grupo (o original fica desligado).
    await worker.evaluate((id) => chrome.storage.local.get('webhutt.groups').then((data) => chrome.storage.local.set({
      'webhutt.groups': data['webhutt.groups'].map((g) => (g.id === id ? { ...g, enabled: true } : g)),
    })), sharedGroup?.id);
    const sharePage = await browser.newPage();
    watchPage(sharePage);
    await sharePage.goto(`${origin}/page`);
    await delay(800); // reconciliação: o debugger conecta na aba nova
    await sharePage.reload();
    await delay(300);
    const viaPage = await fetchJson(sharePage, '/api/share-page').catch((e) => ({ error: e.message }));
    const viaCdp = await fetchJson(sharePage, '/api/share-cdp').catch((e) => ({ error: e.message }));
    check('link: regras importadas aplicadas pelo motor página e pelo CDP', viaPage.via === 'page' && viaCdp.via === 'cdp',
      JSON.stringify({ viaPage, viaCdp, settings: await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.settings'))['webhutt.settings']) }));
    await sharePage.close();
    await sitePage.close();
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.groups'));

    // 4. Coleções: Postman e Insomnia reais (pastas, variáveis, auth, relatório) e Enviar trocando {{vars.x}}/{{env.x}}.
    const collectionsPanel = importPanel ?? await browser.newPage();
    if (!importPanel) watchPage(collectionsPanel);
    await worker.evaluate(() => chrome.storage.local.remove('webhutt.apiCollections'));
    await collectionsPanel.goto(`chrome-extension://${extensionId}/panel.html?view=collections`);
    await delay(400);
    await (await collectionsPanel.$('#import-collection-file')).uploadFile(path.resolve('tests/fixtures/collections/loja.postman_collection.json'));
    const postmanReport = await collectionsPanel.waitForSelector('dialog.import-report-dialog[open]', { timeout: 3000 })
      .then(() => collectionsPanel.$eval('dialog.import-report-dialog', (d) => d.textContent)).catch(() => '');
    await collectionsPanel.screenshot({ path: path.join(shotDir, 'export-postman-relatorio.png') });
    await collectionsPanel.click('[data-action="close-import-report"]').catch(() => {});
    await (await collectionsPanel.$('#import-collection-file')).uploadFile(path.resolve('tests/fixtures/collections/loja.insomnia.json'));
    const insomniaReport = await collectionsPanel.waitForSelector('dialog.import-report-dialog[open]', { timeout: 3000 })
      .then(() => collectionsPanel.$eval('dialog.import-report-dialog', (d) => d.textContent)).catch(() => '');
    await collectionsPanel.click('[data-action="close-import-report"]').catch(() => {});
    await delay(300);
    const importedCollections = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.apiCollections'))['webhutt.apiCollections'] ?? []);
    const postmanCollection = importedCollections.find((c) => c.name === 'Loja API');
    const insomniaCollection = importedCollections.find((c) => c.name === 'Loja (Insomnia)');
    const listText = await collectionsPanel.$eval('#collection-list', (el) => el.textContent);
    check('coleções: importa Postman v2.1 e Insomnia v4 com pastas, variáveis e auth; o relatório lista o que ficou de fora',
      postmanCollection?.requests.length === 8 && postmanCollection.variables?.length === 2
        && postmanCollection.requests.find((r) => r.name === 'Login')?.folder?.[0] === 'Conta'
        && insomniaCollection?.requests.length === 4 && insomniaCollection.variables?.some((v) => v.name === 'baseUrl')
        && postmanReport.includes('OAuth') && insomniaReport.includes('Produção') && listText.includes('Conta / Login'),
      JSON.stringify({ postman: postmanCollection?.requests.length, insomnia: insomniaCollection?.requests.length, postmanReport: postmanReport.slice(0, 200) }));

    // Enviar: {{vars.baseUrl}} da coleção e {{env.token}} do ambiente ativo trocados antes de sair.
    const envId = crypto.randomUUID();
    const sendRequestId = crypto.randomUUID();
    await worker.evaluate(({ origin: o, envId: id, requestId }) => chrome.storage.local.set({
      'webhutt.environments': [{ id, name: 'QA', variables: [{ name: 'token', value: 'tok-env' }] }],
      'webhutt.activeEnvironmentId': id,
      'webhutt.apiCollections': [{
        id: 'col-vars', name: 'Com variáveis', variables: [{ name: 'baseUrl', value: o }],
        requests: [{ id: requestId, name: 'Inspecionar', folder: ['API'], request: {
          url: '{{vars.baseUrl}}/api/inspect', method: 'GET', headers: [{ name: 'X-Custom', value: '{{env.token}}' }],
        } }],
      }],
    }), { origin, envId, requestId: sendRequestId });
    await collectionsPanel.reload();
    await delay(400);
    await collectionsPanel.click(`.collection-request-row[data-request-id="${sendRequestId}"]`);
    await collectionsPanel.waitForSelector('[data-shortcut="send-saved-request"]', { timeout: 3000 });
    await collectionsPanel.click('[data-shortcut="send-saved-request"]');
    await collectionsPanel.waitForSelector('.collection-response', { timeout: 5000 }).catch(() => null);
    const sentText = await collectionsPanel.$eval('#collection-editor', (el) => el.textContent).catch(() => '');
    check('coleções: Enviar troca {{vars.baseUrl}} (coleção) e {{env.token}} (ambiente ativo)',
      sentText.includes('200') && sentText.includes('tok-env'), sentText.slice(0, 300));

    // Variáveis pelo menu ⋯ e exportar para Postman/Insomnia (toast com a contagem).
    await collectionsPanel.click('[data-focus-key="collection-menu:col-vars"]');
    await collectionsPanel.waitForSelector('[data-action="collection-variables"]', { timeout: 3000 });
    await collectionsPanel.click('[data-action="collection-variables"]');
    const variablesDialog = await collectionsPanel.waitForSelector('dialog.group-variables-dialog[open]', { timeout: 3000 })
      .then(() => collectionsPanel.$eval('dialog.group-variables-dialog', (d) => d.textContent)).catch(() => '');
    check('coleções: o menu ⋯ abre as variáveis da coleção', variablesDialog.includes('Com variáveis') && variablesDialog.includes('{{vars.nome}}'),
      variablesDialog.slice(0, 200));
    await collectionsPanel.keyboard.press('Escape');
    await delay(150);
    await collectionsPanel.click('[data-focus-key="collection-menu:col-vars"]');
    await collectionsPanel.waitForSelector('[data-action="export-postman"]', { timeout: 3000 });
    await collectionsPanel.click('[data-action="export-postman"]');
    const exportToast = await collectionsPanel.waitForFunction(() => [...document.querySelectorAll('.toast')].some((toast) => toast.textContent.includes('Postman')), { timeout: 3000 })
      .then(() => true).catch(() => false);
    check('coleções: exportar para o Postman avisa no toast', exportToast);
    check('exportar/compartilhar: sem erros de JavaScript', shareErrors.length === 0, shareErrors.join(' | '));
    check('exportar/compartilhar: nenhuma janela nativa do navegador', shareNativeDialogs.length === 0, shareNativeDialogs.join(', '));
    await collectionsPanel.close();
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.apiCollections', 'webhutt.environments', 'webhutt.activeEnvironmentId']));
  }

  // ── Editor de código (CodeMirror), biblioteca de respostas (referência nos dois motores) e arquivo local sempre atualizado ──
  {
    const shotDir = process.env.ROUND3_SHOTS ?? screenshotDir;
    const codeErrors = [];
    const pageLib = await browser.newPage();
    await pageLib.goto(`${origin}/page?biblioteca=1`);
    const fetchText = (page, url) => page.evaluate(async (u) => {
      const response = await fetch(u);
      return { status: response.status, header: response.headers.get('x-lib'), body: await response.text() };
    }, url);
    const saveLibrary = (entries) => worker.evaluate((e) => chrome.storage.local.set({ 'webhutt.responseLibrary': e }), entries);
    const getSavedRules = () => worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    const libEntry = (version) => ({
      id: 'lib-admin', name: 'Usuário admin', tags: ['admin'], body: `{"role":"admin","v":${version}}`, status: 201,
      headers: [{ name: 'X-Lib', value: 'sim' }], createdAt: 1, updatedAt: Date.now(),
    });

    // 1. Biblioteca por referência: a regra segue a entrada (body, status e headers) e muda quando ela muda, nos dois motores.
    await saveLibrary([libEntry(1)]);
    const makeLibRule = (engine) => makeRule({
      name: `biblioteca ${engine}`, engine, mode: 'mock', match: { url: '/api/biblioteca', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: 'cópia velha', libraryEntryId: 'lib-admin' } },
    });
    await setRules([makeLibRule('page')]);
    await pageLib.reload();
    await delay(300);
    const libPage1 = await fetchText(pageLib, '/api/biblioteca');
    await saveLibrary([libEntry(2)]);
    await delay(400);
    const libPage2 = await fetchText(pageLib, '/api/biblioteca');
    check('page/biblioteca: regra por referência usa body, status e headers da entrada e acompanha a mudança na biblioteca',
      libPage1.status === 201 && libPage1.header === 'sim' && libPage1.body === '{"role":"admin","v":1}' && libPage2.body === '{"role":"admin","v":2}',
      JSON.stringify({ libPage1, libPage2 }));
    await setRules([makeLibRule('cdp')]);
    await delay(800);
    const libCdp2 = await fetchText(pageLib, '/api/biblioteca');
    await saveLibrary([libEntry(3)]);
    await delay(400);
    const libCdp3 = await fetchText(pageLib, '/api/biblioteca');
    check('cdp/biblioteca: regra por referência usa a entrada e acompanha a mudança na biblioteca',
      libCdp2.status === 201 && libCdp2.header === 'sim' && libCdp2.body.includes('"v":2') && libCdp3.body.includes('"v":3'),
      JSON.stringify({ libCdp2, libCdp3 }));

    // 2. Tela Respostas: "usada em 1 regra", editar o body no editor de código salva sozinho e a página vê na hora.
    const libPanel = await browser.newPage();
    await libPanel.setViewport({ width: 1400, height: 1000 });
    libPanel.on('pageerror', (e) => codeErrors.push(`biblioteca: ${e.message}`));
    await libPanel.goto(`chrome-extension://${extensionId}/panel.html?view=library`);
    await libPanel.waitForSelector('[data-library-entry="lib-admin"]', { timeout: 5000 });
    await libPanel.click('[data-library-entry="lib-admin"]');
    await setCodeFieldValue(libPanel, '[data-code-field="library-body"]', '{"role":"admin","v":4}');
    await delay(1200);
    const libView = await libPanel.evaluate(() => ({
      railActive: document.querySelector('.rail-item[data-view="library"]')?.getAttribute('aria-current'),
      usage: document.querySelector('[data-library-entry="lib-admin"] .library-usage')?.textContent ?? '',
      detail: document.querySelector('.library-usage-detail')?.dataset.libraryUsage,
      status: document.querySelector('.library-autosave-status')?.textContent ?? '',
    }));
    const libCdp4 = await fetchText(pageLib, '/api/biblioteca');
    check('UI/biblioteca: tela Respostas no rail, "usada em 1 regra(s)", edição no editor salva sozinha e chega à página',
      libView.railActive === 'page' && libView.usage.includes('1') && libView.detail === '1' && libView.status === 'Salvo' && libCdp4.body.includes('"v":4'),
      JSON.stringify({ libView, libCdp4 }));
    await libPanel.screenshot({ path: path.join(shotDir, 'editor-biblioteca.png') });

    // 3. Editor de regra: lazy load do CodeMirror, digitar, autocompletar {{cp → {{cpf}}, erro de JSON na linha, Esc+Tab sai.
    const plainRule = makeRule({
      name: 'editor de código', mode: 'mock', match: { url: '/api/editor-codigo', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '' } },
    });
    await setRules([plainRule]);
    const codePanel = await browser.newPage();
    await codePanel.setViewport({ width: 1400, height: 1000 });
    codePanel.on('pageerror', (e) => codeErrors.push(`editor: ${e.message}`));
    await codePanel.goto(`chrome-extension://${extensionId}/panel.html?view=log`);
    await delay(400);
    const isLoadedBeforeField = await codePanel.evaluate(() => !!document.querySelector('script[src="code-editor.js"]') || !!window.webHuttBrCodeEditor);
    await codePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${plainRule.id}`);
    await codePanel.waitForSelector('.editor-steps [data-step="response"]', { timeout: 5000 });
    await openEditorStep(codePanel, 'response');
    await waitForCodeField(codePanel, '[data-code-field="body-replace"]');
    const editorInfo = await codePanel.evaluate(() => {
      const content = document.querySelector('[data-code-field="body-replace"] .cm-content');
      return {
        label: content?.getAttribute('aria-label'), hint: !!document.getElementById(content?.getAttribute('aria-describedby') ?? '-'),
        lineNumbers: !!document.querySelector('[data-code-field="body-replace"] .cm-lineNumbers'),
        background: getComputedStyle(document.querySelector('[data-code-field="body-replace"] .cm-editor')).backgroundColor,
      };
    });
    check('UI/editor de código: CodeMirror só carrega quando aparece um campo de código, com nome acessível, numeração e tema da paleta',
      !isLoadedBeforeField && !!editorInfo.label && editorInfo.hint && editorInfo.lineNumbers && editorInfo.background !== 'rgba(0, 0, 0, 0)',
      JSON.stringify({ isLoadedBeforeField, editorInfo }));
    await codePanel.click('[data-code-field="body-replace"] .cm-content');
    await codePanel.keyboard.type('{"doc": {{cp');
    await codePanel.waitForSelector('.cm-tooltip-autocomplete li', { timeout: 3000 }).catch(() => undefined);
    const completions = await codePanel.$$eval('.cm-tooltip-autocomplete li', (items) => items.map((item) => item.textContent));
    // O CodeMirror ignora o Enter nos primeiros 75 ms da lista (evita aceitar sem querer).
    await delay(200);
    await codePanel.keyboard.press('Enter');
    await delay(100);
    const completed = await getCodeFieldValue(codePanel, '[data-code-field="body-replace"]');
    check('UI/editor de código: digitar {{cp sugere {{cpf}} (dados BR) e Enter completa sem chaves sobrando',
      completions[0]?.startsWith('{{cpf}}') && completed === '{"doc": {{cpf}}}', JSON.stringify({ completions: completions.slice(0, 5), completed }));
    await setCodeFieldValue(codePanel, '[data-code-field="body-replace"]', '{\n  "a": 1,\n  "b": ,\n  "c": 3\n}');
    await codePanel.waitForSelector('[data-code-field="body-replace"] .cm-lintRange-error', { timeout: 3000 }).catch(() => undefined);
    const lint = await codePanel.evaluate(() => {
      const field = document.querySelector('[data-code-field="body-replace"]');
      const range = field.querySelector('.cm-lintRange-error');
      const marker = field.querySelector('.cm-lint-marker-error');
      const lines = [...field.querySelectorAll('.cm-line')];
      return {
        line: range ? lines.indexOf(range.closest('.cm-line')) + 1 : 0, marker: !!marker,
        badge: document.querySelector('.json-live-badge')?.textContent ?? '',
      };
    });
    check('UI/editor de código: JSON inválido sublinha o erro na linha 3 e marca a linha no gutter', lint.line === 3 && lint.marker && lint.badge.includes('inválido'),
      JSON.stringify(lint));
    await codePanel.screenshot({ path: path.join(shotDir, 'editor-codigo-lint.png') });
    await codePanel.click('[data-code-field="body-replace"] .cm-content');
    await codePanel.keyboard.press('Tab');
    const isStillInside = await codePanel.evaluate(() => document.activeElement?.classList.contains('cm-content'));
    await codePanel.keyboard.press('Escape');
    await codePanel.keyboard.press('Tab');
    const focusAfterEscape = await codePanel.evaluate(() => ({
      inEditor: !!document.activeElement?.closest('.cm-editor'), tag: document.activeElement?.tagName,
    }));
    check('UI/editor de código: Tab indenta dentro do editor; Esc e depois Tab sai do campo', isStillInside && !focusAfterEscape.inEditor,
      JSON.stringify({ isStillInside, focusAfterEscape }));

    // 4. "Salvar na biblioteca" e "Usar por referência" no editor de regra (salva a regra com a referência).
    await setCodeFieldValue(codePanel, '[data-code-field="body-replace"]', '{"lista": []}');
    await codePanel.$eval('.library-save-body', (button) => { button.scrollIntoView({ block: 'center' }); button.click(); });
    await codePanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
    await codePanel.type('dialog.app-dialog[open] [data-dialog-field="value"]', 'Lista vazia');
    await codePanel.click('dialog.app-dialog[open] [data-dialog-action="confirm"]');
    await delay(300);
    await codePanel.waitForSelector('dialog.app-dialog[open] [data-dialog-field="value"]', { timeout: 3000 });
    await codePanel.type('dialog.app-dialog[open] [data-dialog-field="value"]', 'vazio, lista');
    await codePanel.click('dialog.app-dialog[open] [data-dialog-action="confirm"]');
    await delay(400);
    const savedLibrary = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.responseLibrary'))['webhutt.responseLibrary']);
    const savedEntry = savedLibrary.find((entry) => entry.name === 'Lista vazia');
    await codePanel.$eval('details.library-menu > summary', (summary) => { summary.scrollIntoView({ block: 'center' }); summary.click(); });
    await delay(150);
    await codePanel.$eval(`[data-library-menu-entry="${savedEntry?.id}"] .library-use-reference`, (button) => button.click());
    await delay(1500);
    const referenced = await codePanel.evaluate(() => ({
      banner: document.querySelector('.library-reference-banner')?.textContent ?? '',
      readOnly: document.querySelector('[data-code-field="body-replace"] .cm-content')?.getAttribute('aria-readonly'),
    }));
    const [savedRule] = await getSavedRules();
    const libFromRule = await fetchText(pageLib, '/api/editor-codigo');
    check('UI/biblioteca: "Salvar na biblioteca" guarda nome e etiquetas; "Usar por referência" liga a regra (faixa, só leitura) e a página recebe o body',
      savedEntry?.body === '{"lista": []}' && savedEntry.tags.join(',') === 'vazio,lista' && referenced.banner.includes('Lista vazia') && referenced.readOnly === 'true'
        && savedRule?.response.body.libraryEntryId === savedEntry.id && libFromRule.body === '{"lista": []}',
      JSON.stringify({ savedEntry, referenced, savedBody: savedRule?.response.body, libFromRule }));
    await codePanel.close();

    // 5. Arquivo local sempre atualizado: handle simulado com OPFS (o headless não abre o seletor do sistema).
    const fileRule = makeRule({
      name: 'arquivo vivo', mode: 'mock', match: { url: '/api/arquivo-vivo', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'file', name: '', mimeType: '', dataBase64: '' } },
    });
    await setRules([fileRule]);
    // Sem rascunho pendurado da regra anterior (o painel restauraria a edição em vez de abrir esta regra).
    await worker.evaluate(() => chrome.storage.session.remove('webhutt.editorDraft'));
    const filePanel = await browser.newPage();
    await filePanel.setViewport({ width: 1400, height: 1000 });
    filePanel.on('pageerror', (e) => codeErrors.push(`arquivo: ${e.message}`));
    await filePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${fileRule.id}`);
    const writeOpfsFile = (text) => filePanel.evaluate(async (content) => {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle('vivo.json', { create: true });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
    }, text);
    await writeOpfsFile('{"v":1}');
    // Simula o seletor do sistema devolvendo o arquivo do OPFS (mesmo tipo de handle, permissão sempre concedida).
    await filePanel.evaluate(() => {
      window.showOpenFilePicker = async () => [await (await navigator.storage.getDirectory()).getFileHandle('vivo.json')];
    });
    await filePanel.waitForSelector('.editor-steps [data-step="response"]', { timeout: 5000 });
    await openEditorStep(filePanel, 'response');
    await filePanel.waitForSelector('.live-file-pick', { timeout: 6000 });
    await filePanel.$eval('.live-file-pick', (button) => { button.scrollIntoView({ block: 'center' }); button.click(); });
    await delay(1500);
    const [linkedRule] = await getSavedRules();
    const liveId = linkedRule?.response.body.liveFileId;
    await pageLib.reload();
    await delay(300);
    const live1 = await fetchText(pageLib, '/api/arquivo-vivo');
    await writeOpfsFile('{"v":2,"motor":"page"}');
    const live2 = await fetchText(pageLib, '/api/arquivo-vivo');
    check('page/arquivo vivo: regra ligada ao arquivo (handle no IndexedDB) e cada requisição lê o conteúdo atual',
      !!liveId && live1.body === '{"v":1}' && live2.body === '{"v":2,"motor":"page"}', JSON.stringify({ liveId, live1, live2 }));
    await setRules([{ ...linkedRule, engine: 'cdp' }]);
    await delay(800);
    const liveCdp2 = await fetchText(pageLib, '/api/arquivo-vivo');
    await writeOpfsFile('{"v":3,"motor":"cdp"}');
    const liveCdp3 = await fetchText(pageLib, '/api/arquivo-vivo');
    check('cdp/arquivo vivo: o service worker relê o arquivo a cada requisição', liveCdp2.body.includes('"v":2') && liveCdp3.body === '{"v":3,"motor":"cdp"}',
      JSON.stringify({ liveCdp2, liveCdp3 }));
    await delay(300);
    const liveStatus = await filePanel.evaluate(() => ({
      name: document.querySelector('.live-file-name')?.textContent ?? '',
      readAt: document.querySelector('.live-file-read-at')?.textContent ?? '',
      badge: !!document.querySelector('.live-file-badge'),
    }));
    check('UI/arquivo vivo: a regra mostra o arquivo, a última leitura e o selo "Sempre atualizado"',
      liveStatus.name === 'vivo.json' && liveStatus.readAt.includes('lido às') && liveStatus.badge, JSON.stringify(liveStatus));
    await filePanel.screenshot({ path: path.join(shotDir, 'editor-arquivo-vivo.png') });
    // Arquivo apagado: a requisição segue com a última cópia lida e a regra mostra o erro.
    await filePanel.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('vivo.json'));
    const liveAfterDelete = await fetchText(pageLib, '/api/arquivo-vivo');
    await filePanel.waitForSelector('.live-file-error', { timeout: 3000 }).catch(() => undefined);
    const liveError = await filePanel.evaluate(() => ({
      kind: document.querySelector('.live-file-status')?.dataset.liveFileError,
      text: document.querySelector('.live-file-error')?.textContent ?? '',
    }));
    check('arquivo vivo: arquivo apagado serve a última cópia lida e a regra mostra "não encontrado"',
      liveAfterDelete.body === '{"v":3,"motor":"cdp"}' && liveError.kind === 'notFound' && liveError.text.includes('não encontrado'),
      JSON.stringify({ liveAfterDelete, liveError }));
    check('editor de código/biblioteca/arquivo vivo: sem erros de JavaScript', codeErrors.length === 0, codeErrors.join(' | '));
    await filePanel.close();
    await libPanel.close();
    await pageLib.close();
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.responseLibrary', 'webhutt.liveFiles']));
    await setRules([]);
  }

  // ── Roteiros de teste (QA) e IA local: roteiro liga o cenário, abre a página, confere asserção e restaura (motores página e CDP) ──
  {
    const routineErrors = [];
    const routineGroup = { id: crypto.randomUUID(), name: 'Cenário manutenção', enabled: false, collapsed: false, createdAt: Date.now() };
    const routineRule = (engine) => makeRule({
      name: `roteiro 503 ${engine}`, engine, mode: 'mock', groupId: routineGroup.id,
      match: { url: '/api/roteiro-dados', matchType: 'contains', methods: [] },
      response: { status: 503, headers: [{ name: 'Content-Type', value: 'application/json' }], body: { type: 'replace', content: '{"erro":"manutencao","cpf":"123.456.789-09"}' } },
    });
    const routineAssertion = {
      id: crypto.randomUUID(), name: 'Dados em manutenção', enabled: false, match: { url: '/api/roteiro-dados', matchType: 'contains', methods: [] },
      checks: [{ type: 'status', statuses: '503' }], createdAt: Date.now(), updatedAt: Date.now(),
    };
    const stepId = () => crypto.randomUUID();
    const pageRoutine = {
      id: crypto.randomUUID(), name: 'Banner de manutenção', createdAt: Date.now(), updatedAt: Date.now(), steps: [
        { id: stepId(), type: 'setGroup', groupId: routineGroup.id, groupName: routineGroup.name, enabled: true },
        { id: stepId(), type: 'openUrl', url: `${origin}/roteiro-page` },
        { id: stepId(), type: 'waitForRequest', match: { url: '/api/roteiro-dados', matchType: 'contains', method: 'GET' }, timeoutMs: 5000 },
        { id: stepId(), type: 'checkAssertions', assertionIds: [routineAssertion.id] },
        { id: stepId(), type: 'expectRequest', match: { url: '/api/nunca', matchType: 'contains', method: '' }, shouldHappen: false },
        { id: stepId(), type: 'manual', instruction: 'O banner de manutenção aparece?' },
      ],
    };
    const cdpRoutine = {
      id: crypto.randomUUID(), name: 'Banner (CDP)', createdAt: Date.now(), updatedAt: Date.now(), steps: [
        { id: stepId(), type: 'setGroup', groupId: routineGroup.id, groupName: routineGroup.name, enabled: true },
        { id: stepId(), type: 'openUrl', url: `${origin}/roteiro-page?motor=cdp` },
        { id: stepId(), type: 'wait', ms: 800 },
        { id: stepId(), type: 'reloadTab' },
        { id: stepId(), type: 'waitForRequest', match: { url: '/api/roteiro-dados', matchType: 'contains', method: '' }, timeoutMs: 5000 },
      ],
    };
    await worker.evaluate((group, assertion, routines) => Promise.all([
      chrome.storage.local.set({ 'webhutt.groups': [group], 'webhutt.trafficAssertions': [assertion], 'webhutt.testRoutines': routines }),
      chrome.storage.local.remove('webhutt.testRoutineRuns'),
      chrome.storage.session.set({ 'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } } }),
    ]), routineGroup, routineAssertion, [pageRoutine, cdpRoutine]);
    await setRules([routineRule('page')]);

    const routinesPanel = await browser.newPage();
    routinesPanel.on('pageerror', (e) => routineErrors.push(e.message));
    await routinesPanel.setViewport({ width: 1400, height: 1000 });
    await routinesPanel.goto(`chrome-extension://${extensionId}/panel.html?view=routines`);
    await routinesPanel.waitForSelector('#routine-run', { timeout: 5000 });
    const routinesUi = await routinesPanel.evaluate(() => ({
      railCurrent: document.querySelector('.app-rail .rail-item[aria-current="page"]')?.dataset.view,
      items: [...document.querySelectorAll('.routine-item-name')].map((item) => item.textContent),
      steps: document.querySelectorAll('#routine-steps .routine-step').length,
      handleLabel: document.querySelector('.routine-step-handle')?.getAttribute('aria-label'),
    }));
    check('roteiros: tela no rail (?view=routines) lista os roteiros e o editor mostra os passos com alça acessível',
      routinesUi.railCurrent === 'routines' && routinesUi.items.join('|') === 'Banner de manutenção|Banner (CDP)' && routinesUi.steps === 6
        && routinesUi.handleLabel?.includes('Alt+'),
      JSON.stringify(routinesUi));

    // Teclado: Alt+↓ na alça do passo 5 desce para 6 e Alt+↑ volta (gravado no storage).
    await routinesPanel.focus('#routine-steps .routine-step:nth-child(5) .routine-step-handle');
    await routinesPanel.keyboard.down('Alt');
    await routinesPanel.keyboard.press('ArrowDown');
    await routinesPanel.keyboard.up('Alt');
    await delay(600);
    const afterMove = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.testRoutines'))['webhutt.testRoutines'][0].steps.map((s) => s.type));
    const focusAfterMove = await routinesPanel.evaluate(() => document.activeElement?.closest('.routine-step')?.querySelector('.routine-step-number')?.textContent);
    await routinesPanel.focus('#routine-steps .routine-step:nth-child(6) .routine-step-handle');
    await routinesPanel.keyboard.down('Alt');
    await routinesPanel.keyboard.press('ArrowUp');
    await routinesPanel.keyboard.up('Alt');
    await delay(600);
    const afterMoveBack = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.testRoutines'))['webhutt.testRoutines'][0].steps.map((s) => s.type));
    check('roteiros: Alt+↓/↑ reordena o passo, grava e o foco segue o passo',
      afterMove[4] === 'manual' && afterMove[5] === 'expectRequest' && focusAfterMove === '6' && afterMoveBack[4] === 'expectRequest',
      JSON.stringify({ afterMove, focusAfterMove, afterMoveBack }));

    // Rodar (motor página): liga o grupo, abre a página, espera a requisição, confere a asserção e pede o passo manual.
    await routinesPanel.click('#routine-run');
    await routinesPanel.waitForSelector('[data-focus-key="manual-pass"]', { timeout: 15000 });
    const duringRun = await routinesPanel.evaluate(() => ({
      focus: document.activeElement?.dataset.focusKey,
      instruction: document.getElementById('routine-manual-text')?.textContent,
      passed: document.querySelectorAll('.routine-results .routine-result.is-passed').length,
      cancel: !!document.querySelector('[data-focus-key="routine-cancel"]'),
      showTab: [...document.querySelectorAll('.routine-run-card button')].some((button) => button.textContent.includes('Ver a aba')),
    }));
    const groupDuringRun = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'][0].enabled);
    const bannerTab = (await browser.pages()).find((p) => p.url().includes('/roteiro-page') && !p.url().includes('motor=cdp'));
    const bannerVisible = await bannerTab?.evaluate(() => !document.getElementById('banner').hidden);
    await routinesPanel.screenshot({ path: path.join(screenshotDir, 'roteiro-execucao.png') });
    check('roteiros/página: progresso passo a passo, grupo ligado durante o roteiro e o passo manual pede Passou/Falhou (foco no Passou)',
      duringRun.focus === 'manual-pass' && duringRun.instruction === 'O banner de manutenção aparece?' && duringRun.passed === 5
        && duringRun.cancel && duringRun.showTab && groupDuringRun === true && bannerVisible === true,
      JSON.stringify({ duringRun, groupDuringRun, bannerVisible }));
    await routinesPanel.click('[data-focus-key="manual-pass"]');
    await routinesPanel.waitForFunction(() => !document.querySelector('[data-focus-key="routine-cancel"]'), { timeout: 8000 });
    await delay(300);
    const [pageRun] = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.testRoutineRuns'))['webhutt.testRoutineRuns'] ?? []);
    const restoredState = await worker.evaluate(async () => ({
      group: (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'][0].enabled,
      listen: (await chrome.storage.session.get('webhutt.listenState'))['webhutt.listenState'],
    }));
    const afterRunUi = await routinesPanel.evaluate(() => ({
      status: document.querySelector('.routine-run-card .routine-status')?.textContent.trim(),
      restored: document.querySelector('.routine-run-card .help')?.textContent,
      focus: document.activeElement?.dataset.focusKey ?? '',
      history: document.querySelectorAll('.routine-history-item').length,
      listBadge: document.querySelector('.routine-item.selected .routine-status')?.textContent.trim(),
    }));
    check('roteiros/página: passou, histórico salvo com ✓ por passo e detalhe (503 da regra), grupo e Escuta restaurados',
      pageRun?.status === 'passed' && pageRun.steps.length === 6 && pageRun.steps.every((item) => item.status === 'passed')
        && pageRun.steps[2].detail.includes('→ 503') && pageRun.steps[2].detail.includes('token=••••••') && pageRun.steps[3].detail.includes('1 asserção') && pageRun.isStateRestored
        && restoredState.group === false && restoredState.listen?.active === false
        && afterRunUi.status === 'Passou' && afterRunUi.restored.includes('voltaram') && afterRunUi.focus.startsWith('run-copy:')
        && afterRunUi.history === 1 && afterRunUi.listBadge === 'Passou',
      JSON.stringify({ pageRun, restoredState, afterRunUi }));
    await routinesPanel.screenshot({ path: path.join(screenshotDir, 'roteiro-resultado.png') });

    // Markdown do resultado (a mesma função do "Copiar Markdown"): baixado como .md.
    const markdownClient = await routinesPanel.createCDPSession();
    const routineDownloadDir = await mkdtemp(path.join(tmpdir(), 'webhutt-roteiro-'));
    await markdownClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: routineDownloadDir });
    await routinesPanel.click(`[data-focus-key="run-download:${pageRun?.id}"]`);
    let routineMarkdown = '';
    for (let attempt = 0; attempt < 20 && !routineMarkdown; attempt++) {
      await delay(150);
      const file = (await readdir(routineDownloadDir)).find((name) => name.endsWith('.md'));
      if (file) routineMarkdown = await readFile(path.join(routineDownloadDir, file), 'utf8');
    }
    check('roteiros: "Baixar .md" gera o resultado em Markdown (título, tabela com ✅ por passo)',
      routineMarkdown.includes('## Roteiro de teste: Banner de manutenção — ✅ Passou') && routineMarkdown.includes('| 6 | Manual: O banner de manutenção aparece? | ✅ Passou |'),
      routineMarkdown.slice(0, 400));
    await rm(routineDownloadDir, { recursive: true, force: true });

    // Motor CDP: a mesma regra no CDP; o roteiro recarrega a aba depois do debugger entrar.
    await setRules([routineRule('cdp')]);
    await routinesPanel.evaluate(() => [...document.querySelectorAll('.routine-item-open')].find((b) => b.textContent.includes('CDP'))?.click());
    await delay(200);
    await routinesPanel.click('#routine-run');
    await routinesPanel.waitForFunction(() => !document.querySelector('[data-focus-key="routine-cancel"]'), { timeout: 20000 });
    await delay(300);
    const [cdpRun] = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.testRoutineRuns'))['webhutt.testRoutineRuns'] ?? []);
    const cdpRestored = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'][0].enabled);
    check('roteiros/CDP: com a regra no motor CDP a requisição esperada chega com o 503 do mock e o grupo volta a desligado',
      cdpRun?.routineName === 'Banner (CDP)' && cdpRun.status === 'passed' && cdpRun.steps[4].detail.includes('→ 503') && cdpRestored === false,
      JSON.stringify({ cdpRun, cdpRestored }));

    // Cancelar no meio: passo manual cancelado e estado restaurado.
    await routinesPanel.evaluate(() => [...document.querySelectorAll('.routine-item-open')].find((b) => b.textContent.includes('Banner de manutenção'))?.click());
    await delay(200);
    await routinesPanel.click('#routine-run');
    await routinesPanel.waitForSelector('[data-focus-key="manual-pass"]', { timeout: 15000 });
    await routinesPanel.click('[data-focus-key="routine-cancel"]');
    await routinesPanel.waitForFunction(() => !document.querySelector('[data-focus-key="routine-cancel"]'), { timeout: 8000 });
    await delay(300);
    const [cancelledRun] = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.testRoutineRuns'))['webhutt.testRoutineRuns'] ?? []);
    const cancelRestored = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'][0].enabled);
    check('roteiros: Cancelar para no passo manual, marca como cancelado e restaura o grupo',
      cancelledRun?.status === 'cancelled' && cancelledRun.steps.at(-1).status === 'cancelled' && cancelRestored === false,
      JSON.stringify({ status: cancelledRun?.status, last: cancelledRun?.steps.at(-1), cancelRestored }));

    // Paleta de comandos: "Rodar roteiro: …" registrado.
    await routinesPanel.keyboard.down('Control');
    await routinesPanel.keyboard.down('Shift');
    await routinesPanel.keyboard.press('KeyP');
    await routinesPanel.keyboard.up('Shift');
    await routinesPanel.keyboard.up('Control');
    await delay(300);
    await routinesPanel.keyboard.type('rodar roteiro');
    await delay(300);
    const paletteTitles = await routinesPanel.evaluate(() => [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent));
    await routinesPanel.keyboard.press('Escape');
    check('roteiros: a paleta de comandos tem "Rodar roteiro: <nome>"',
      paletteTitles.some((title) => title.includes('Rodar roteiro: Banner de manutenção')), JSON.stringify(paletteTitles.slice(0, 6)));

    // Exportação geral leva os roteiros.
    const exportClient = await routinesPanel.createCDPSession();
    const exportDir = await mkdtemp(path.join(tmpdir(), 'webhutt-roteiro-export-'));
    await exportClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: exportDir });
    await routinesPanel.evaluate(() => document.getElementById('export-rules')?.click());
    let exported;
    for (let attempt = 0; attempt < 20 && !exported; attempt++) {
      await delay(150);
      const file = (await readdir(exportDir)).find((name) => name.endsWith('.json'));
      if (file) exported = JSON.parse(await readFile(path.join(exportDir, file), 'utf8'));
    }
    check('roteiros: a exportação geral leva os roteiros (sem o histórico)',
      exported?.testRoutines?.length === 2 && exported.testRoutines[0].steps.length === 6 && !('testRoutineRuns' in exported),
      JSON.stringify(exported?.testRoutines?.map((routine) => routine.name)));
    await rm(exportDir, { recursive: true, force: true });
    check('roteiros: sem erros de JavaScript', routineErrors.length === 0, routineErrors.join(' | '));
    await routinesPanel.close();
    for (const page of await browser.pages()) {
      if (page.url().includes('/roteiro-page')) await page.close();
    }

    // IA local sem a Prompt API (Brave): "Explicar esta falha" abre a janela que explica como habilitar.
    const aiErrors = [];
    const noAiPanel = await browser.newPage();
    noAiPanel.on('pageerror', (e) => aiErrors.push(e.message));
    await noAiPanel.setViewport({ width: 1400, height: 1000 });
    await noAiPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await delay(600);
    const clickRoutineExchange = (page) => page.evaluate(() => [...document.querySelectorAll('#listen-list .listen-item')]
      .find((item) => item.querySelector('.listen-item-url')?.textContent.includes('/api/roteiro-dados')
        && item.querySelector('.listen-status-pill')?.textContent.includes('503'))?.click());
    await clickRoutineExchange(noAiPanel);
    await noAiPanel.waitForSelector('#listen-detail .local-ai-open', { timeout: 5000 });
    await noAiPanel.click('#listen-detail .local-ai-open');
    await noAiPanel.waitForSelector('dialog.local-ai-dialog[open]', { timeout: 3000 });
    await noAiPanel.waitForFunction(() => document.querySelector('.local-ai-status')?.dataset.state !== 'checking', { timeout: 3000 });
    const noAi = await noAiPanel.evaluate(() => ({
      state: document.querySelector('.local-ai-status').dataset.state,
      howTo: document.querySelector('.local-ai-howto-details').open,
      runDisabled: document.querySelector('.local-ai-run').disabled,
      privacy: document.querySelector('.local-ai-privacy').textContent,
      labelledBy: document.getElementById(document.querySelector('dialog.local-ai-dialog').getAttribute('aria-labelledby'))?.textContent,
    }));
    await noAiPanel.screenshot({ path: path.join(screenshotDir, 'roteiro-ia-indisponivel.png') });
    await noAiPanel.keyboard.press('Escape');
    await delay(200);
    const noAiClosed = await noAiPanel.evaluate(() => ({
      open: !!document.querySelector('dialog.local-ai-dialog'), focus: document.activeElement?.classList.contains('local-ai-open'),
    }));
    check('IA local: sem a Prompt API o botão abre a janela com o motivo e "como habilitar"; Esc fecha e o foco volta',
      ['unsupported', 'unavailable'].includes(noAi.state) && noAi.howTo && noAi.runDisabled && noAi.privacy.includes('Nada sai')
        && noAi.labelledBy?.includes('Explicar esta falha') && !noAiClosed.open && noAiClosed.focus,
      JSON.stringify({ noAi, noAiClosed }));
    await noAiPanel.close();

    // IA falsa (modelo pronto): explica sozinha ao abrir; prompt mascarado; "Criar mock para reproduzir" abre o editor.
    const fakeAi = () => {
      window.__aiPrompts = [];
      globalThis.LanguageModel = {
        availability: async () => 'available',
        create: async (options) => ({
          prompt: async (input) => {
            window.__aiPrompts.push({ system: options.initialPrompts?.[0]?.content ?? '', input });
            return /bug report/.test(options.initialPrompts?.[0]?.content ?? '')
              ? 'SUMMARY: O usuário clicou em Salvar e a página lançou um erro.\nSTEPS:\n1. Abrir a página de sessão\n2. Digitar a senha\n3. Clicar em "Salvar"'
              : 'EXPLANATION: A API respondeu 503: o serviço está em manutenção.\nSUGGESTION: Tente de novo mais tarde ou confira o status do backend.\nREPRODUCE: yes';
          },
          destroy: () => undefined,
        }),
      };
    };
    const aiPanel = await browser.newPage();
    aiPanel.on('pageerror', (e) => aiErrors.push(e.message));
    await aiPanel.setViewport({ width: 1400, height: 1000 });
    await aiPanel.evaluateOnNewDocument(fakeAi);
    await aiPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await delay(600);
    await clickRoutineExchange(aiPanel);
    await aiPanel.waitForSelector('#listen-detail .local-ai-open', { timeout: 5000 });
    await aiPanel.click('#listen-detail .local-ai-open');
    await aiPanel.waitForSelector('.local-ai-result:not([hidden]) .local-ai-explanation', { timeout: 5000 });
    const explained = await aiPanel.evaluate(() => ({
      explanation: document.querySelector('.local-ai-explanation').textContent,
      suggestion: document.querySelector('.local-ai-suggestion')?.textContent,
      mockPrimary: document.querySelector('.local-ai-create-mock')?.classList.contains('btn-primary'),
      prompt: window.__aiPrompts[0]?.input ?? '',
      focus: document.activeElement?.classList.contains('local-ai-result'),
    }));
    await aiPanel.screenshot({ path: path.join(screenshotDir, 'roteiro-ia-explicar-falha.png') });
    check('IA local/Escuta: "Explicar esta falha" (503) mostra causa e sugestão; o prompt pede pt-BR e vai mascarado (token e CPF)',
      explained.explanation.includes('manutenção') && explained.suggestion?.includes('status') && explained.mockPrimary && explained.focus
        && explained.prompt.includes('Answer in Brazilian Portuguese') && explained.prompt.includes('Status: 503')
        && explained.prompt.includes('token=••••••') && !explained.prompt.includes('abc123') && explained.prompt.includes('123.***.***-09'),
      JSON.stringify(explained));
    await aiPanel.click('.local-ai-create-mock');
    await delay(400);
    const mockCreated = await aiPanel.evaluate(() => ({
      dialog: !!document.querySelector('dialog.local-ai-dialog'),
      rulesVisible: !document.getElementById('rules-view').classList.contains('hidden'),
      mode: document.querySelector('.mode-options [aria-checked="true"]')?.dataset.mode,
    }));
    check('IA local/Escuta: "Criar mock para reproduzir" fecha a janela e abre o editor com um mock',
      !mockCreated.dialog && mockCreated.rulesVisible && mockCreated.mode === 'mock', JSON.stringify(mockCreated));
    await aiPanel.close();

    // Sessões: "Resumir sessão" → resumo e passos → "Usar no Relatório de bug" preenche o relatório.
    const summaryPanel = await browser.newPage();
    summaryPanel.on('pageerror', (e) => aiErrors.push(e.message));
    await summaryPanel.setViewport({ width: 1400, height: 1000 });
    await summaryPanel.evaluateOnNewDocument(fakeAi);
    await summaryPanel.goto(`chrome-extension://${extensionId}/panel.html?view=sessions`);
    await delay(600);
    await summaryPanel.evaluate(() => [...document.querySelectorAll('.session-item')]
      .find((item) => item.querySelector('.session-item-url')?.textContent.includes('/session-page'))?.click());
    const hasSummaryButton = await summaryPanel.waitForSelector('#session-ai-summary:not([disabled])', { timeout: 8000 }).then(() => true).catch(() => false);
    let summarized = {};
    let reportSteps = '';
    if (hasSummaryButton) {
      await summaryPanel.click('#session-ai-summary');
      await summaryPanel.waitForSelector('.local-ai-result:not([hidden]) .local-ai-steps', { timeout: 5000 });
      summarized = await summaryPanel.evaluate(() => ({
        summary: document.querySelector('.local-ai-summary').textContent,
        steps: [...document.querySelectorAll('.local-ai-steps li')].map((item) => item.textContent),
        prompt: window.__aiPrompts.at(-1)?.input ?? '',
      }));
      await summaryPanel.screenshot({ path: path.join(screenshotDir, 'roteiro-ia-resumir-sessao.png') });
      const reportTarget = browser.waitForTarget((target) => target.url().includes('/bug-report.html'), { timeout: 8000 }).catch(() => undefined);
      await summaryPanel.click('.local-ai-to-bug-report');
      const reportPage = await (await reportTarget)?.page();
      if (reportPage) {
        await reportPage.waitForFunction(() => document.getElementById('bug-report-steps')?.value, { timeout: 6000 }).catch(() => undefined);
        reportSteps = await reportPage.evaluate(() => `${document.getElementById('bug-report-summary')?.value ?? ''}\n${document.getElementById('bug-report-steps')?.value ?? ''}`);
        await reportPage.close();
      }
    }
    check('IA local/Sessões: "Resumir sessão" dá resumo e passos (prompt em inglês, senha fora) e "Usar no Relatório de bug" preenche o relatório',
      hasSummaryButton && summarized.steps?.length === 3 && summarized.summary?.includes('Salvar') && summarized.prompt?.includes('User actions:')
        && !summarized.prompt?.includes('segredo-123') && reportSteps.includes('Digitar a senha') && reportSteps.includes('lançou um erro'),
      JSON.stringify({ hasSummaryButton, summarized, reportSteps }));
    check('IA local: sem erros de JavaScript', aiErrors.length === 0, aiErrors.join(' | '));
    await summaryPanel.close();
    await worker.evaluate(() => Promise.all([
      chrome.storage.local.remove(['webhutt.testRoutines', 'webhutt.testRoutineRuns', 'webhutt.trafficAssertions']),
      chrome.storage.local.set({ 'webhutt.groups': [] }),
      chrome.storage.session.remove('webhutt.sessionAiSummaries'),
    ]));
    await setRules([]);
  }

  // ── CORS (diagnóstico na Escuta, Corrigir CORS, Bloquear rastreadores) e Testes da página (pseudo-localização, RTL, imagens e fontes) ──
  {
    // Parte de uma lista limpa: seções anteriores (ex.: IA local "Criar mock para reproduzir") podem deixar regras e grupos,
    // e o rascunho do editor (storage.session), que o próximo painel restauraria e salvaria como regra.
    await setRules([]);
    await worker.evaluate(() => Promise.all([chrome.storage.local.remove('webhutt.groups'), chrome.storage.session.remove('webhutt.editorDraft')]));
    const corsErrors = [];
    const apiOrigin = origin.replace('127.0.0.1', 'localhost');
    const corsPage = await browser.newPage();
    corsPage.on('pageerror', (e) => corsErrors.push(`página: ${e.message}`));
    await corsPage.goto(`${origin}/pt-page?cors=1`);
    const corsTabId = await getTabId('/pt-page?cors=1');
    const corsPanel = await browser.newPage();
    await corsPanel.setViewport({ width: 1400, height: 900 });
    corsPanel.on('pageerror', (e) => corsErrors.push(`painel: ${e.message}`));
    const corsNativeDialogs = [];
    corsPanel.on('dialog', (dialog) => { corsNativeDialogs.push(dialog.type()); void dialog.dismiss(); });
    const callApi = (caso, init) => corsPage.evaluate(async (url, options) => {
      try {
        const response = await fetch(url, options);
        return `OK ${response.status} ${JSON.stringify(await response.json())}`;
      } catch (error) {
        return `ERR ${error.message}`;
      }
    }, `${apiOrigin}/cors/api?caso=${caso}`, init ?? {});
    const putInit = { method: 'PUT', headers: { 'x-teste': '1', 'content-type': 'application/json' }, body: '{}' };
    const setListen = (engine) => worker.evaluate((tabId, value) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, scope: { type: 'tab', tabId }, engine: value, startedAt: Date.now() },
    }), corsTabId, engine);
    const readCorsCard = (urlPart, method) => corsPanel.evaluate(async (part, m) => {
      const item = [...document.querySelectorAll('#listen-list .listen-item')]
        .find((candidate) => candidate.querySelector('.listen-item-url')?.textContent.includes(part)
          && (!m || candidate.querySelector('.listen-method')?.textContent.trim() === m));
      item?.click();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const card = document.querySelector('#listen-detail .cors-diagnosis-card');
      return {
        found: !!item, card: !!card,
        codes: [...(card?.querySelectorAll('[data-cors-problem]') ?? [])].map((problem) => problem.dataset.corsProblem),
        aside: card?.querySelector('.listen-card-aside')?.textContent ?? '',
        text: card?.textContent ?? '',
        hasLimit: !!card?.querySelector('.cors-engine-limit'),
        hasFix: !!card?.querySelector('[data-action="cors-fix"]'),
      };
    }, urlPart, method ?? '');

    // Motor CDP: o navegador diz o motivo (sem Allow-Origin; preflight com 405) e o preflight aparece na lista.
    await setListen('cdp');
    await delay(1200);
    const cdpSimple = await callApi('cdp-simples');
    const cdpPut = await callApi('cdp-put', putInit);
    await delay(800);
    await corsPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await delay(900);
    const cdpSimpleCard = await readCorsCard('caso=cdp-simples', 'GET');
    const cdpPutCard = await readCorsCard('caso=cdp-put', 'PUT');
    const preflightCard = await readCorsCard('caso=cdp-put', 'OPTIONS');
    await corsPanel.screenshot({ path: path.join(screenshotDir, 'cors-diagnostico-cdp.png') });
    check('CORS (cdp): sem a liberação o fetch falha; o cartão diz "falta Access-Control-Allow-Origin" pelo navegador',
      cdpSimple.startsWith('ERR') && cdpSimpleCard.card && cdpSimpleCard.codes.includes('missingAllowOrigin')
        && cdpSimpleCard.aside.includes('navegador') && cdpSimpleCard.hasFix,
      JSON.stringify({ cdpSimple, cdpSimpleCard: { ...cdpSimpleCard, text: undefined } }));
    check('CORS (cdp): PUT com header próprio mostra o problema no preflight e por que ele foi pedido; o OPTIONS gravado diz 405',
      cdpPut.startsWith('ERR') && cdpPutCard.card && cdpPutCard.codes.length > 0 && cdpPutCard.text.includes('no preflight')
        && cdpPutCard.text.includes('x-teste') && preflightCard.found && preflightCard.codes.includes('preflightStatus') && preflightCard.text.includes('405'),
      JSON.stringify({ cdpPut, cdpPutCard: cdpPutCard.codes, put: cdpPutCard.text.slice(0, 300), preflightCard: { ...preflightCard, text: preflightCard.text.slice(0, 200) } }));

    // "Criar regra que corrige": abre o Corrigir CORS preenchido; o grupo criado (motor CDP) libera o PUT e o GET.
    await corsPanel.evaluate(() => document.querySelector('#listen-detail [data-action="cors-fix"]')?.click());
    await corsPanel.waitForSelector('dialog#cors-fix-dialog[open]', { timeout: 3000 });
    const fixForm = await corsPanel.evaluate(() => ({
      target: document.getElementById('cors-fix-target')?.value,
      preflight: document.getElementById('cors-fix-preflight')?.checked,
      responses: document.getElementById('cors-fix-responses')?.checked,
      scope: document.getElementById('cors-fix-scope')?.value,
      previewRules: document.querySelectorAll('#cors-fix-dialog .scenario-preview-rule').length,
    }));
    await corsPanel.screenshot({ path: path.join(screenshotDir, 'cors-corrigir-dialogo.png') });
    await corsPanel.click('#cors-fix-dialog [data-action="create"]');
    await delay(1500);
    const fixRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    const fixGroups = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'] ?? []);
    const fixedPut = await callApi('cdp-put-corrigido', putInit);
    const fixedGet = await callApi('cdp-get-corrigido');
    check('CORS: "Criar regra que corrige" abre o Corrigir CORS com a API, preflight e respostas marcados e o site como escopo',
      fixForm.target === apiOrigin && fixForm.preflight && fixForm.responses && fixForm.scope === 'domain' && fixForm.previewRules === 2,
      JSON.stringify(fixForm));
    check('CORS: o grupo criado (CDP: OPTIONS 204 antes, headers nas respostas) faz o PUT e o GET de outra origem funcionarem',
      fixRules.length === 2 && fixRules[0].match.methods[0] === 'OPTIONS' && fixRules[0].mode === 'mock' && fixRules[0].response.status === 204
        && fixRules.every((rule) => rule.engine === 'cdp' && rule.groupId === fixGroups[0]?.id && rule.scope.type === 'domain')
        && fixedPut === 'OK 200 {"ok":true,"method":"PUT"}' && fixedGet.startsWith('OK 200'),
      JSON.stringify({ fixedPut, fixedGet, rules: fixRules.map((rule) => [rule.name, rule.mode, rule.match.url, rule.match.methods.join()]) }));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.groups': [] }));

    // Motor página: só vê o fetch falhar; o cartão explica o limite e ainda oferece a correção.
    await setListen('page');
    await delay(1200);
    const pageFailed = await callApi('pagina-simples');
    await delay(800);
    const pageCard = await readCorsCard('caso=pagina-simples', 'GET');
    check('CORS (página): o fetch de outra origem que falhou mostra "a chamada falhou" e o limite do motor página',
      pageFailed.startsWith('ERR') && pageCard.card && pageCard.codes.includes('pageEngineFailure') && pageCard.hasLimit && pageCard.hasFix,
      JSON.stringify({ pageFailed, pageCard: { ...pageCard, text: undefined } }));
    await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, scope: { type: 'global' }, engine: 'page' } }));

    // Bloquear rastreadores: cartão na galeria de cenários → lista editável → grupo que derruba o rastreador.
    await corsPanel.goto(`chrome-extension://${extensionId}/panel.html`);
    await delay(700);
    await corsPanel.click('#open-scenarios');
    await corsPanel.waitForSelector('dialog.scenario-gallery-dialog[open] [data-scenario-shortcut="tracker-block"]', { timeout: 3000 });
    const shortcutCards = await corsPanel.evaluate(() => [...document.querySelectorAll('[data-scenario-shortcut]')].map((card) => card.dataset.scenarioShortcut));
    await corsPanel.click('[data-scenario-shortcut="tracker-block"]');
    await corsPanel.waitForSelector('dialog#tracker-block-dialog[open]', { timeout: 3000 });
    const trackerDefaults = await corsPanel.evaluate(() => ({
      list: document.getElementById('tracker-block-list')?.value ?? '',
      focus: document.activeElement?.id,
      previewRules: document.querySelectorAll('#tracker-block-dialog .scenario-preview-rule').length,
    }));
    await corsPanel.screenshot({ path: path.join(screenshotDir, 'cors-rastreadores-dialogo.png') });
    await corsPanel.evaluate((entry) => {
      const list = document.getElementById('tracker-block-list');
      list.value = `${entry}\n# comentário\n`;
      list.dispatchEvent(new Event('input', { bubbles: true }));
      const engine = document.getElementById('tracker-block-engine');
      engine.value = 'page';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('tracker-block-scope').value = 'global';
    }, `${apiOrigin.replace('http://', '')}/tracker`);
    await corsPanel.click('#tracker-block-dialog [data-action="create"]');
    await delay(1200);
    const trackerRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    const hitsBefore = corsTrackerHits;
    const trackerCall = await corsPage.evaluate(async (url) => {
      try {
        await fetch(url);
        return 'OK';
      } catch (error) {
        return `ERR ${error.message}`;
      }
    }, `${apiOrigin}/tracker/pixel?e=1`);
    check('rastreadores: cartão na galeria abre a lista padrão (GA, GTM, Hotjar…) com prévia; o grupo criado derruba a chamada sem chegar ao servidor',
      shortcutCards.includes('cors-fix') && shortcutCards.includes('tracker-block') && trackerDefaults.list.includes('googletagmanager.com')
        && trackerDefaults.list.includes('hotjar.com') && trackerDefaults.focus === 'tracker-block-list' && trackerDefaults.previewRules >= 6
        && trackerRules.length === 1 && trackerRules[0].mode === 'fail' && trackerRules[0].engine === 'page'
        && trackerRules[0].match.matchType === 'wildcard' && trackerCall.startsWith('ERR') && corsTrackerHits === hitsBefore,
      JSON.stringify({ shortcutCards, trackerDefaults: { ...trackerDefaults, list: trackerDefaults.list.split('\n').length }, rules: trackerRules.map((rule) => rule.match.url), trackerCall }));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.groups': [] }));

    // Paleta: "Corrigir CORS" abre a janela (vazia) com o foco no campo da API.
    await corsPanel.keyboard.down('Control');
    await corsPanel.keyboard.down('Shift');
    await corsPanel.keyboard.press('KeyP');
    await corsPanel.keyboard.up('Shift');
    await corsPanel.keyboard.up('Control');
    await corsPanel.waitForSelector('dialog.command-palette[open]', { timeout: 3000 });
    await corsPanel.keyboard.type('corrigir cors');
    await delay(200);
    await corsPanel.keyboard.press('Enter');
    const paletteCors = await corsPanel.waitForSelector('dialog#cors-fix-dialog[open]', { timeout: 3000 }).then(() => true).catch(() => false);
    const paletteFocus = await corsPanel.evaluate(() => document.activeElement?.id);
    await corsPanel.keyboard.press('Escape');
    await delay(300);
    check('paleta: "corrigir cors" abre a janela com o foco no campo da API; Esc fecha',
      paletteCors && paletteFocus === 'cors-fix-target' && !(await corsPanel.$('dialog#cors-fix-dialog[open]')), JSON.stringify({ paletteCors, paletteFocus }));

    // Testes da página: tela própria; pseudo-localização e RTL ligam na hora e voltam ao desligar.
    await corsPanel.goto(`chrome-extension://${extensionId}/panel.html?view=pageTests&tab=${corsTabId}`);
    await delay(700);
    const pageTestsView = await corsPanel.evaluate(() => ({
      rail: document.querySelector('.app-rail .rail-item[aria-current="page"]')?.dataset.view,
      selectedTab: document.getElementById('page-tests-tab')?.value,
      title: document.querySelector('#page-tests-view h2')?.textContent,
    }));
    const readPage = () => corsPage.evaluate(() => ({
      h1: document.getElementById('h').textContent, p: document.getElementById('p').textContent,
      input: document.getElementById('campo').value, code: document.getElementById('codigo').textContent,
      dir: document.documentElement.getAttribute('dir'), indicator: !!document.querySelector('webhuttbr-page-tests'),
      title: document.title, img: document.getElementById('img').getAttribute('src'),
      imgLoaded: document.getElementById('img').complete && document.getElementById('img').naturalWidth > 0,
    }));
    await corsPanel.click('label[for="page-tests-pseudo"]');
    await delay(900);
    const pseudoOn = await readPage();
    await corsPage.evaluate(() => document.body.append(Object.assign(document.createElement('span'), { id: 'novo', textContent: 'Depois' })));
    await delay(200);
    const dynamicText = await corsPage.evaluate(() => document.getElementById('novo').textContent);
    await corsPanel.click('label[for="page-tests-rtl"]');
    await delay(900);
    const rtlOn = await readPage();
    await corsPage.bringToFront();
    await corsPage.screenshot({ path: path.join(screenshotDir, 'cors-pseudo-rtl-pagina.png') });
    await corsPanel.bringToFront();
    await corsPanel.screenshot({ path: path.join(screenshotDir, 'cors-testes-da-pagina.png') });
    check('testes da página: tela própria na barra lateral, já na aba pedida',
      pageTestsView.rail === 'pageTests' && pageTestsView.selectedTab === String(corsTabId) && pageTestsView.title === 'Testes da página', JSON.stringify(pageTestsView));
    check('pseudo-localização: "Salvar" → "[Šåļṽåŕ~~~~]" na hora, texto novo também; campo, código e <title> intactos; indicador na página',
      pseudoOn.h1 === '[Šåļṽåŕ~~~~]' && pseudoOn.p.startsWith('[Öļá~~]') && pseudoOn.p.includes('42') && pseudoOn.input === 'Campo'
        && pseudoOn.code === 'codigo' && pseudoOn.title === 'testes da página' && pseudoOn.indicator && dynamicText.startsWith('[Ðéþöîš'),
      JSON.stringify({ pseudoOn, dynamicText }));
    check('RTL: dir="rtl" no <html> sem recarregar', rtlOn.dir === 'rtl' && rtlOn.h1 === '[Šåļṽåŕ~~~~]', JSON.stringify(rtlOn));
    await corsPanel.click('label[for="page-tests-pseudo"]');
    await delay(700);
    await corsPanel.click('label[for="page-tests-rtl"]');
    await delay(900);
    const textsOff = await readPage();
    check('pseudo-localização e RTL: desligar devolve os textos e a direção originais (sem recarregar); sem indicador',
      textsOff.h1 === 'Salvar' && textsOff.p === 'Olá mundo 42' && textsOff.dir === null && !textsOff.indicator, JSON.stringify(textsOff));

    // Imagens: placeholder com as dimensões (na hora) e volta; quebradas e fontes pelo bloqueio do navegador (ao recarregar).
    await corsPanel.click('[data-image-mode="placeholder"]');
    await delay(900);
    const placeholder = await readPage();
    const placeholderSvg = decodeURIComponent(placeholder.img?.split(',')[1] ?? '');
    await corsPanel.click('[data-image-mode="normal"]');
    await delay(900);
    const imageBack = await readPage();
    check('imagens: placeholder vira um SVG com as dimensões (64×48) na hora e o src original volta ao desligar',
      placeholder.img?.startsWith('data:image/svg+xml') && placeholderSvg.includes('64×48') && imageBack.img === '/pt/img.svg',
      JSON.stringify({ img: placeholder.img?.slice(0, 40), svg: placeholderSvg.slice(0, 120), back: imageBack.img }));
    const fontHitsBefore = corsPageFontHits;
    await corsPanel.click('[data-image-mode="broken"]');
    await delay(400);
    await corsPanel.click('label[for="page-tests-fonts"]');
    await delay(900);
    await corsPage.reload();
    await delay(1200);
    const broken = await readPage();
    const brokenState = {
      broken, fontHits: corsPageFontHits - fontHitsBefore,
      dnr: await worker.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).filter((rule) => rule.id >= 7_340_000 && rule.id < 7_350_000)),
      activeRow: await corsPanel.evaluate(() => document.querySelector('#page-tests-view .time-travel-list')?.textContent ?? ''),
      railCount: await corsPanel.evaluate(() => document.querySelector('.app-rail .rail-item[data-view="pageTests"]')?.dataset.count),
    };
    check('imagens quebradas e fontes: bloqueio só na aba (DNR); a imagem falha e a fonte nem chega ao servidor; aba listada e contada',
      !broken.imgLoaded && brokenState.fontHits === 0 && brokenState.dnr.length === 1 && brokenState.dnr[0].condition.tabIds[0] === corsTabId
        && brokenState.dnr[0].condition.resourceTypes.join() === 'image,font' && broken.indicator
        && brokenState.activeRow.includes('Imagens quebradas') && brokenState.railCount === '1',
      JSON.stringify({ ...brokenState, broken: { img: broken.imgLoaded, indicator: broken.indicator } }));

    // Atrasar imagens: grupo com regra CDP presa à aba (regex pela extensão).
    await corsPanel.click('#page-tests-delay-create');
    await delay(1200);
    const delayRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []);
    check('atrasar imagens: cria regra do motor CDP presa à aba, com atraso e regex de imagem',
      delayRules.length === 1 && delayRules[0].engine === 'cdp' && delayRules[0].scope.type === 'tab' && delayRules[0].scope.tabId === corsTabId
        && delayRules[0].delayMs === 3000 && delayRules[0].match.matchType === 'regex' && new RegExp(delayRules[0].match.url).test(`${origin}/a/b.png?v=1`),
      JSON.stringify(delayRules.map((rule) => [rule.engine, rule.scope, rule.delayMs, rule.match.url])));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.groups': [] }));

    // Desligar tudo: sem bloqueio, a imagem e a fonte voltam ao recarregar.
    await corsPanel.goto(`chrome-extension://${extensionId}/panel.html?view=pageTests&tab=${corsTabId}`);
    await delay(700);
    await corsPanel.click('#page-tests-off');
    await delay(900);
    await corsPage.reload();
    await delay(1200);
    const allOff = await readPage();
    const offState = {
      img: allOff.imgLoaded, indicator: allOff.indicator, fontHits: corsPageFontHits - fontHitsBefore,
      dnr: await worker.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).filter((rule) => rule.id >= 7_340_000 && rule.id < 7_350_000).length),
      stored: await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.pageTestsByTab'))['webhutt.pageTestsByTab']),
    };
    check('testes da página: "Desligar tudo" tira o bloqueio e o indicador (imagem e fonte carregam de novo)',
      offState.img && !offState.indicator && offState.fontHits >= 1 && offState.dnr === 0 && Object.keys(offState.stored ?? {}).length === 0,
      JSON.stringify(offState));
    check('CORS e testes da página: sem erros de JavaScript nem janelas nativas', corsErrors.length === 0 && corsNativeDialogs.length === 0,
      [...corsErrors, ...corsNativeDialogs].join(' | '));
    await corsPanel.close();
    await corsPage.close();
  }

  // ── Modo caos (semente, dois motores, some ao desligar), "ligar por X min" e notificação de asserção ──
  {
    const chaosShotDir = process.env.CHAOS_SHOT_DIR ?? screenshotDir;
    const chaosErrors = [];
    const chaosPage = await browser.newPage();
    chaosPage.on('pageerror', (e) => chaosErrors.push(e.message));
    await chaosPage.goto(`${origin}/page?aba=caos`);
    const chaosTabId = await getTabId('aba=caos');
    const setChaos = (config) => worker.evaluate((c) => chrome.storage.local.set({ 'webhutt.chaosConfig': c }), config);
    const chaosConfig = (engine, partial = {}) => ({
      enabled: true, target: { type: 'tab', tabId: chaosTabId }, engine,
      failurePercent: 25, serverErrorPercent: 25, tooManyRequestsPercent: 15, truncatePercent: 0, delayPercent: 0,
      delayMinMs: 0, delayMaxMs: 0, seed: 'e2e-semente', exceptions: ['excecao-caos'], ...partial,
    });
    /** 16 chamadas a URLs diferentes; devolve o status de cada uma ('falha' = erro de rede). */
    const runChaosCalls = () => chaosPage.evaluate(async () => {
      const out = [];
      for (let i = 0; i < 16; i++) {
        try {
          const response = await fetch(`/api/data?caos=${i}`);
          out.push(String(response.status));
        } catch {
          out.push('falha');
        }
      }
      const excecao = await fetch('/api/data?excecao-caos=1').then((r) => r.status, () => 'falha');
      return { out, excecao };
    });
    const readChaosHits = () => worker.evaluate(async () => ((await chrome.storage.session.get('webhutt.hitLog'))['webhutt.hitLog'] ?? [])
      .filter((hit) => hit.ruleId.startsWith('webhutt-chaos:')));
    await setRules([]);
    await worker.evaluate(() => chrome.storage.session.remove(['webhutt.hitLog', 'webhutt.chaosStats']));

    // A semente olha só caminho+query: o resultado não depende da porta do servidor de teste.
    let expectedChaosRun;
    for (const engine of ['page', 'cdp']) {
      await setChaos(chaosConfig(engine));
      // CDP: espera o debugger conectar na aba (com muitas abas abertas pode demorar).
      for (let attempt = 0; engine === 'cdp' && attempt < 50; attempt++) {
        const attached = await worker.evaluate(async () => (await chrome.storage.session.get('webhutt.cdpStatus'))['webhutt.cdpStatus']?.attachedTabIds ?? []);
        if (attached.includes(chaosTabId)) break;
        await delay(100);
      }
      await chaosPage.reload();
      await delay(engine === 'cdp' ? 900 : 300);
      const first = await runChaosCalls();
      // Os acertos do motor página saem pelo content script: espera antes de recarregar.
      await delay(500);
      await chaosPage.reload();
      await delay(engine === 'cdp' ? 600 : 300);
      const second = await runChaosCalls();
      const kinds = new Set(first.out);
      // Os dois motores sorteiam igual com a mesma semente.
      expectedChaosRun ??= JSON.stringify(first.out);
      check(`caos/${engine}: com semente, a mesma sequência dá as mesmas falhas depois de recarregar (rede, 5xx e 429 misturados)`,
        JSON.stringify(first.out) === JSON.stringify(second.out) && kinds.has('200') && kinds.has('falha')
          && [...kinds].some((status) => /^50[0234]$/.test(status)) && kinds.has('429') && JSON.stringify(first.out) === expectedChaosRun,
        JSON.stringify({ first: first.out, second: second.out }));
      check(`caos/${engine}: URL nas exceções nunca é tocada`, first.excecao === 200 && second.excecao === 200, JSON.stringify([first.excecao, second.excecao]));
      const changedCount = first.out.filter((status) => status !== '200').length * 2;
      // O log grava em lotes: espera chegarem (até 3 s).
      let hits = [];
      for (let attempt = 0; attempt < 30; attempt++) {
        hits = (await readChaosHits()).filter((hit) => hit.engine === engine);
        if (hits.length >= changedCount) break;
        await delay(100);
      }
      check(`caos/${engine}: cada alteração vai para o Log com o id do caos`, hits.length === changedCount, `${hits.length} de ${changedCount}`);
      // Desligado: tudo volta ao normal, sem recarregar.
      await setChaos({ ...chaosConfig(engine), enabled: false });
      await delay(engine === 'cdp' ? 900 : 400);
      const off = await runChaosCalls();
      check(`caos/${engine}: ao desligar, as chamadas voltam ao normal`, off.out.every((status) => status === '200'), JSON.stringify(off.out));
    }

    // XHR (motor página) e o header que marca a resposta do caos; atraso dentro da faixa.
    await setChaos(chaosConfig('page', { failurePercent: 0, serverErrorPercent: 100, tooManyRequestsPercent: 0, delayPercent: 100, delayMinMs: 300, delayMaxMs: 400 }));
    await chaosPage.reload();
    await delay(300);
    const chaosXhr = await chaosPage.evaluate(() => new Promise((resolve) => {
      const startedAt = performance.now();
      const request = new XMLHttpRequest();
      request.open('GET', '/api/data?caos-xhr=1');
      request.onloadend = () => resolve({ status: request.status, marker: request.getResponseHeader('x-webhuttbr-chaos'), ms: performance.now() - startedAt });
      request.send();
    }));
    check('caos/page XHR: 5xx com o header X-WebHuttBr-Chaos e atraso dentro da faixa', /^50[0234]$/.test(String(chaosXhr.status))
      && chaosXhr.marker?.startsWith('serverError') && chaosXhr.ms >= 280, JSON.stringify(chaosXhr));
    // Outra aba não é afetada (padrão: só a aba escolhida).
    const otherTab = await browser.newPage();
    await otherTab.goto(`${origin}/page?aba=sem-caos`);
    await delay(300);
    const otherStatus = await otherTab.evaluate(() => fetch('/api/data?outra-aba=1').then((r) => r.status));
    check('caos: outra aba segue normal (o caos vale só na aba escolhida)', otherStatus === 200, String(otherStatus));
    await otherTab.close();

    // Painel: tela Caos, barra de status forte, contador e o selo "caos" no Log.
    const chaosPanel = await browser.newPage();
    chaosPanel.on('pageerror', (e) => chaosErrors.push(e.message));
    await chaosPanel.setViewport({ width: 1400, height: 900 });
    await chaosPanel.goto(`chrome-extension://${extensionId}/panel.html?view=chaos`);
    await chaosPanel.waitForSelector('#chaos-view:not(.hidden) .chaos-status.is-on', { timeout: 3000 }).catch(() => undefined);
    await delay(400);
    const chaosUi = await chaosPanel.evaluate(() => ({
      status: document.querySelector('#chaos-status')?.textContent ?? '',
      statusBar: document.querySelector('.status-bar-chaos')?.textContent ?? '',
      railActive: document.querySelector('.app-rail .rail-item[data-view="chaos"]')?.classList.contains('is-chaos-active'),
      total: document.querySelector('#chaos-stats-total')?.textContent ?? '',
      seed: document.querySelector('#chaos-seed')?.value,
    }));
    check('caos/painel: tela Caos mostra LIGADO, item da barra lateral em destaque e a barra de status com o total',
      chaosUi.status.includes('LIGADO') && chaosUi.statusBar.includes('Caos ligado') && chaosUi.railActive === true
        && /^[1-9]\d* chamadas alteradas/.test(chaosUi.total) && chaosUi.seed === 'e2e-semente', JSON.stringify(chaosUi));
    await chaosPanel.screenshot({ path: path.join(chaosShotDir, 'chaos-painel.png'), fullPage: true });
    await chaosPanel.click('.app-rail .rail-item[data-view="log"]');
    await delay(400);
    const logBadge = await chaosPanel.evaluate(() => document.querySelector('#log-table .badge-chaos')?.textContent ?? '');
    check('caos/Log: entradas do caos com o selo "caos"', logBadge === 'caos', logBadge);
    // Formulário: % somando mais de 100 mostra o erro e não liga.
    await chaosPanel.click('.app-rail .rail-item[data-view="chaos"]');
    await delay(200);
    await chaosPanel.$eval('#chaos-failure', (input) => { input.value = '90'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    await chaosPanel.click('#chaos-turn-on');
    await delay(200);
    const chaosError = await chaosPanel.$eval('#chaos-error', (el) => ({ text: el.textContent, hidden: el.classList.contains('hidden') }));
    check('caos/painel: % que passam de 100 mostram o erro (alerta) sem gravar', !chaosError.hidden && chaosError.text.includes('100%'), JSON.stringify(chaosError));

    // Popup: UMA linha com "Desligar", que desliga de verdade.
    const chaosPopup = await browser.newPage();
    chaosPopup.on('pageerror', (e) => chaosErrors.push(e.message));
    await chaosPopup.setViewport({ width: 376, height: 220 });
    await chaosPopup.goto(`chrome-extension://${extensionId}/popup.html`);
    await chaosPopup.waitForSelector('#chaos-notice:not(.hidden)', { timeout: 3000 }).catch(() => undefined);
    const chaosNotice = await chaosPopup.evaluate(() => {
      const notice = document.getElementById('chaos-notice');
      const rect = notice.getBoundingClientRect();
      return { visible: !notice.classList.contains('hidden'), text: notice.textContent, oneLine: rect.height > 0 && rect.height <= 28 };
    });
    await chaosPopup.screenshot({ path: path.join(chaosShotDir, 'chaos-popup.png') });
    check('caos/popup: uma linha "Modo caos ligado" com "Desligar"', chaosNotice.visible && chaosNotice.oneLine
      && chaosNotice.text.includes('Modo caos ligado') && chaosNotice.text.includes('Desligar'), JSON.stringify(chaosNotice));
    await chaosPopup.click('#chaos-turn-off-popup');
    await delay(400);
    const chaosAfterPopup = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.chaosConfig'))['webhutt.chaosConfig']?.enabled);
    check('caos/popup: "Desligar" desliga o caos', chaosAfterPopup === false);
    await chaosPopup.close();

    // ── Ligar por X minutos ──
    const timerRule = makeRule({ name: 'regra com tempo', enabled: false, mode: 'mock',
      match: { url: '/api/data?tempo', matchType: 'contains', methods: [] },
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"tempo":true}' } } });
    const timerGroup = { id: 'grupo-tempo', name: 'Grupo com tempo', enabled: false, collapsed: false, createdAt: Date.now() };
    await setRules([timerRule]);
    await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': [g] }), timerGroup);
    await chaosPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${timerRule.id}`);
    await chaosPanel.waitForSelector('.editor-actions .auto-disable-button', { timeout: 3000 });
    await chaosPanel.click('.editor-actions .auto-disable-button');
    await chaosPanel.waitForSelector('.auto-disable-menu [data-minutes="15"]', { timeout: 2000 });
    const menuFocus = await chaosPanel.evaluate(() => document.activeElement?.getAttribute('data-minutes'));
    await chaosPanel.screenshot({ path: path.join(chaosShotDir, 'chaos-ligar-por-menu.png') });
    await chaosPanel.click('.auto-disable-menu [data-minutes="15"]');
    await delay(700);
    const timerState = await worker.evaluate(async (ruleId) => {
      const timers = (await chrome.storage.local.get('webhutt.autoDisableTimers'))['webhutt.autoDisableTimers'];
      const rule = ((await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'] ?? []).find((r) => r.id === ruleId);
      const alarm = chrome.alarms ? await chrome.alarms.get('webhutt-auto-disable') : undefined;
      return { remainingMs: timers?.rules?.[ruleId] - Date.now(), enabled: rule?.enabled, hasAlarm: !!alarm, alarms: await chrome.permissions.contains({ permissions: ['alarms'] }) };
    }, timerRule.id);
    const rowBadge = await chaosPanel.evaluate((ruleId) => [...document.querySelectorAll('.rule-row')]
      .find((row) => row.textContent.includes('regra com tempo'))?.querySelector('.auto-disable-badge:not([hidden])')?.textContent ?? '', timerRule.id);
    check('tempo: "Ligar por → 15 min" liga a regra, grava o prazo, cria o alarme (permissão alarms sem pergunta) e a lista mostra ⏱',
      menuFocus === '5' && timerState.enabled === true && timerState.remainingMs > 14 * 60_000 && timerState.remainingMs <= 15 * 60_000
        && timerState.alarms && timerState.hasAlarm && rowBadge === '⏱ 15 min', JSON.stringify({ menuFocus, timerState, rowBadge }));
    // Prazo curto (injetado no storage): desliga sozinho e avisa no painel.
    await worker.evaluate(({ ruleId, groupId }) => chrome.storage.local.set({
      'webhutt.groups': [{ id: groupId, name: 'Grupo com tempo', enabled: true, collapsed: false, createdAt: Date.now() }],
    }).then(() => chrome.storage.local.set({ 'webhutt.autoDisableTimers': { rules: { [ruleId]: Date.now() + 1500 }, groups: { [groupId]: Date.now() + 1500 } } })),
    { ruleId: timerRule.id, groupId: timerGroup.id });
    await delay(400);
    const groupBadge = await chaosPanel.evaluate(() => document.querySelector('.group-header .auto-disable-badge:not([hidden])')?.textContent ?? '');
    await delay(2600);
    const afterExpiry = await worker.evaluate(async ({ ruleId, groupId }) => {
      const data = await chrome.storage.local.get(['webhutt.rules', 'webhutt.groups', 'webhutt.autoDisableTimers']);
      return {
        rule: data['webhutt.rules'].find((r) => r.id === ruleId)?.enabled,
        group: data['webhutt.groups'].find((g) => g.id === groupId)?.enabled,
        timers: data['webhutt.autoDisableTimers'],
      };
    }, { ruleId: timerRule.id, groupId: timerGroup.id });
    const firedToast = await chaosPanel.evaluate(() => [...document.querySelectorAll('.toast')].map((toast) => toast.textContent).join(' | '));
    check('tempo: regra e grupo com prazo curto desligam sozinhos, os prazos somem e o painel avisa',
      groupBadge.startsWith('⏱') && afterExpiry.rule === false && afterExpiry.group === false
        && Object.keys(afterExpiry.timers.rules).length === 0 && Object.keys(afterExpiry.timers.groups).length === 0
        && firedToast.includes('Tempo esgotado'), JSON.stringify({ groupBadge, afterExpiry, firedToast }));
    // Caos com tempo: desliga sozinho também.
    await setChaos(chaosConfig('page'));
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.autoDisableTimers': { rules: {}, groups: {}, chaos: Date.now() + 1200 } }));
    await delay(2500);
    const chaosAfterTimer = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.chaosConfig'))['webhutt.chaosConfig']?.enabled);
    check('tempo: modo caos com prazo desliga sozinho', chaosAfterTimer === false);
    // Desligar à mão tira o prazo (não vale para a próxima vez).
    await worker.evaluate((ruleId) => chrome.storage.local.get('webhutt.rules').then((data) => chrome.storage.local.set({
      'webhutt.rules': data['webhutt.rules'].map((r) => (r.id === ruleId ? { ...r, enabled: true } : r)),
    })).then(() => chrome.storage.local.set({ 'webhutt.autoDisableTimers': { rules: { [ruleId]: Date.now() + 600_000 }, groups: {} } }))
      .then(() => chrome.storage.local.get('webhutt.rules')).then((data) => chrome.storage.local.set({
        'webhutt.rules': data['webhutt.rules'].map((r) => (r.id === ruleId ? { ...r, enabled: false } : r)),
      })), timerRule.id);
    await delay(600);
    const staleTimers = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.autoDisableTimers'))['webhutt.autoDisableTimers']);
    check('tempo: regra desligada à mão perde o prazo', Object.keys(staleTimers.rules).length === 0, JSON.stringify(staleTimers));
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.groups', 'webhutt.autoDisableTimers']));
    await setRules([]);

    // ── Notificação quando uma asserção falha ──
    // Aqui: a opção aparece na seção Asserções e o "Notificar" de cada asserção grava. O pedido da
    // permissão "notifications" abre o diálogo do navegador (o headless não aceita sozinho), então o
    // envio das notificações é testado logo abaixo num navegador à parte com a permissão já dada.
    await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.trafficAssertions': [{
      id: 'assercao-notifica', name: 'status ok', enabled: true,
      match: { url: '/api/status', matchType: 'contains', methods: [] }, checks: [{ type: 'status', statuses: '2xx' }],
      createdAt: Date.now(), updatedAt: Date.now(),
    }] }));
    await chaosPanel.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
    await chaosPanel.waitForSelector('#listen-assertions-toggle', { timeout: 3000 });
    await chaosPanel.click('#listen-assertions-toggle');
    await chaosPanel.waitForSelector('#assertion-notify-enabled', { timeout: 3000 });
    await chaosPanel.click('.listen-assertion-item[data-assertion-id="assercao-notifica"]');
    await chaosPanel.waitForSelector('.assertion-notify-toggle input', { timeout: 3000 });
    await chaosPanel.click('.assertion-notify-toggle');
    await delay(600);
    const notifyFlag = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.trafficAssertions'))['webhutt.trafficAssertions'][0].notify);
    const notifyUi = await chaosPanel.evaluate(() => ({
      global: !!document.getElementById('assertion-notify-enabled') && !document.getElementById('assertion-notify-enabled').checked,
      interval: document.getElementById('assertion-notify-interval')?.value,
    }));
    check('asserção/notificação: opção global (desligada, intervalo 60 s) e o "Notificar" da asserção grava',
      notifyFlag === true && notifyUi.global && notifyUi.interval === '60' && !(await hasOptionalPermission('notifications')), JSON.stringify({ notifyFlag, notifyUi }));
    await chaosPanel.screenshot({ path: path.join(chaosShotDir, 'chaos-assercao-notificacao.png') });
    await worker.evaluate(() => chrome.storage.local.remove(['webhutt.trafficAssertions', 'webhutt.chaosConfig']));
    check('caos/tempo/notificação: sem erros de JavaScript', chaosErrors.length === 0, chaosErrors.join(' | '));
    await chaosPanel.close();
    await chaosPage.close();
  }

  // Notificação de asserção de verdade: cópia do dist com "notifications" já concedida (no manifest),
  // porque o pedido da permissão abre o diálogo do navegador, que o headless não responde.
  {
    const { cp } = await import('node:fs/promises');
    const notifyDir = await mkdtemp(path.join(tmpdir(), 'webhutt-notify-'));
    const notifyExtension = path.join(notifyDir, 'ext');
    await cp(extensionPath, notifyExtension, { recursive: true });
    const manifestPath = path.join(notifyExtension, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.permissions.push('notifications');
    manifest.optional_permissions = manifest.optional_permissions.filter((name) => name !== 'notifications');
    await writeFile(manifestPath, JSON.stringify(manifest));
    const notifyBrowser = await puppeteer.launch({
      executablePath: browserPath, headless: true, userDataDir: path.join(notifyDir, 'profile'),
      args: [`--disable-extensions-except=${notifyExtension}`, `--load-extension=${notifyExtension}`, '--no-first-run', '--no-default-browser-check'],
    });
    try {
      const notifySw = await notifyBrowser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10000 });
      const notifyWorker = await notifySw.worker();
      for (let attempt = 0; attempt < 50 && !(await notifyWorker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local).catch(() => false)); attempt++) {
        await delay(100);
      }
      const notifyExtensionId = new URL(notifySw.url()).host;
      await notifyWorker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR', 'webhutt.welcomeDismissed': true }));
      for (const page of await notifyBrowser.pages()) if (page.url().includes('/panel.html')) await page.close();
      await notifyWorker.evaluate(() => chrome.storage.local.set({ 'webhutt.trafficAssertions': [{
        id: 'assercao-notifica', name: 'status ok', enabled: true, notify: true,
        match: { url: '/api/status', matchType: 'contains', methods: [] }, checks: [{ type: 'status', statuses: '2xx' }],
        createdAt: Date.now(), updatedAt: Date.now(),
      }] }));
      // Liga a opção global pela interface (a permissão já existe: o pedido volta "sim" na hora).
      const notifyPanel = await notifyBrowser.newPage();
      const notifyErrors = [];
      notifyPanel.on('pageerror', (e) => notifyErrors.push(e.message));
      await notifyPanel.goto(`chrome-extension://${notifyExtensionId}/panel.html?view=listen`);
      await notifyPanel.waitForSelector('#listen-assertions-toggle', { timeout: 3000 });
      await notifyPanel.click('#listen-assertions-toggle');
      await notifyPanel.waitForSelector('#assertion-notify-enabled', { timeout: 3000 });
      await notifyPanel.click('label[for="assertion-notify-enabled"]');
      await delay(600);
      const notifySettings = await notifyWorker.evaluate(async () => (await chrome.storage.local.get('webhutt.assertionNotifications'))['webhutt.assertionNotifications']);
      check('asserção/notificação: ligar "Notificar falhas" grava a opção global', notifySettings?.enabled === true, JSON.stringify(notifySettings));
      const notifyPage = await notifyBrowser.newPage();
      await notifyPage.goto(`${origin}/page?aba=notifica`);
      const notifyTabId = await notifyWorker.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.includes('aba=notifica'))?.id);
      await notifyWorker.evaluate((tabId) => chrome.storage.session.set({
        'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
      }), notifyTabId);
      await delay(500);
      await notifyPage.evaluate(async () => {
        for (let i = 0; i < 3; i++) await fetch(`/api/status?code=500&notifica=${i}`).then((r) => r.text());
      });
      await delay(1200);
      const notifications = await notifyWorker.evaluate(async () => {
        const all = await new Promise((resolve) => chrome.notifications.getAll(resolve));
        const state = (await chrome.storage.session.get('webhutt.assertionNotifyState'))['webhutt.assertionNotifyState'];
        return { ids: Object.keys(all).filter((id) => id.startsWith('webhutt-assertion|')), state };
      });
      check('asserção/notificação: 3 falhas seguidas = 1 notificação (as outras 2 agrupadas para o fim da janela)',
        notifications.ids.length === 1 && notifications.ids[0].startsWith('webhutt-assertion|assercao-notifica|')
          && notifications.state?.['assercao-notifica']?.pendingCount === 2, JSON.stringify(notifications));
      // Clique: o service worker abre a Escuta já na requisição (o mesmo destino, aqui pela URL).
      const notifiedExchangeId = notifications.ids[0]?.split('|')[2];
      await notifyPanel.goto(`chrome-extension://${notifyExtensionId}/panel.html?view=listen&exchange=${notifiedExchangeId}`);
      await delay(800);
      const selectedExchange = await notifyPanel.evaluate(() => document.querySelector('#listen-list .listen-item.is-selected .listen-item-url')?.textContent ?? '');
      check('asserção/notificação: o destino do clique abre a Escuta na requisição que falhou', selectedExchange.includes('notifica=0'), selectedExchange);
      // Asserção sem "Notificar": a falha não notifica.
      await notifyWorker.evaluate(async () => {
        const all = await new Promise((resolve) => chrome.notifications.getAll(resolve));
        await Promise.all(Object.keys(all).map((id) => new Promise((resolve) => chrome.notifications.clear(id, resolve))));
        await chrome.storage.session.remove('webhutt.assertionNotifyState');
        const data = await chrome.storage.local.get('webhutt.trafficAssertions');
        await chrome.storage.local.set({ 'webhutt.trafficAssertions': data['webhutt.trafficAssertions'].map(({ notify: _n, ...a }) => a) });
      });
      await delay(300);
      await notifyPage.evaluate(() => fetch('/api/status?code=500&sem-notificar=1').then((r) => r.text()));
      await delay(800);
      const silentCount = await notifyWorker.evaluate(async () => Object.keys(await new Promise((resolve) => chrome.notifications.getAll(resolve))).length);
      check('asserção/notificação: asserção sem "Notificar" não notifica', silentCount === 0, String(silentCount));
      check('asserção/notificação: sem erros de JavaScript', notifyErrors.length === 0, notifyErrors.join(' | '));
    } finally {
      await notifyBrowser.close();
      await rm(notifyDir, { recursive: true, force: true });
    }
  }

  // HAR do DevTools → mocks num grupo novo desligado; editor com lista longa rola depois de 6 linhas.
  const harPath = path.join(userDataDir, 'tela.har');
  await writeFile(harPath, JSON.stringify({ log: { entries: [
    { _resourceType: 'xhr', request: { method: 'GET', url: `${origin}/api/har-user`, headers: [] },
      response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }], content: { mimeType: 'application/json', text: '{"har":true}' } } },
    { _resourceType: 'image', request: { method: 'GET', url: `${origin}/logo.png`, headers: [] },
      response: { status: 200, headers: [], content: { mimeType: 'image/png' } } },
  ] } }));
  const manyHeaders = Array.from({ length: 20 }, (_, i) => ({ name: `X-H${i}`, value: String(i) }));
  const longRule = makeRule({ name: 'muitos headers', match: { url: '/api/data', matchType: 'contains', methods: [] }, response: { headers: manyHeaders, body: { type: 'none' } } });
  await setRules([longRule]);
  const harPanel = await browser.newPage();
  await harPanel.setViewport({ width: 1400, height: 1000 });
  const harPanelErrors = [];
  harPanel.on('pageerror', (e) => harPanelErrors.push(e.message));
  await harPanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${longRule.id}`);
  await delay(500);
  const listScroll = await harPanel.evaluate(() => {
    const area = document.querySelector('.kv-scroll[data-scroll-key="response-headers"]');
    const areaBox = area.getBoundingClientRect();
    const visibleRows = [...area.querySelectorAll('[data-kv-row]')].filter((row) => {
      const box = row.getBoundingClientRect();
      return box.top >= areaBox.top - 1 && box.bottom <= areaBox.bottom + 1;
    }).length;
    return { visibleRows, total: area.querySelectorAll('[data-kv-row]').length, scrolls: area.scrollHeight > area.clientHeight };
  });
  check('editor: lista de headers mostra 6 linhas e rola o resto', listScroll.visibleRows === 6 && listScroll.total === 20 && listScroll.scrolls, JSON.stringify(listScroll));
  await harPanel.screenshot({ path: path.join(screenshotDir, 'editor-lista-longa.png') });

  const fileInput = await harPanel.$('#import-file');
  await fileInput.uploadFile(harPath);
  await delay(600);
  const afterHar = await worker.evaluate(async () => chrome.storage.local.get(['webhutt.rules', 'webhutt.groups']));
  const harGroup = afterHar['webhutt.groups'].find((g) => g.name.includes('tela.har'));
  const harRules = afterHar['webhutt.rules'].filter((r) => r.groupId === harGroup?.id);
  check('HAR: um mock por chamada fetch/XHR, em grupo novo desligado',
    harGroup?.enabled === false && harRules.length === 1 && harRules[0].mode === 'mock' && harRules[0].response.body.content.includes('"har": true'),
    JSON.stringify({ group: harGroup, rules: harRules.map((r) => r.match.url) }));
  check('editor/HAR: sem erros de JavaScript', harPanelErrors.length === 0, harPanelErrors.join(' | '));
  await harPanel.close();

  // ── 5. Execução de cURL com headers proibidos (Cookie / User-Agent via DNR) ──
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const curlResult = await panel.evaluate((url) => chrome.runtime.sendMessage({
    type: 'executeCurlRequest',
    request: { url, method: 'GET', headers: [{ name: 'Cookie', value: 'sessao=123' }, { name: 'User-Agent', value: 'WebHuttBrTest/1.0' }] },
  }), `${origin}/api/echo`);
  const echoed = JSON.parse(curlResult.body || '{}');
  check('cURL: executa com Cookie e User-Agent do comando', echoed.cookie === 'sessao=123' && echoed.ua === 'WebHuttBrTest/1.0', curlResult.body);

  const panelErrors = [];
  panel.on('pageerror', (e) => panelErrors.push(e.message));
  await panel.goto(`chrome-extension://${extensionId}/panel.html?new=global`);
  await delay(300);
  const editorRendered = await panel.$eval('#editor-container', (el) => el.textContent.includes('Interceptar quando a URL'));
  check('painel: editor abre sem erros', editorRendered && panelErrors.length === 0, panelErrors.join('; '));

  const popup = await browser.newPage();
  const popupErrors = [];
  popup.on('pageerror', (e) => popupErrors.push(e.message));
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await delay(300);
  const popupRendered = await popup.$eval('#rules-list', (el) => el.children.length > 0);
  check('popup: abre sem erros', popupRendered && popupErrors.length === 0, popupErrors.join('; '));


  // ── 7. Grupos: grupo desligado desliga as regras dele ──
  const groupId = crypto.randomUUID();
  await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': [g] }),
    { id: groupId, name: 'Cenário', enabled: false, collapsed: false, createdAt: 1 });
  await setRules([makeRule({
    name: 'no grupo', groupId,
    match: { url: '/api/data', matchType: 'contains', methods: [] },
    response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '42' }] } },
  })]);
  await delay(400);
  const groupOff = await fetchJson(pageB, '/api/data');
  check('grupo desligado: regra não aplicada', groupOff.price === 10, JSON.stringify(groupOff));
  await worker.evaluate((g) => chrome.storage.local.set({ 'webhutt.groups': [g] }),
    { id: groupId, name: 'Cenário', enabled: true, collapsed: false, createdAt: 1 });
  await delay(400);
  const groupOn = await fetchJson(pageB, '/api/data');
  check('grupo ligado: regra aplicada', groupOn.price === 42, JSON.stringify(groupOn));

  // Painel: desligar o grupo pelo switch da lista para as regras dele nos dois motores, na hora.
  await setRules([
    makeRule({ name: 'grupo página', groupId, match: { url: '/api/data', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '42' }] } } }),
    makeRule({ name: 'grupo cdp', groupId, engine: 'cdp', mode: 'mock', match: { url: '/api/grupo-cdp', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'replace', content: '{"mock":"cdp"}' } } }),
  ]);
  await delay(800);
  const groupPanel = await browser.newPage();
  await groupPanel.goto(`chrome-extension://${extensionId}/panel.html`);
  await groupPanel.waitForSelector('.group-header .switch input');
  const fetchGroupResults = async () => ({
    page: (await fetchJson(pageB, '/api/data')).price,
    cdp: await pageB.evaluate(() => fetch('/api/grupo-cdp').then((r) => r.status === 200 ? r.json().then((b) => b.mock ?? 'servidor') : r.status)),
  });
  const beforeGroupClick = await fetchGroupResults();
  await groupPanel.click('.group-header .switch span');
  await delay(900);
  const afterGroupOff = await fetchGroupResults();
  const ruleSwitchesWhileOff = await groupPanel.$$eval('.rule-row.in-group .switch input', (inputs) => inputs.map((input) => input.checked));
  check('painel: switch do grupo desliga as regras dele (página e CDP)',
    beforeGroupClick.page === 42 && beforeGroupClick.cdp === 'cdp' && afterGroupOff.page === 10 && afterGroupOff.cdp === 404,
    JSON.stringify({ beforeGroupClick, afterGroupOff }));
  check('painel: com o grupo desligado, as regras aparecem desligadas', ruleSwitchesWhileOff.length === 2 && ruleSwitchesWhileOff.every((checked) => !checked),
    JSON.stringify(ruleSwitchesWhileOff));
  await groupPanel.click('.group-header .switch span');
  await delay(900);
  const afterGroupOn = await fetchGroupResults();
  check('painel: religar o grupo volta a aplicar', afterGroupOn.page === 42 && afterGroupOn.cdp === 'cdp', JSON.stringify(afterGroupOn));
  await groupPanel.close();
  await setRules([makeRule({
    name: 'no grupo', groupId,
    match: { url: '/api/data', matchType: 'contains', methods: [] },
    response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '42' }] } },
  })]);
  await delay(400);

  // Salvamento automático: mudar o nome de uma regra salva sozinho, sem clicar em Salvar e sem tirar o foco.
  const autoSaveRule = makeRule({ name: 'antes', match: { url: '/api/autosave', matchType: 'contains', methods: [] } });
  await setRules([autoSaveRule]);
  const autoSavePanel = await browser.newPage();
  await autoSavePanel.setViewport({ width: 1400, height: 1000 });
  await autoSavePanel.goto(`chrome-extension://${extensionId}/panel.html?rule=${autoSaveRule.id}`);
  await autoSavePanel.waitForSelector('.editor input[type="text"]');
  const nameInput = await autoSavePanel.$('.editor input[type="text"]');
  await nameInput.click({ clickCount: 3 });
  await nameInput.type('depois');
  await delay(1600);
  const autoSaved = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].name);
  const autoSaveState = await autoSavePanel.evaluate(() => ({
    status: document.getElementById('autosave-status')?.className ?? '',
    focused: document.activeElement?.tagName,
    value: document.activeElement?.value,
  }));
  check('editor: alteração salva sozinha, sem perder o foco', autoSaved === 'depois' && autoSaveState.focused === 'INPUT'
    && autoSaveState.value === 'depois' && autoSaveState.status.includes('status-ok'), JSON.stringify({ autoSaved, autoSaveState }));
  // Padrão da URL só salva ao sair do campo (padrão pela metade não pode interceptar).
  await openEditorStep(autoSavePanel, 'when');
  const patternInput = await autoSavePanel.$('.pm-intercept input[type="text"]');
  await patternInput.click({ clickCount: 3 });
  await patternInput.type('/api/novo-padrao');
  await delay(1600);
  const patternWhileTyping = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].match.url);
  await autoSavePanel.click('.intercept-card h3');
  await delay(1600);
  const patternAfterBlur = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules'][0].match.url);
  check('editor: padrão da URL só salva ao sair do campo', patternWhileTyping === '/api/autosave' && patternAfterBlur === '/api/novo-padrao',
    JSON.stringify({ patternWhileTyping, patternAfterBlur }));
  // Ambientes também salvam sozinhos, sem botão e sem tirar o foco.
  const autoSaveEnvironment = { id: crypto.randomUUID(), name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://a' }] };
  await worker.evaluate((environments) => chrome.storage.local.set({ 'webhutt.environments': environments }), [autoSaveEnvironment]);
  await autoSavePanel.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
  await autoSavePanel.waitForSelector('.environment-card');
  const environmentValueInput = (await autoSavePanel.$$('.environment-card .environment-variable-value'))[0];
  await environmentValueInput.click({ clickCount: 3 });
  await environmentValueInput.type('http://b');
  await delay(1400);
  const savedEnvironmentValue = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.environments'))['webhutt.environments'][0].variables[0].value);
  const environmentFocus = await autoSavePanel.evaluate(() => document.activeElement?.value);
  check('ambientes: alteração salva sozinha, sem perder o foco', savedEnvironmentValue === 'http://b' && environmentFocus === 'http://b',
    JSON.stringify({ savedEnvironmentValue, environmentFocus }));
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.environments': [] }));
  await autoSavePanel.close();
  await setRules([makeRule({
    name: 'no grupo', groupId,
    match: { url: '/api/data', matchType: 'contains', methods: [] },
    response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '42' }] } },
  })]);
  await delay(400);

  // Popup: a regra aparece dentro do grupo, e o switch dela desliga só a regra.
  const groupPopup = await browser.newPage();
  await groupPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await groupPopup.waitForSelector('.group-rules .rule-item', { timeout: 3000 });
  const nestedNames = await groupPopup.$$eval('.group-rules .rule-name', (els) => els.map((el) => el.textContent));
  check('popup: regra listada dentro do grupo', nestedNames.includes('no grupo'), JSON.stringify(nestedNames));
  await groupPopup.click('.group-rules .rule-item .rule-check');
  await delay(400);
  const ruleOffByPopup = await fetchJson(pageB, '/api/data');
  const groupStillOn = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.groups'))['webhutt.groups'][0].enabled);
  check('popup: switch da regra desliga a regra e mantém o grupo', ruleOffByPopup.price === 10 && groupStillOn === true,
    `${JSON.stringify(ruleOffByPopup)}, grupo ligado: ${groupStillOn}`);
  await groupPopup.close();
  await setRules([]);

  // ── 8. Escuta pelo motor página ──
  const readCaptures = async () => {
    const reader = await browser.newPage();
    await reader.goto(`chrome-extension://${extensionId}/panel.html`);
    const data = await reader.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('webhutt-capture');
      open.onsuccess = () => {
        const tx = open.result.transaction(['exchanges', 'bodies']);
        const all = tx.objectStore('exchanges').getAll();
        const bodies = tx.objectStore('bodies').getAll();
        tx.oncomplete = () => resolve({ exchanges: all.result, bodies: bodies.result });
      };
    }));
    await reader.close();
    return data;
  };
  await worker.evaluate((tabId) => chrome.storage.session.set({
    'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
  }), tabB);
  await delay(400);
  await pageB.evaluate(() => fetch('/api/data?origem=escuta', { method: 'POST', body: '{"a":1}' }).then((r) => r.text()));
  await xhrJson(pageB, '/api/echo?xhr=1');
  await delay(600);
  const pageCaptures = await readCaptures();
  const capturedFetch = pageCaptures.exchanges.find((e) => e.request.url.includes('origem=escuta'));
  const capturedFetchBody = pageCaptures.bodies.find((b) => b.id === capturedFetch?.id);
  check('escuta/página: fetch gravado com bodies', capturedFetch?.request.method === 'POST'
    && capturedFetchBody?.requestBody === '{"a":1}' && capturedFetchBody?.responseBody?.includes('"Ana"'),
    JSON.stringify({ method: capturedFetch?.request.method, bodies: capturedFetchBody }));
  check('escuta/página: XHR gravado', pageCaptures.exchanges.some((e) => e.resourceType === 'xhr' && e.request.url.includes('xhr=1')));

  // ── 9. Escuta completa (CDP): pega o HTML do documento ──
  await worker.evaluate(() => chrome.storage.session.set({
    'webhutt.listenState': { active: true, engine: 'cdp', scope: { type: 'global' }, startedAt: Date.now() },
  }));
  await delay(800);
  await pageB.goto(`${origin}/page?escuta=cdp`);
  await delay(800);
  const cdpCaptures = await readCaptures();
  const capturedDoc = cdpCaptures.exchanges.find((e) => e.source === 'cdp' && e.request.url.includes('escuta=cdp'));
  const capturedDocBody = cdpCaptures.bodies.find((b) => b.id === capturedDoc?.id);
  check('escuta/CDP: documento gravado com body', capturedDoc?.resourceType === 'document' && capturedDocBody?.responseBody?.includes('ORIGINAL'),
    JSON.stringify({ type: capturedDoc?.resourceType, body: capturedDocBody?.responseBody?.slice(0, 60) }));
  await worker.evaluate(() => chrome.storage.session.set({
    'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } },
  }));

  // ── 10. Interface: criar regra a partir da escuta e importar cURL no card estilo Postman ──
  const ui = await browser.newPage();
  await ui.setViewport({ width: 1400, height: 1000 });
  const uiErrors = [];
  ui.on('pageerror', (e) => uiErrors.push(e.message));
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=listen`);
  await delay(500);
  await ui.type('#listen-search', 'origem=escuta');
  await delay(200);
  await ui.click('#listen-list .listen-item');
  await delay(300);
  await ui.screenshot({ path: path.join(screenshotDir, 'escuta.png') });
  const [createButton] = await ui.$$('xpath/.//button[contains(., "Criar regra da requisição")]');
  await createButton.click();
  await delay(300);
  const fromCapture = await ui.evaluate(() => ({
    url: document.querySelector('.pm-url')?.value,
    pattern: document.querySelector('.pm-intercept input')?.value,
    body: [...document.querySelectorAll('.editor textarea'), ...document.querySelectorAll('.editor [data-code-field]')]
      .map((t) => t.webHuttBrCodeField?.getValue() ?? t.value).join('\n'),
  }));
  check('UI: regra criada da escuta já vem preenchida', fromCapture.url?.includes('origem=escuta')
    && fromCapture.pattern === `${origin}/api/data` && fromCapture.body.includes('"Ana"'), JSON.stringify(fromCapture).slice(0, 200));
  const [saveButton] = await ui.$$('xpath/.//div[contains(@class,"editor-actions")]//button[contains(., "Criar regra")]');
  await saveButton.click();
  await delay(400);
  const savedRules = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']);
  check('UI: regra da escuta salva', savedRules?.length === 1 && savedRules[0].match.methods[0] === 'POST', JSON.stringify(savedRules?.map((r) => r.name)));

  await ui.goto(`chrome-extension://${extensionId}/panel.html?new=global`);
  await delay(300);
  const [importButton] = await ui.$$('xpath/.//button[contains(., "Importar cURL")]');
  await importButton.click();
  await delay(200);
  await ui.type('.pm-import textarea', `curl '${origin}/api/echo?x=1' -H 'Authorization: Bearer abc' --data-raw '{"a":1}'`);
  const [applyButton] = await ui.$$('xpath/.//div[contains(@class,"pm-import")]//button[normalize-space(.)="Importar"]');
  await applyButton.click();
  await delay(300);
  const imported = await ui.evaluate(() => ({
    method: document.querySelector('.pm-method')?.value,
    url: document.querySelector('.pm-url')?.value,
    pattern: document.querySelector('.pm-intercept input')?.value,
    name: document.querySelector('.editor input')?.value,
  }));
  check('UI: importar cURL monta a requisição no card', imported.method === 'POST' && imported.url === `${origin}/api/echo?x=1`
    && imported.pattern === `${origin}/api/echo` && imported.name === 'POST /api/echo', JSON.stringify(imported));
  const [sendButton] = await ui.$$('xpath/.//button[contains(., "Enviar")]');
  await sendButton.click();
  await delay(800);
  const responseText = await ui.$eval('.pm-response', (el) => el.textContent);
  check('UI: Enviar mostra a resposta real', responseText.includes('200') && responseText.includes('POST'), responseText.slice(0, 120));
  await ui.screenshot({ path: path.join(screenshotDir, 'editor.png'), fullPage: true });
  check('UI: sem erros de JavaScript', uiErrors.length === 0, uiErrors.join('; '));

  // ── 14. Configurações: paleta de cores ──
  // O editor ficou com a regra importada sem salvar: aceita o aviso de sair da página.
  ui.on('dialog', (dialog) => void dialog.accept());
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
  await delay(400);
  await ui.screenshot({ path: path.join(screenshotDir, 'config-roxo.png') });
  const defaultPalette = await ui.evaluate(() => ({
    attribute: document.documentElement.dataset.palette ?? null,
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
  }));
  check('config: Capivara é a paleta padrão', defaultPalette.attribute === null && defaultPalette.accent === '#f97316',
    JSON.stringify(defaultPalette));
  const [oceanCard] = await ui.$$('xpath/.//button[contains(@class,"palette-card")][contains(., "Oceano")]');
  await oceanCard.click();
  await delay(400);
  const paletteState = await ui.evaluate(async () => ({
    applied: document.documentElement.dataset.palette,
    saved: (await chrome.storage.local.get('webhutt.appearance'))['webhutt.appearance']?.palette,
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
  }));
  check('config: paleta escolhida é aplicada e salva', paletteState.applied === 'ocean' && paletteState.saved === 'ocean'
    && paletteState.accent === '#0284c7', JSON.stringify(paletteState));
  await ui.screenshot({ path: path.join(screenshotDir, 'config-oceano.png') });
  const popupWithPalette = await browser.newPage();
  await popupWithPalette.setViewport({ width: 380, height: 600 });
  await popupWithPalette.goto(`chrome-extension://${extensionId}/popup.html`);
  await delay(400);
  const popupPalette = await popupWithPalette.evaluate(() => document.documentElement.dataset.palette);
  check('config: popup usa a paleta salva', popupPalette === 'ocean', String(popupPalette));
  await popupWithPalette.close();
  const [lightCard] = await ui.$$('xpath/.//button[contains(@class,"palette-card")][contains(., "Claro")]');
  await lightCard.click();
  await delay(300);
  await ui.goto(`chrome-extension://${extensionId}/panel.html?new=global`);
  await delay(400);
  await ui.screenshot({ path: path.join(screenshotDir, 'config-claro-editor.png') });
  await worker.evaluate(() => chrome.storage.local.remove('webhutt.appearance'));

  // ── 15. Arrastar uma regra sem grupo para dentro de um grupo (e de volta) ──
  await ui.goto(`chrome-extension://${extensionId}/panel.html`);
  await delay(400);
  const dragRuleTo = (headerText) => ui.evaluate((text) => {
    const row = [...document.querySelectorAll('.rule-row')].find((r) => r.textContent.includes('POST /api/data'));
    const target = [...document.querySelectorAll('.group-header')].find((h) => h.textContent.includes(text));
    const dataTransfer = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    const highlighted = target.classList.contains('drop-target');
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    row.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    return highlighted;
  }, headerText);
  const readRuleGroupId = async () => (await worker.evaluate(async () =>
    (await chrome.storage.local.get('webhutt.rules'))['webhutt.rules']))[0]?.groupId;
  const wasHighlighted = await dragRuleTo('Cenário');
  await delay(400);
  const groupedId = await readRuleGroupId();
  const groupInList = await ui.evaluate(() => {
    // Cada grupo é um cartão: o cabeçalho e, logo abaixo, as regras dele.
    const header = [...document.querySelectorAll('#rule-list .group-card > .group-header')].find((el) => el.textContent.includes('Cenário'));
    const firstRow = header?.nextElementSibling?.firstElementChild;
    return firstRow?.classList.contains('in-group') && firstRow?.textContent.includes('POST /api/data');
  });
  check('arrastar: regra sem grupo entra no grupo', wasHighlighted && groupedId === groupId && groupInList,
    JSON.stringify({ wasHighlighted, groupedId, groupInList }));
  await ui.screenshot({ path: path.join(screenshotDir, 'arrastar-grupo.png') });
  await dragRuleTo('Sem grupo');
  await delay(400);
  check('arrastar: soltar em "Sem grupo" tira do grupo', (await readRuleGroupId()) === undefined);

  // ── 16. Idioma: inglês nas Configurações muda painel e popup na hora; Ajuda nos dois idiomas ──
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=help`);
  await delay(400);
  const helpInPortuguese = await ui.evaluate(() => ({
    sections: document.querySelectorAll('#help-view .help-section').length,
    title: document.querySelector('#help-view h2')?.textContent,
    visible: !document.getElementById('help-view').classList.contains('hidden'),
  }));
  check('ajuda: abre pelo ?view=help em português', helpInPortuguese.visible && helpInPortuguese.sections >= 10
    && helpInPortuguese.title === 'Como o WebHuttBr funciona', JSON.stringify(helpInPortuguese));
  await ui.screenshot({ path: path.join(screenshotDir, 'ajuda-pt.png') });

  const popupForLanguage = await browser.newPage();
  await popupForLanguage.setViewport({ width: 380, height: 600 });
  await popupForLanguage.goto(`chrome-extension://${extensionId}/popup.html`);
  await delay(400);
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
  await delay(400);
  await ui.select('#language-select', 'en');
  await delay(500);
  const panelInEnglish = await ui.evaluate(async () => ({
    lang: document.documentElement.lang,
    tabs: [...document.querySelectorAll('.app-rail .rail-item:not(.hidden)')].map((b) => b.textContent.trim()),
    search: document.getElementById('rule-search').placeholder,
    credit: document.querySelector('.made-by')?.textContent,
    settingsTitle: document.querySelector('#settings-view h2')?.textContent,
    saved: (await chrome.storage.local.get('webhutt.language'))['webhutt.language'],
  }));
  check('idioma: painel troca para inglês na hora e salva a escolha', panelInEnglish.lang === 'en' && panelInEnglish.saved === 'en'
    && panelInEnglish.tabs.join('|') === 'Rules|Listen|Collections|Recordings|Responses|Sessions|Personas|Log|Time|Proxy|Scripts|Page|Chaos|Settings|Help' && panelInEnglish.search === 'Search rules or run a command…'
    && panelInEnglish.credit?.includes('with ♥ from Starley - Mestre Jedi') && panelInEnglish.settingsTitle === 'Settings',
    JSON.stringify(panelInEnglish));
  const popupInEnglish = await popupForLanguage.evaluate(() => ({
    newTabRule: document.getElementById('new-tab-rule').textContent.trim(),
    panel: document.getElementById('open-panel').textContent.trim(),
    rulesTitle: document.querySelector('[data-i18n="popup.rulesSection"]')?.textContent,
    hasIcon: !!document.querySelector('#open-panel svg.icon'),
    credit: document.querySelector('.made-by')?.textContent,
  }));
  check('idioma: popup aberto também troca para inglês (sem perder ícones)', popupInEnglish.newTabRule === 'Tab rule'
    && popupInEnglish.panel === 'Panel' && popupInEnglish.rulesTitle === 'Rules that apply to this tab' && popupInEnglish.hasIcon
    && popupInEnglish.credit?.includes('with ♥ from'),
    JSON.stringify(popupInEnglish));
  await popupForLanguage.screenshot({ path: path.join(screenshotDir, 'popup-en.png') });
  await popupForLanguage.close();
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=help`);
  await delay(400);
  const helpInEnglish = await ui.evaluate(() => document.querySelector('#help-view h2')?.textContent);
  check('ajuda: em inglês depois de recarregar', helpInEnglish === 'How WebHuttBr works', String(helpInEnglish));
  await ui.screenshot({ path: path.join(screenshotDir, 'ajuda-en.png') });
  await ui.goto(`chrome-extension://${extensionId}/panel.html?new=global`);
  await delay(400);
  const editorInEnglish = await ui.$eval('#editor-container', (el) => el.textContent.includes('Intercept when the URL'));
  check('idioma: editor de regra em inglês', editorInEnglish);
  await ui.screenshot({ path: path.join(screenshotDir, 'editor-en.png') });
  const englishTitle = await ui.title();
  check('idioma: título da aba do painel em inglês', englishTitle === 'WebHuttBr — Panel', englishTitle);
  const manifestNames = await worker.evaluate(() => ({
    name: chrome.i18n.getMessage('extensionName'),
    description: chrome.i18n.getMessage('extensionDescription'),
  }));
  check('manifest: nome e descrição vêm de _locales', manifestNames.name.startsWith('WebHuttBr — ') && manifestNames.description.length > 20,
    JSON.stringify(manifestNames));

  // "Automático" apaga a escolha e volta ao idioma do navegador (aqui, o headless diz en-US).
  await ui.goto(`chrome-extension://${extensionId}/panel.html?view=settings`);
  await delay(400);
  await ui.select('#language-select', 'auto');
  await delay(500);
  const automaticLanguage = await ui.evaluate(async () => ({
    saved: (await chrome.storage.local.get('webhutt.language'))['webhutt.language'] ?? null,
    lang: document.documentElement.lang,
    browser: navigator.language,
    selected: document.getElementById('language-select').value,
  }));
  check('idioma: "Automático" remove a escolha e segue o navegador', automaticLanguage.saved === null
    && automaticLanguage.lang === (automaticLanguage.browser.toLowerCase().startsWith('pt') ? 'pt-BR' : 'en')
    && automaticLanguage.selected === 'auto', JSON.stringify(automaticLanguage));
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));

  // ── 17. Lista de regras com largura arrastável (padrão 300 px, mínimo 240 px) ──
  await ui.goto(`chrome-extension://${extensionId}/panel.html`);
  await delay(400);
  const readSidebarWidth = () => ui.$eval('#rules-view aside', (el) => Math.round(el.getBoundingClientRect().width));
  const dragSidebarBy = async (dx) => {
    const box = await (await ui.$('#rules-view .pane-resizer')).boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + 200;
    await ui.mouse.move(x, y);
    await ui.mouse.down();
    await ui.mouse.move(x + dx, y, { steps: 8 });
    await ui.mouse.up();
    await delay(300);
  };
  const initialWidth = await readSidebarWidth();
  await dragSidebarBy(160);
  const widenedWidth = await readSidebarWidth();
  const savedLayout = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.paneWidths'))['webhutt.paneWidths']);
  check('lista: arrastar a borda alarga e salva a largura', widenedWidth >= initialWidth + 150 && savedLayout?.rules === widenedWidth,
    JSON.stringify({ initialWidth, widenedWidth, savedLayout }));
  await ui.reload();
  await delay(400);
  check('lista: largura continua depois de recarregar', (await readSidebarWidth()) === widenedWidth);
  await dragSidebarBy(-600);
  const narrowestWidth = await readSidebarWidth();
  check('lista: padrão de 300 px e não fica menor que o mínimo (240 px)', narrowestWidth === 240 && initialWidth === 300,
    JSON.stringify({ initialWidth, narrowestWidth }));
  await worker.evaluate(() => chrome.storage.local.remove('webhutt.paneWidths'));

  check('config: sem erros de JavaScript', uiErrors.length === 0, uiErrors.join('; '));
} finally {
  await browser.close();
  server.close();
  await rm(userDataDir, { recursive: true, force: true });
}

// ── 6. Aba aberta ANTES de instalar/atualizar a extensão (navegador separado) ──
// O Chrome não injeta content scripts em abas já abertas; a extensão injeta no onInstalled.
{
  const dir = await mkdtemp(path.join(tmpdir(), 'webhutt-e2e-'));
  const freshBrowser = await puppeteer.launch({
    executablePath: browserPath, headless: true, pipe: true, enableExtensions: true, userDataDir: dir, args: ['--no-first-run'],
  });
  const server2 = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': req.url.startsWith('/api') ? 'application/json' : 'text/html' });
    res.end(req.url.startsWith('/api') ? JSON.stringify({ user: { name: 'Ana' }, price: 10 }) : '<h1>x</h1>');
  });
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  try {
    const oldTab = await freshBrowser.newPage();
    await oldTab.goto(`http://127.0.0.1:${server2.address().port}/page`);
    const id = await freshBrowser.installExtension(extensionPath);
    await delay(1500);
    // A instalação abriu o painel na boas-vindas: fecha, para o teste do popup real contar só o painel abaixo.
    for (const page of await freshBrowser.pages()) if (page.url().includes('/panel.html')) await page.close();
    const extensionPage = await freshBrowser.newPage();
    await extensionPage.goto(`chrome-extension://${id}/panel.html`);
    await extensionPage.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));
    await extensionPage.evaluate((r) => chrome.storage.local.set({ 'webhutt.rules': r }), [makeRule({
      match: { url: '/api', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'price', value: '5' }, { op: 'set', path: '', value: '' }] } },
    })]);
    await delay(400);
    const viaFetch = await oldTab.evaluate(() => fetch('/api').then((r) => r.json()));
    check('aba aberta antes da instalação: fetch alterado sem recarregar', viaFetch.price === 5 && viaFetch.user?.name === 'Ana', JSON.stringify(viaFetch));
    const viaXhr = await oldTab.evaluate(() => new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api');
      xhr.onloadend = () => resolve(JSON.parse(xhr.responseText));
      xhr.send();
    }));
    check('aba aberta antes da instalação: XHR alterado', viaXhr.price === 5, JSON.stringify(viaXhr));

    // ── 11. Popup de verdade (aberto pela barra) reaproveita o painel já aberto ──
    // Precisa ser o popup real: ele fecha ao perder o foco, e uma aba comum com popup.html
    // não reproduz isso (foi assim que o problema passou no teste anterior).
    const countPanelTabs = async () => (await freshBrowser.pages()).filter((p) => p.url().includes('/panel.html')).length;
    const panelTabsBefore = await countPanelTabs();
    const clickInRealPopup = async (selector) => {
      await oldTab.bringToFront();
      const popupTarget = freshBrowser.waitForTarget((t) => t.url().endsWith('/popup.html'), { timeout: 5000 });
      await extensionPage.evaluate(() => chrome.action.openPopup());
      const popupPage = await (await popupTarget).asPage();
      await popupPage.waitForSelector(selector, { timeout: 3000 });
      await delay(300);
      await popupPage.click(selector).catch(() => undefined); // o popup pode fechar no meio do clique
      await delay(900);
    };
    try {
      await clickInRealPopup('#open-panel');
      check('popup real: "Painel" foca o painel aberto', (await countPanelTabs()) === panelTabsBefore, `${panelTabsBefore} → ${await countPanelTabs()}`);
      await clickInRealPopup('.rule-item .grow');
      const shownName = await extensionPage.$eval('.editor input', (el) => el.value).catch(() => undefined);
      check('popup real: clicar na regra mostra no painel aberto', (await countPanelTabs()) === panelTabsBefore && shownName === 'regra',
        `abas: ${await countPanelTabs()}, regra: ${shownName}`);
    } catch (error) {
      check('popup real: abrir pela barra', false, String(error));
    }

    // ── 12. Regra malformada (ex.: JSON editado à mão) não quebra o fetch do site ──
    await extensionPage.evaluate((r) => chrome.storage.local.set({ 'webhutt.rules': r }), [{
      ...makeRule({ response: { headers: [], body: { type: 'none' } } }),
      match: { url: '/api', matchType: 'contains' }, // sem methods
    }]);
    await delay(400);
    const withBrokenRule = await oldTab.evaluate(() => fetch('/api').then((r) => r.json()).catch((e) => ({ error: String(e) })));
    check('regra malformada: fetch segue com a resposta original', withBrokenRule.price === 10, JSON.stringify(withBrokenRule));
    const xhrWithBrokenRule = await oldTab.evaluate(() => new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api');
      xhr.onloadend = () => resolve({ status: xhr.status, text: xhr.responseText });
      xhr.send();
    }).catch((e) => ({ error: String(e) })));
    check('regra malformada: XHR segue com a resposta original', xhrWithBrokenRule.status === 200 && xhrWithBrokenRule.text.includes('10'),
      JSON.stringify(xhrWithBrokenRule));

    // ── 13. Crédito do autor e ícones no popup e no painel ──
    await extensionPage.reload();
    await delay(400);
    const branding = await extensionPage.evaluate(() => ({
      credit: document.querySelector('.made-by')?.textContent,
      href: document.querySelector('.made-by')?.getAttribute('href'),
      coffee: document.querySelector('.buy-coffee')?.textContent,
      coffeeHref: document.querySelector('.buy-coffee')?.getAttribute('href'),
      // O rodapé cabe na largura mínima da barra (340 px): nada passa da borda.
      footerFits: (() => { const f = document.querySelector('.made-by-footer'); return f.scrollWidth <= f.clientWidth; })(),
      icons: document.querySelectorAll('svg.icon').length,
    }));
    check('painel: crédito "com ♥ de Starley - Mestre Jedi" e ícones', branding.credit?.includes('com ♥ de Starley - Mestre Jedi')
      && branding.href === 'https://github.com/StarleyDev' && branding.icons >= 8, JSON.stringify(branding));
    check('painel: botão "☕ Um café?" leva ao GitHub Sponsors e cabe no rodapé', branding.coffee === '☕ Um café?'
      && branding.coffeeHref === 'https://github.com/sponsors/StarleyDev' && branding.footerFits, JSON.stringify(branding));
    await extensionPage.screenshot({ path: path.join(screenshotDir, 'painel-icones.png') });
  } finally {
    await freshBrowser.close();
    server2.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} verificações passaram.`);
process.exit(failed ? 1 : 0);
