// Teste ponta a ponta: carrega dist/ num Chromium (Brave/Chrome) real e confere os motores.
// Uso: npm run build && node scripts/e2e.mjs [caminho-do-navegador]
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>teste</title><h1 id="t">ORIGINAL</h1>');
  } else if (url.pathname === '/api/data') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ user: { name: 'Ana' }, price: 10 }));
  } else if (url.pathname === '/api/echo') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, ua: req.headers['user-agent'], method: req.method }));
  } else {
    res.writeHead(404);
    res.end('not found');
  }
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
  // As páginas da extensão no headless dizem en-US mesmo com --lang: fixa o português,
  // que é o idioma dos textos conferidos abaixo (a seção 16 testa a troca para inglês).
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));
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

  // Popup: a regra aparece dentro do grupo, e o switch dela desliga só a regra.
  const groupPopup = await browser.newPage();
  await groupPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await groupPopup.waitForSelector('.group-rules .rule-item', { timeout: 3000 });
  const nestedNames = await groupPopup.$$eval('.group-rules .rule-name', (els) => els.map((el) => el.textContent));
  check('popup: regra listada dentro do grupo', nestedNames.includes('no grupo'), JSON.stringify(nestedNames));
  await groupPopup.click('.group-rules .rule-item .switch span');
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
  await ui.click('#listen-list tbody tr');
  await delay(300);
  await ui.screenshot({ path: path.join(screenshotDir, 'escuta.png') });
  const [createButton] = await ui.$$('xpath/.//button[contains(., "Criar regra: alterar resposta")]');
  await createButton.click();
  await delay(300);
  const fromCapture = await ui.evaluate(() => ({
    url: document.querySelector('.pm-url')?.value,
    pattern: document.querySelector('.pm-intercept input')?.value,
    body: [...document.querySelectorAll('.editor textarea')].map((t) => t.value).join('\n'),
  }));
  check('UI: regra criada da escuta já vem preenchida', fromCapture.url?.includes('origem=escuta')
    && fromCapture.pattern === `${origin}/api/data` && fromCapture.body.includes('"Ana"'), JSON.stringify(fromCapture).slice(0, 200));
  const [saveButton] = await ui.$$('xpath/.//div[contains(@class,"sticky-actions")]//button[contains(., "Criar regra")]');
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
  check('config: Capivara é a paleta padrão', defaultPalette.attribute === null && defaultPalette.accent === '#ea580c',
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
    const rows = [...document.querySelectorAll('#rule-list > *')];
    const header = rows.findIndex((el) => el.classList.contains('group-header') && el.textContent.includes('Cenário'));
    return rows[header + 1]?.classList.contains('in-group') && rows[header + 1]?.textContent.includes('POST /api/data');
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
    tabs: [...document.querySelectorAll('.view-tabs .btn')].map((b) => b.textContent.trim()),
    search: document.getElementById('rule-search').placeholder,
    credit: document.querySelector('.made-by')?.textContent,
    settingsTitle: document.querySelector('#settings-view h2')?.textContent,
    saved: (await chrome.storage.local.get('webhutt.language'))['webhutt.language'],
  }));
  check('idioma: painel troca para inglês na hora e salva a escolha', panelInEnglish.lang === 'en' && panelInEnglish.saved === 'en'
    && panelInEnglish.tabs.join('|') === 'Rules|Listen|Log|Settings|Help' && panelInEnglish.search === 'Search by name or URL'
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

  // ── 17. Lista de regras com largura arrastável (mínimo = a largura original) ──
  await ui.goto(`chrome-extension://${extensionId}/panel.html`);
  await delay(400);
  const readSidebarWidth = () => ui.$eval('#rules-view aside', (el) => Math.round(el.getBoundingClientRect().width));
  const dragSidebarBy = async (dx) => {
    const box = await (await ui.$('.sidebar-resizer')).boundingBox();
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
  const savedLayout = await worker.evaluate(async () => (await chrome.storage.local.get('webhutt.panelLayout'))['webhutt.panelLayout']);
  check('lista: arrastar a borda alarga e salva a largura', widenedWidth >= initialWidth + 150 && savedLayout?.sidebarWidth === widenedWidth,
    JSON.stringify({ initialWidth, widenedWidth, savedLayout }));
  await ui.reload();
  await delay(400);
  check('lista: largura continua depois de recarregar', (await readSidebarWidth()) === widenedWidth);
  await dragSidebarBy(-600);
  const narrowestWidth = await readSidebarWidth();
  check('lista: não fica menor que a largura original', narrowestWidth === initialWidth && initialWidth === 340,
    JSON.stringify({ initialWidth, narrowestWidth }));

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
      icons: document.querySelectorAll('svg.icon').length,
    }));
    check('painel: crédito "com ♥ de Starley - Mestre Jedi" e ícones', branding.credit?.includes('com ♥ de Starley - Mestre Jedi')
      && branding.href === 'https://github.com/StarleyDev' && branding.icons >= 8, JSON.stringify(branding));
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
