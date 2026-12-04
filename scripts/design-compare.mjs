/**
 * Prints para comparar a interface com os mockups de design: renderiza os mockups (HTML em
 * MOCKUP_DIR, padrão ~/Downloads) e a extensão (dist/) com dados parecidos, no mesmo tamanho.
 * Uso: npm run build && node scripts/design-compare.mjs [pasta-de-saída]
 * Gera mock-*.png e ext-*.png lado a lado na pasta de saída (padrão: os.tmpdir()/design-compare).
 */
import http from 'node:http';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const browserPath = process.env.BROWSER_PATH ?? '/usr/bin/brave';
const mockupDir = process.env.MOCKUP_DIR ?? path.join(homedir(), 'Downloads');
const outDir = process.argv[2] ?? path.join(tmpdir(), 'design-compare');
const extensionPath = path.resolve('dist');
await mkdir(outDir, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const PANEL_VIEWPORT = { width: 1400, height: 1000 };
const POPUP_VIEWPORT = { width: 420, height: 1000 };

// ── Mockups ──
const mockBrowser = await puppeteer.launch({ executablePath: browserPath, headless: true });
try {
  const panel = await mockBrowser.newPage();
  await panel.setViewport(PANEL_VIEWPORT);
  await panel.goto(`file://${path.join(mockupDir, 'webhuttbr_mockup_interativo_pro.html')}`, { waitUntil: 'networkidle0' });
  await delay(600);
  await panel.screenshot({ path: path.join(outDir, 'mock-panel-rules.png') });
  await panel.evaluate(() => { toggleMoreConditions(); setBodyMode('replace'); toggleChangeRequest(); });
  await delay(200);
  await panel.screenshot({ path: path.join(outDir, 'mock-panel-rules-expanded.png'), fullPage: true });
  for (const tab of ['listen', 'log', 'settings']) {
    await panel.evaluate((t) => switchMainTab(t), tab);
    await delay(200);
    await panel.screenshot({ path: path.join(outDir, `mock-panel-${tab}.png`) });
  }
  const popup = await mockBrowser.newPage();
  await popup.setViewport(POPUP_VIEWPORT);
  await popup.goto(`file://${path.join(mockupDir, 'webhuttbr_extension_popup_pro.html')}`, { waitUntil: 'networkidle0' });
  await delay(600);
  await popup.evaluate(() => { toggleGroupExpand('g-icons'); simulateRuleHit(); simulateRuleHit(); });
  await delay(200);
  await popup.screenshot({ path: path.join(outDir, 'mock-popup.png'), fullPage: true });
} finally {
  await mockBrowser.close();
}

/**
 * Grava algumas trocas na Escuta (como as do mockup): liga a escuta, faz fetch numa página local
 * (uma alterada por regra, um GraphQL, um 429 e um GET comum) e desliga.
 */
async function recordListenTraffic(browser, worker) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Escuta</title><h1>escuta</h1>');
      return;
    }
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname.includes('desafios')) return json(200, { cpf: '73612345168', status: 'PENDENTE', saldoPontos: 1200 });
    if (url.pathname.includes('graphql')) return json(200, { data: { wallet: { saldo: 420 } } });
    if (url.pathname.includes('resgate')) return json(429, { erro: 'Muitas requisições' });
    return json(200, { trips: 12 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const now = Date.now();
  const listenRule = {
    id: crypto.randomUUID(), name: 'GET /auth/hotsite/v1/desafios/lista', enabled: true, scope: { type: 'global' }, engine: 'page',
    mode: 'modify', match: { url: `${origin}/auth/hotsite/v1/desafios/lista`, matchType: 'contains', methods: ['GET'] },
    response: { headers: [], body: { type: 'replace', content: '{"cpf":"73612345168","status":"CONCLUIDO","saldoPontos":9500}' } },
    delayMs: 0, createdAt: now, updatedAt: now,
  };
  await worker.evaluate(async (rule) => {
    const { 'webhutt.rules': saved = [] } = await chrome.storage.local.get('webhutt.rules');
    await chrome.storage.local.set({ 'webhutt.rules': [...saved, rule] });
  }, listenRule);
  const page = await browser.newPage();
  await page.goto(`${origin}/page`);
  await worker.evaluate(() => chrome.storage.session.set({
    'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'global' }, startedAt: Date.now() },
  }));
  await delay(600);
  await page.evaluate(async () => {
    await fetch('/api/transportation/schedule/GetTrizyFrequencia?linha=12').then((r) => r.text());
    await fetch('/auth/hotsite/v1/resgate', { method: 'POST', body: '{"premio":1}' }).then((r) => r.text());
    await fetch('/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationName: 'GetUserWallet', query: 'query GetUserWallet { wallet { saldo } }' }) }).then((r) => r.text());
    await fetch('/auth/hotsite/v1/desafios/lista?cpf=73612345168').then((r) => r.text());
  });
  await delay(800);
  await worker.evaluate(() => chrome.storage.session.set({
    'webhutt.listenState': { active: false, engine: 'page', scope: { type: 'global' } },
  }));
  await page.close();
  server.close();
}

// ── Extensão, com dados parecidos com os do mockup ──
const userDataDir = await mkdtemp(path.join(tmpdir(), 'webhutt-design-'));
const browser = await puppeteer.launch({
  executablePath: browserPath, headless: true, userDataDir,
  args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, '--no-first-run'],
});
try {
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'));
  const worker = await swTarget.worker();
  const extensionId = new URL(swTarget.url()).host;
  const site = await browser.newPage();
  await site.goto('data:text/html,<title>Desafios</title><h1>site</h1>');
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.title === 'Desafios')?.id ?? -1);
  const now = Date.now();
  const makeRule = (partial) => ({
    id: crypto.randomUUID(), enabled: true, scope: { type: 'global' }, engine: 'page', mode: 'modify',
    match: { url: '', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'none' } },
    delayMs: 0, createdAt: now, updatedAt: now, ...partial,
  });
  const groups = [
    { id: 'g1', name: 'Icons', enabled: true, collapsed: false, createdAt: now },
    { id: 'g2', name: 'Vector', enabled: true, collapsed: false, createdAt: now },
  ];
  const mainRule = makeRule({
    name: 'GET /auth/hotsite/v1/desafios/lista', groupId: 'g1', scope: { type: 'tab', tabId, tabTitle: 'Desafios' },
    match: { url: 'https://api.dev.exemplo.com.br/auth', matchType: 'contains', methods: ['GET'] },
    curl: { url: 'https://api.dev.exemplo.com.br/auth/hotsite/v1/desafios/lista?id=123', method: 'GET', headers: [{ name: 'Accept', value: 'application/json' }] },
  });
  const rules = [
    mainRule,
    makeRule({
      name: 'GET /api/transportation/schedule/GetFreq', groupId: 'g2', enabled: false, mode: 'mock', delayMs: 350,
      match: { url: 'https://qa.exemplo.com/api/transportation/schedule/GetFreq', matchType: 'contains', methods: ['GET'] },
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"trips":12}' } },
    }),
  ];
  await worker.evaluate((data) => chrome.storage.local.set(data), {
    'webhutt.language': 'en', 'webhutt.rules': rules, 'webhutt.groups': groups,
    'webhutt.environments': [{ id: 'e1', name: 'Dev', variables: [{ name: 'baseUrl', value: 'https://api.dev.exemplo.com.br' }, { name: 'token', value: 'Bearer abc123' }] }],
    'webhutt.activeEnvironmentId': 'e1',
  });
  const panel = await browser.newPage();
  await panel.setViewport(PANEL_VIEWPORT);
  await panel.goto(`chrome-extension://${extensionId}/panel.html?rule=${mainRule.id}`);
  await delay(800);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules.png') });
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules-expanded.png'), fullPage: true });
  await recordListenTraffic(browser, worker);
  for (const view of ['listen', 'log', 'settings']) {
    await panel.goto(`chrome-extension://${extensionId}/panel.html?view=${view}`);
    await delay(600);
    if (view === 'listen') {
      await panel.click('#listen-list .listen-item');
      await delay(300);
    }
    await panel.screenshot({ path: path.join(outDir, `ext-panel-${view}.png`) });
  }
  await site.bringToFront();
  const popup = await browser.newPage();
  await popup.setViewport(POPUP_VIEWPORT);
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await delay(800);
  await popup.screenshot({ path: path.join(outDir, 'ext-popup.png'), fullPage: true });
} finally {
  await browser.close();
}
console.log(`Prints em ${outDir}`);
