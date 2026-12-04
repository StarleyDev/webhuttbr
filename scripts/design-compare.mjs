/**
 * Prints para comparar a interface com os mockups de design: renderiza os mockups (HTML em
 * MOCKUP_DIR, padrão ~/Downloads) e a extensão (dist/) com dados parecidos, no mesmo tamanho.
 * Uso: npm run build && node scripts/design-compare.mjs [pasta-de-saída]
 * Gera mock-*.png e ext-*.png lado a lado na pasta de saída (padrão: os.tmpdir()/design-compare).
 */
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

// ── Mockups (SKIP_MOCKUPS=1 reaproveita os prints já gerados: o mockup depende do CDN do Tailwind) ──
const mockBrowser = process.env.SKIP_MOCKUPS ? undefined : await puppeteer.launch({ executablePath: browserPath, headless: true });
if (mockBrowser) try {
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
    'webhutt.environments': [{ id: 'e1', name: 'Dev', variables: [{ name: 'baseUrl', value: 'https://api.dev.exemplo.com.br' }] }],
    'webhutt.activeEnvironmentId': 'e1',
  });
  const panel = await browser.newPage();
  await panel.setViewport(PANEL_VIEWPORT);
  await panel.goto(`chrome-extension://${extensionId}/panel.html?rule=${mainRule.id}`);
  await delay(800);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules.png') });
  // Mesmos estados do mockup: mais condições, alterar a requisição aberto e body "Substituir".
  await panel.setViewport({ ...PANEL_VIEWPORT, height: 1500 });
  await panel.evaluate(() => document.querySelector('details.pm-conditions > summary')?.click());
  await delay(100);
  await panel.evaluate(() => document.querySelector('details.request-changes > summary')?.click());
  await delay(100);
  await panel.evaluate(() => {
    const responseCard = [...document.querySelectorAll('.editor .card')].find((card) => card.querySelector('.editor-mode'));
    [...(responseCard?.querySelectorAll('.segmented button') ?? [])].find((button) => button.textContent === 'Replace')?.click();
  });
  await delay(300);
  await panel.evaluate(() => {
    const textarea = document.querySelector('.template-chips-area ~ textarea');
    if (textarea) { textarea.value = '{\n  "status": "CONCLUIDO",\n  "saldoPontos": 9500,\n  "requestId": "{{$guid}}"\n}'; textarea.dispatchEvent(new Event('input')); }
  });
  await delay(200);
  await panel.screenshot({ path: path.join(outDir, 'ext-panel-rules-expanded.png'), fullPage: true });
  await panel.setViewport(PANEL_VIEWPORT);
  for (const view of ['listen', 'log', 'settings']) {
    await panel.goto(`chrome-extension://${extensionId}/panel.html?view=${view}`);
    await delay(600);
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
