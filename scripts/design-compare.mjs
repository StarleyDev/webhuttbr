/**
 * Prints para comparar a interface com os mockups de design: renderiza os mockups (HTML em
 * MOCKUP_DIR, padrão ~/Downloads) e a extensão (dist/) com dados parecidos, no mesmo tamanho.
 * Uso: npm run build && node scripts/design-compare.mjs [pasta-de-saída]
 * Gera mock-*.png e ext-*.png lado a lado na pasta de saída (padrão: os.tmpdir()/design-compare).
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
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
  // Faixa de aviso (guardrail), escondida por padrão no mockup.
  await panel.evaluate(() => document.getElementById('guardrail-banner').classList.remove('hidden'));
  await panel.screenshot({ path: path.join(outDir, 'mock-panel-hazard.png'), clip: { x: 0, y: 0, width: 1400, height: 200 } });
  await panel.evaluate(() => document.getElementById('guardrail-banner').classList.add('hidden'));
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
  // Arquivo local (file://): o painel só lista abas http(s)/file, e o selo mostra "TAB #id" em vez de "aba fechada".
  const sitePath = path.join(userDataDir, 'desafios.html');
  await writeFile(sitePath, '<title>Desafios</title><h1>site</h1>');
  await site.goto(`file://${sitePath}`);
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
    'webhutt.environments': [{ id: 'e1', name: 'Dev', variables: [{ name: 'baseUrl', value: 'https://api.dev.exemplo.com.br' }] }],
    'webhutt.activeEnvironmentId': 'e1',
  });
  // Log com entradas (a do topo com antes × depois) e a Escuta gravando, como no mockup.
  const makeHit = (secondsAgo, partial) => ({
    at: now - secondsAgo * 1000, tabId, ruleId: mainRule.id, ruleName: mainRule.name, engine: 'page', method: 'GET',
    url: 'https://api.dev.exemplo.com.br/auth/hotsite/v1/desafios/lista', status: 200, ...partial,
  });
  await worker.evaluate((data) => chrome.storage.session.set(data), {
    'webhutt.hitLog': [
      makeHit(106, {}),
      makeHit(16, { ruleName: 'Rate Limit Simulator (429)', url: 'https://api.dev.exemplo.com.br/auth/hotsite/v1/resgate', status: 429, change: { originalStatus: 200 } }),
      makeHit(0, { change: { originalStatus: 200, originalBody: '{"items":[]}', finalBody: '{"items":[1]}' } }),
    ],
    'webhutt.listenState': { active: true, scope: { type: 'global' }, engine: 'page', startedAt: now },
  });
  const panel = await browser.newPage();
  await panel.setViewport(PANEL_VIEWPORT);
  await panel.goto(`chrome-extension://${extensionId}/panel.html?rule=${mainRule.id}`);
  await delay(800);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules.png') });
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules-expanded.png'), fullPage: true });
  for (const view of ['listen', 'log', 'settings']) {
    await panel.goto(`chrome-extension://${extensionId}/panel.html?view=${view}`);
    await delay(600);
    await panel.screenshot({ path: path.join(outDir, `ext-panel-${view}.png`) });
  }
  // Log com o antes × depois aberto, e o menu "⋯" de um grupo (sem equivalente no mockup).
  await panel.goto(`chrome-extension://${extensionId}/panel.html?view=log`);
  await delay(600);
  await panel.click('.log-action');
  await delay(300);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-log-expanded.png') });
  await panel.goto(`chrome-extension://${extensionId}/panel.html?rule=${mainRule.id}`);
  await delay(600);
  await panel.hover('.rule-row');
  await panel.click('.group-menu-button');
  await delay(200);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-group-menu.png'), clip: { x: 0, y: 0, width: 700, height: 500 } });
  // Faixa de aviso: a regra principal com atraso alto.
  await worker.evaluate((rule) => chrome.storage.local.get('webhutt.rules').then((data) => chrome.storage.local.set({
    'webhutt.rules': data['webhutt.rules'].map((r) => (r.id === rule ? { ...r, delayMs: 1500 } : r)),
  })), mainRule.id);
  await panel.goto(`chrome-extension://${extensionId}/panel.html?rule=${mainRule.id}`);
  await delay(600);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-hazard.png'), clip: { x: 0, y: 0, width: 1400, height: 200 } });
  // O popup volta ao estado de antes (Escuta parada), para o print dele não mudar por causa do painel.
  await worker.evaluate(() => chrome.storage.session.set({ 'webhutt.listenState': { active: false, scope: { type: 'global' }, engine: 'page' } }));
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
