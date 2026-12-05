// Benchmark no navegador (puppeteer, mesmo setup do e2e): tempo extra por requisição com 200 regras
// nos dois motores, comparado ao navegador sem a extensão, e tempo de abrir o painel com 500 regras.
// Uso: npm run bench:browser [-- caminho-do-navegador]   (roda o build antes)
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const browserPath = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? process.env.BROWSER_PATH ?? '/usr/bin/brave';
const extensionPath = path.resolve('dist');
/** 1.000 fetches por cenário, em rodadas intercaladas (o tempo da rede local oscila e cresce ao longo da execução). */
const ROUNDS = 5;
const REQUESTS_PER_ROUND = 200;
const PANEL_ROUNDS = 3;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>bench</title><h1>bench</h1>');
  } else {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end('{"ok":true,"items":[1,2,3]}');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

function makeRule(i, partial) {
  return {
    id: `bench-${i}`, name: `bench ${i}`, enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '', matchType: 'contains', methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: 0, updatedAt: 0,
    ...partial,
  };
}

/**
 * `count - 1` regras de tipos variados que não casam com /api/bench (todas são testadas a cada
 * requisição) e, por último, uma com `lastUrl` que acrescenta um header. Com `/api/bench`, é o pior
 * caso da lista; com outra URL, nenhuma casa (só o custo de procurar).
 */
function buildBenchRules(engine, count = 200, lastUrl = '/api/bench', lastMode = 'modify') {
  const rules = [];
  for (let i = 0; i < count - 1; i++) {
    const kind = i % 7;
    const match =
      kind === 0 ? { url: `/nada${i}`, matchType: 'contains', methods: [] }
      : kind === 1 ? { url: `${origin}/nada${i}`, matchType: 'startsWith', methods: ['GET'] }
      : kind === 2 ? { url: `${origin}/nada${i}?x=1`, matchType: 'equals', methods: [] }
      : kind === 3 ? { url: `*://*/nada${i}/*`, matchType: 'wildcard', methods: [] }
      : kind === 4 ? { url: `/nada${i}/\\d+$`, matchType: 'regex', methods: [] }
      : kind === 5 ? { url: '/api/', matchType: 'contains', methods: [], requestHeaders: [{ name: 'X-Tenant', value: `t${i}*` }], queryParams: [{ name: 'v', value: `${i}` }] }
      : { url: '/graphql', matchType: 'contains', methods: ['POST'], graphqlOperation: `Op${i}` };
    const scope = i % 5 === 0 ? { type: 'domain', pattern: `*.site${i}.com` } : { type: 'global' };
    rules.push(makeRule(i, { engine, scope, match }));
  }
  rules.push(makeRule(count, {
    engine, mode: lastMode, match: { url: lastUrl, matchType: 'contains', methods: [] },
    response: { headers: [{ name: 'X-Bench', value: '1' }], body: lastMode === 'mock' ? { type: 'replace', content: '{"mock":true}' } : { type: 'none' } },
  }));
  return rules;
}

/** Uma rodada de fetches em sequência; devolve ms por requisição. */
function measureFetchRound(page) {
  return page.evaluate(async (count) => {
    const start = performance.now();
    for (let i = 0; i < count; i++) await (await fetch(`/api/bench?i=${i}`)).text();
    return (performance.now() - start) / count;
  }, REQUESTS_PER_ROUND);
}

function getMedian(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function launchBrowser(withExtension) {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'webhutt-bench-'));
  const browser = await puppeteer.launch({
    executablePath: browserPath, headless: true, userDataDir,
    args: [
      ...(withExtension ? [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] : []),
      '--no-first-run', '--no-default-browser-check',
    ],
  });
  return { browser, cleanup: async () => { await browser.close(); await rm(userDataDir, { recursive: true, force: true }); } };
}

const results = {};

// ── Sem a extensão ──
{
  const { browser, cleanup } = await launchBrowser(false);
  try {
    const page = await browser.newPage();
    await page.goto(`${origin}/page`);
    await measureFetchRound(page); // aquecimento
    const rounds = [];
    for (let round = 0; round < ROUNDS; round++) rounds.push(await measureFetchRound(page));
    results.withoutExtension = getMedian(rounds);
  } finally {
    await cleanup();
  }
}

/**
 * Cenários com a extensão: [nome, motor, nº de regras, URL da última regra, modo da última].
 * Os de mock não vão à rede: a diferença entre 1 e 200 regras é só o custo de procurar a regra.
 */
