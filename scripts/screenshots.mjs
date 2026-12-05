// Capturas de tela do README, em português e inglês, com dados de demonstração.
// Uso: npm run build && node scripts/screenshots.mjs [caminho-do-navegador]
// Gera docs/screenshots/<tela>-<pt|en>.webp (README) e docs/store/<pt|en>/*.jpg (Chrome Web Store)
// e docs/og-image-<pt|en>.jpg (imagem de compartilhamento do site).
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const browserPath = process.argv[2] ?? process.env.BROWSER_PATH ?? '/usr/bin/brave';
const extensionPath = path.resolve('dist');
const outputDir = path.resolve('docs/screenshots');
const storeOutputDir = path.resolve('docs/store');
const markImage = await readFile(path.resolve('docs/webhuttbr-mark.png'));
/** Tamanhos aceitos pela Chrome Web Store. */
const STORE_SCREENSHOT_SIZE = { width: 1280, height: 800 };
const STORE_PROMO_TILE_SIZE = { width: 440, height: 280 };
/** Cores da paleta Capivara (src/shared/appearance.ts). */
const CAPYBARA = { bg: '#121110', elevated: '#1b1917', accent: '#f97316', text: '#e7e5e4' };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Loja de demonstração: a página chama a API como um site de verdade. */
const STORE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Capybara Store</title>
<style>body{font-family:system-ui;background:#faf6f1;color:#2a1f16;margin:40px}h1{color:#c2410c}</style></head>
<body><h1>Capybara Store</h1><p id="out">…</p><script>
(async () => {
  const products = await fetch('/api/products').then((r) => r.json());
  await fetch('/api/cart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: 7, quantity: 1 }) });
  await fetch('/api/user').then((r) => r.json());
  await fetch('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card: '4111 •••• 1111' }) }).catch(() => undefined);
  document.getElementById('out').textContent = products.items.length + ' products';
})();
</script></body></html>`;

const API = {
  '/api/products': { items: [
    { id: 7, name: 'Capybara plush', price: 89.9, stock: 12 },
    { id: 8, name: 'Hot spring towel', price: 39.5, stock: 3 },
    { id: 9, name: 'Lettuce snack box', price: 24, stock: 40 },
  ] },
  '/api/cart': { items: [{ productId: 7, quantity: 1 }], total: 89.9 },
  '/api/user': { id: 42, name: 'Ana Souza', plan: 'premium' },
  '/api/checkout': { status: 'approved', orderId: 'A-1093' },
};

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(STORE_PAGE);
  } else if (API[pathname]) {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(API[pathname]));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
// Domínio de demonstração mapeado para o servidor local (sem 127.0.0.1:porta nas imagens).
const DEMO_HOST = 'shop.capybara.test';
const origin = `http://${DEMO_HOST}`;
const hostResolverRule = `--host-resolver-rules=MAP ${DEMO_HOST}:80 127.0.0.1:${server.address().port}`;

/** Nomes das regras e grupos de demonstração em cada idioma. */
const DEMO_TEXT = {
  'pt-BR': {
    declinedGroup: 'Pagamento recusado', emptyGroup: 'Carrinho vazio',
    checkout: 'Checkout recusado (402)', outOfStock: 'Produto sem estoque', slowApi: 'API de usuário lenta',
    emptyCart: 'Carrinho sem itens', banner: 'Banner da home (HTML)',
    popupCaption: 'O que vale para a aba atual, num clique', tagline: 'Intercepte e altere respostas',
  },
  en: {
    declinedGroup: 'Payment declined', emptyGroup: 'Empty cart',
    checkout: 'Checkout declined (402)', outOfStock: 'Product out of stock', slowApi: 'Slow user API',
    emptyCart: 'Cart with no items', banner: 'Home banner (HTML)',
    popupCaption: 'What applies to the current tab, one click away', tagline: 'Intercept and change responses',
  },
};

const toDataUrl = (buffer, mime) => `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;

/** Quadro da loja com o popup no meio (o popup sozinho é estreito demais para 1280×800). */
function buildPopupFrameHtml(popupImage, caption) {
  return `<!doctype html><html><body style="margin:0;width:1280px;height:800px;display:flex;align-items:center;
justify-content:center;gap:64px;background:radial-gradient(circle at 70% 40%, ${CAPYBARA.elevated}, ${CAPYBARA.bg});
font-family:system-ui;color:${CAPYBARA.text}">
<p style="max-width:380px;font-size:34px;font-weight:600;line-height:1.25;margin:0">${caption}</p>
<img src="${toDataUrl(popupImage, 'image/webp')}" style="height:720px;border-radius:14px;
box-shadow:0 0 0 1px ${CAPYBARA.accent}55,0 24px 60px #000a">
</body></html>`;
}

/** Banner pequeno da loja: mascote, nome e a frase curta. */
function buildPromoTileHtml(mark, tagline) {
  return `<!doctype html><html><body style="margin:0;width:440px;height:280px;display:flex;align-items:center;
gap:22px;padding:0 32px;box-sizing:border-box;background:linear-gradient(135deg, ${CAPYBARA.elevated}, ${CAPYBARA.bg});
font-family:system-ui;color:${CAPYBARA.text}">
<img src="${toDataUrl(mark, 'image/png')}" style="width:120px;height:120px">
<div><div style="font-size:38px;font-weight:700;color:${CAPYBARA.text}">Web<span style="color:${CAPYBARA.accent}">HuttBr</span></div>
<div style="font-size:19px;margin-top:6px;line-height:1.3">${tagline}</div></div>
</body></html>`;
}

/** Imagem de compartilhamento: mascote e frase à esquerda, o painel à direita, cortado na borda. */
function buildOgImageHtml(mark, panelImage, tagline) {
  return `<!doctype html><html><body style="margin:0;width:1200px;height:630px;overflow:hidden;position:relative;
background:radial-gradient(circle at 20% 30%, ${CAPYBARA.elevated}, ${CAPYBARA.bg});font-family:system-ui;color:${CAPYBARA.text}">
<div style="position:absolute;left:64px;top:150px;width:430px">
<img src="${toDataUrl(mark, 'image/png')}" style="width:132px;height:132px">
<div style="font-size:60px;font-weight:700;color:${CAPYBARA.text};margin-top:12px">Web<span style="color:${CAPYBARA.accent}">HuttBr</span></div>
<div style="font-size:30px;line-height:1.3;margin-top:8px">${tagline}</div></div>
<img src="${toDataUrl(panelImage, 'image/webp')}" style="position:absolute;left:540px;top:70px;width:900px;border-radius:14px;
box-shadow:0 0 0 1px ${CAPYBARA.accent}55,0 30px 80px #000c">
</body></html>`;
}

function makeRule(partial) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(), enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '', matchType: 'contains', methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: now, updatedAt: now,
    ...partial,
  };
}

function buildDemoData(language) {
  const text = DEMO_TEXT[language];
  const declined = { id: crypto.randomUUID(), name: text.declinedGroup, enabled: true, collapsed: false, createdAt: 1 };
  const empty = { id: crypto.randomUUID(), name: text.emptyGroup, enabled: false, collapsed: false, createdAt: 2 };
  const outOfStock = makeRule({
    name: text.outOfStock,
    match: { url: `${origin}/api/products`, matchType: 'contains', methods: ['GET'] },
    response: { headers: [], body: { type: 'jsonPatch', operations: [
      { op: 'set', path: 'items[0].stock', value: '0' },
      { op: 'set', path: 'items[0].price', value: '0.01' },
    ] } },
    curl: { url: `${origin}/api/products`, method: 'GET', headers: [{ name: 'Accept', value: 'application/json' }] },
  });
  const rules = [
    makeRule({
      name: text.checkout, groupId: declined.id, mode: 'mock',
      match: { url: '/api/checkout', matchType: 'contains', methods: ['POST'] },
      response: { status: 402, headers: [], body: { type: 'replace', content: '{\n  "status": "declined",\n  "reason": "insufficient_funds"\n}' } },
    }),
    makeRule({
      name: text.slowApi, groupId: declined.id, delayMs: 3000,
      match: { url: '/api/user', matchType: 'contains', methods: [] },
    }),
    makeRule({
      name: text.emptyCart, groupId: empty.id,
      match: { url: '/api/cart', matchType: 'contains', methods: [] },
      response: { headers: [], body: { type: 'jsonPatch', operations: [{ op: 'set', path: 'items', value: '[]' }, { op: 'set', path: 'total', value: '0' }] } },
    }),
    outOfStock,
    makeRule({
      name: text.banner, engine: 'cdp', enabled: false,
      match: { url: `${origin}/`, matchType: 'equals', methods: ['GET'] },
      response: { headers: [], body: { type: 'regex', pattern: 'Capybara Store', flags: 'g', replacement: 'Capybara Store — 50% OFF' } },
    }),
  ];
  return { groups: [declined, empty], rules, outOfStockId: outOfStock.id };
}

async function captureLanguage(language) {
  const suffix = language === 'pt-BR' ? 'pt' : 'en';
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'webhutt-shots-'));
  const browser = await puppeteer.launch({
    executablePath: browserPath, headless: true, userDataDir,
    args: [
      `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`,
      '--no-first-run', '--no-default-browser-check', hostResolverRule,
    ],
  });
  const storeDir = path.join(storeOutputDir, suffix);
  await mkdir(storeDir, { recursive: true });
  const shootStore = (page, name) => page.screenshot({ path: path.join(storeDir, `${name}.jpg`), type: 'jpeg', quality: 92 });
  const shoot = (page, name) => page.screenshot({ path: path.join(outputDir, `${name}-${suffix}.webp`), type: 'webp', quality: 82 });
  try {
    const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10000 });
    const worker = await swTarget.worker();
    const extensionId = new URL(swTarget.url()).host;
    // O worker aparece antes de terminar de carregar: espera a API chrome existir antes do primeiro evaluate.
    for (let attempt = 0; attempt < 50 && !(await worker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local).catch(() => false)); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { groups, rules, outOfStockId } = buildDemoData(language);
    await worker.evaluate((data) => chrome.storage.local.set(data), {
      'webhutt.language': language, 'webhutt.groups': groups, 'webhutt.rules': rules,
      'webhutt.paneWidths': { rules: 420 }, // lista um pouco mais larga: nomes dos grupos inteiros
    });

    // Loja aberta e escutada: a escuta grava as chamadas, e as regras ativas geram o log.
    const store = (await browser.pages())[0] ?? await browser.newPage();
    await store.setViewport({ width: 1280, height: 800 });
    await store.goto(`${origin}/`);
    await delay(500);
    const storeTabId = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(url))?.id, origin);
    await worker.evaluate((tabId) => chrome.storage.session.set({
      'webhutt.listenState': { active: true, engine: 'page', scope: { type: 'tab', tabId }, startedAt: Date.now() },
    }), storeTabId);
    await delay(400);
    await store.reload();
    await delay(4500); // a API de usuário lenta segura a página 3 s

    const panel = await browser.newPage();
    panel.on('dialog', (dialog) => void dialog.accept());
    const openPanelView = async (query) => {
      await panel.goto(`chrome-extension://${extensionId}/panel.html?${query}`);
      await delay(700);
    };
    const selectProductsRequest = async () => {
      const rows = await panel.$$('#listen-list .listen-item');
      const productsRow = await panel.evaluateHandle(() =>
        [...document.querySelectorAll('#listen-list .listen-item')].find((row) => row.textContent.includes('/api/products')));
      await (productsRow.asElement() ?? rows[0])?.click();
      await delay(600);
    };

    // README: telas grandes em 2x.
    await panel.setViewport({ width: 1400, height: 1000, deviceScaleFactor: 2 });
    await openPanelView(`rule=${outOfStockId}`);
    await shoot(panel, 'rules');
    await openPanelView('view=listen');
    await selectProductsRequest();
    await shoot(panel, 'listen');
    await openPanelView('view=settings');
    // Configurações ocupam só o alto da tela: recorta no fim do conteúdo.
    const settingsBottom = await panel.$eval('.settings-content', (el) => Math.ceil(el.getBoundingClientRect().bottom) + 24);
    await panel.screenshot({
      path: path.join(outputDir, `settings-${suffix}.webp`), type: 'webp', quality: 82,
      clip: { x: 0, y: 0, width: 1400, height: settingsBottom },
    });
    await openPanelView('view=help');
    await shoot(panel, 'help');

    // Chrome Web Store: 1280×800 exatos, sem transparência (JPEG).
    await panel.setViewport({ ...STORE_SCREENSHOT_SIZE, deviceScaleFactor: 1 });
    const storeViews = [
      ['1-rules', `rule=${outOfStockId}`], ['2-listen', 'view=listen'],
      ['3-settings', 'view=settings'], ['4-help', 'view=help'],
    ];
    for (const [name, query] of storeViews) {
      await openPanelView(query);
      if (query === 'view=listen') await selectProductsRequest();
      await shootStore(panel, `screenshot-${name}`);
    }

    // O popup de verdade tem altura máxima e é desenhado em blocos: a captura dele corta ou repete.
    // Abre o mesmo popup.html numa aba alta e faz a "aba atual" dele ser a loja.
    const popup = await browser.newPage();
    await popup.setViewport({ width: 380, height: 1200, deviceScaleFactor: 2 });
    await popup.evaluateOnNewDocument((tabId) => {
      const originalQuery = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (queryInfo) => (queryInfo.active && queryInfo.currentWindow
        ? [await chrome.tabs.get(tabId)]
        : originalQuery(queryInfo));
    }, storeTabId);
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.waitForSelector('#rules-list .rule-item', { timeout: 3000 });
    await delay(800);
    // Recorta no fim do conteúdo (o crédito é o último elemento), sem o espaço vazio da aba alta.
    const popupBottom = await popup.evaluate(() =>
      Math.ceil(Math.max(...[...document.body.children].map((el) => el.getBoundingClientRect().bottom))) + 10);
    const popupImage = await popup.screenshot({
      path: path.join(outputDir, `popup-${suffix}.webp`), type: 'webp', quality: 85,
      clip: { x: 0, y: 0, width: 380, height: popupBottom },
    });

    // Loja: o popup centralizado num quadro 1280×800, e o banner pequeno 440×280.
    const canvas = await browser.newPage();
    await canvas.setViewport({ ...STORE_SCREENSHOT_SIZE, deviceScaleFactor: 1 });
    await canvas.setContent(buildPopupFrameHtml(popupImage, DEMO_TEXT[language].popupCaption));
    await canvas.evaluate(() => document.images[0].decode());
    await shootStore(canvas, 'screenshot-5-popup');
    await canvas.setViewport({ ...STORE_PROMO_TILE_SIZE, deviceScaleFactor: 1 });
    await canvas.setContent(buildPromoTileHtml(markImage, DEMO_TEXT[language].tagline));
    await canvas.evaluate(() => document.images[0].decode());
    await shootStore(canvas, 'promo-small-440x280');

    // Imagem de compartilhamento do site (og:image), 1200×630.
    await canvas.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
    await canvas.setContent(buildOgImageHtml(markImage, await readFile(path.join(outputDir, `rules-${suffix}.webp`)), DEMO_TEXT[language].tagline));
    await canvas.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
    await canvas.screenshot({ path: path.resolve(`docs/og-image-${suffix}.jpg`), type: 'jpeg', quality: 88 });
    console.log(`✅ ${language}`);
  } finally {
    await browser.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
}

await mkdir(outputDir, { recursive: true });
try {
  await captureLanguage('pt-BR');
  await captureLanguage('en');
} finally {
  server.close();
}