const SCENARIOS = [
  ['extensão, nenhuma regra', 'page', 0],
  ...['page', 'cdp'].flatMap((engine) => {
    const label = engine === 'page' ? 'motor página' : 'motor CDP';
    return [
      [`${label}, 1 regra que casa (modify)`, engine, 1, '/api/bench', 'modify'],
      [`${label}, 200 regras, nenhuma casa`, engine, 200, '/api/nao-casa', 'modify'],
      [`${label}, 200 regras, a última casa (modify)`, engine, 200, '/api/bench', 'modify'],
      [`${label}, 1 regra (mock, sem rede)`, engine, 1, '/api/bench', 'mock'],
      [`${label}, 200 regras, a última (mock, sem rede)`, engine, 200, '/api/bench', 'mock'],
    ];
  }),
];

// ── Com a extensão ──
const { browser, cleanup } = await launchBrowser(true);
try {
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10000 });
  const worker = await swTarget.worker();
  const extensionId = new URL(swTarget.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ 'webhutt.language': 'pt-BR' }));
  const setRules = (rules) => worker.evaluate((r) => chrome.storage.local.set({ 'webhutt.rules': r }), rules);
  const page = await browser.newPage();
  await page.goto(`${origin}/page`);
  await measureFetchRound(page); // aquecimento

  const roundsByScenario = new Map(SCENARIOS.map(([name]) => [name, []]));
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, engine, count, lastUrl, lastMode] of SCENARIOS) {
      await setRules(count ? buildBenchRules(engine, count, lastUrl, lastMode) : []);
      await delay(engine === 'cdp' ? 1000 : 300); // CDP: o debugger conecta na aba
      await page.reload();
      await delay(200);
      const header = await page.evaluate(async () => (await fetch('/api/bench?check')).headers.get('x-bench'));
      const expected = lastUrl === '/api/bench' ? '1' : null;
      if (header !== expected) throw new Error(`${name}: header ${header}, esperado ${expected}`);
      roundsByScenario.get(name).push(await measureFetchRound(page));
    }
  }
  for (const [name, rounds] of roundsByScenario) results[name] = getMedian(rounds);
  await setRules([]);
  await delay(800);

  // ── Painel com 500 regras: abrir e buscar ──
  const panelRules = [...buildBenchRules('page', 250), ...buildBenchRules('cdp', 250)].map((rule, i) => ({ ...rule, id: `p${i}`, name: `regra ${i}` }));
  await setRules(panelRules);
  const openTimes = [];
  for (let round = 0; round < PANEL_ROUNDS; round++) {
    const panel = await browser.newPage();
    const start = performance.now();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    await panel.waitForFunction((n) => document.querySelectorAll('#rule-list .rule-row').length >= n, { timeout: 30000, polling: 10 }, panelRules.length);
    openTimes.push(performance.now() - start);
    if (round === PANEL_ROUNDS - 1) {
      // Busca: tempo de redesenhar a lista a cada tecla (o evento input redesenha na hora).
      results.panelSearchMs = await panel.evaluate(async () => {
        const input = document.getElementById('rule-search');
        const times = [];
        for (const text of ['r', 're', 'reg', 'regra 1', 'regra 12', '']) {
          input.value = text;
          const start = performance.now();
          input.dispatchEvent(new Event('input'));
          await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
          times.push(performance.now() - start);
        }
        return times.reduce((a, b) => a + b, 0) / times.length;
      });
    }
    await panel.close();
  }
  openTimes.sort((a, b) => a - b);
  results.panelOpenMs = openTimes[Math.floor(openTimes.length / 2)];
  await setRules([]);
} finally {
  await cleanup();
  server.close();
}

const format = (ms) => `${ms.toFixed(3)} ms`;
const extra = (ms) => `${((ms - results.withoutExtension) * 1000).toFixed(0)} µs`;
console.log(`\n${ROUNDS} rodadas intercaladas de ${REQUESTS_PER_ROUND} fetches em sequência por cenário (mediana, ms por requisição; extra = acima do navegador sem a extensão)`);
console.log(`${'sem a extensão'.padEnd(52)}${format(results.withoutExtension)}`);
for (const [name] of SCENARIOS) console.log(`${name.padEnd(52)}${format(results[name])}   extra ${extra(results[name])}`);
for (const label of ['motor página', 'motor CDP']) {
  const searchCost = results[`${label}, 200 regras, a última (mock, sem rede)`] - results[`${label}, 1 regra (mock, sem rede)`];
  console.log(`${label}: custo de procurar entre 200 regras (mock 200 − mock 1) ${(searchCost * 1000).toFixed(0)} µs por requisição`);
}
console.log(`\nPainel com 500 regras: abrir até a lista aparecer ${results.panelOpenMs.toFixed(0)} ms (mediana de ${PANEL_ROUNDS}); busca ${results.panelSearchMs.toFixed(1)} ms por tecla`);
if (process.argv.includes('--json')) console.log(JSON.stringify(results));
