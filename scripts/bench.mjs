// Microbenchmarks em Node das funções puras do casamento e da transformação de respostas.
// Uso: npm run bench [-- --quick]
// O TypeScript é empacotado com esbuild num arquivo temporário e importado daqui.
import * as esbuild from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const isQuick = process.argv.includes('--quick');
const MIN_TIME_MS = isQuick ? 150 : 600;

const entry = `
export * from './src/shared/match';
export { renderRuleTemplates } from './src/shared/template';
export { applyBodyAction } from './src/shared/body-transform';
export * from './tests/helpers/random-rules';
`;
const tempDir = await mkdtemp(path.join(tmpdir(), 'webhutt-bench-'));
const bundlePath = path.join(tempDir, 'bench-bundle.mjs');
await esbuild.build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', target: 'node18', outfile: bundlePath, logLevel: 'warning',
});
const lib = await import(pathToFileURL(bundlePath).href);
await rm(tempDir, { recursive: true, force: true });

/** Roda `fn` em lotes até passar do tempo mínimo; devolve µs por chamada. */
function measure(fn) {
  for (let i = 0; i < 200; i++) fn(i); // aquecimento (JIT)
  let calls = 0;
  const start = performance.now();
  let elapsed = 0;
  while (elapsed < MIN_TIME_MS) {
    for (let i = 0; i < 100; i++) fn(calls + i);
    calls += 100;
    elapsed = performance.now() - start;
  }
  return (elapsed * 1000) / calls;
}

const rows = [];
function report(name, fn) {
  const micros = measure(fn);
  rows.push({ name, micros });
  console.log(`${name.padEnd(58)} ${micros.toFixed(2).padStart(10)} µs/op`);
}

/** Requisições pré-sorteadas (sorteio fora da medição). */
function createRequests(seed, count, engine, override = {}) {
  const random = lib.createSeededRandom(seed);
  return Array.from({ length: count }, () => ({ ...lib.createRandomRequest(random, engine), ...override }));
}

/** Regras sempre do motor página, globais e ativas, com o tipo de URL pedido. */
function createUniformRules(count, matchType, buildUrl) {
  return Array.from({ length: count }, (_, i) => ({
    id: `u${i}`, name: `u${i}`, enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: buildUrl(i), matchType, methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: 0, updatedAt: 0,
  }));
}

const hasMatcher = typeof lib.createRuleMatcher === 'function';
/** Mede o casamento pela lista (findMatchingRule) e, se existir, pelo índice montado uma vez. */
function benchMatching(label, rules, requests) {
  report(`${label} · lista`, (i) => lib.findMatchingRule(rules, requests[i % requests.length]));
  if (hasMatcher) {
    const matcher = lib.createRuleMatcher(rules);
    report(`${label} · índice`, (i) => matcher.findMatchingRule(requests[i % requests.length]));
  }
}

console.log(`Node ${process.version} · tempo mínimo por caso: ${MIN_TIME_MS} ms\n`);

// ── Casamento: regras de tipos variados ──
for (const count of [10, 100, 500]) {
  const rules = lib.createRandomRules(42, count);
  benchMatching(`misto ${count} regras, requisições variadas`, rules, createRequests(7, 512));
  benchMatching(`misto ${count} regras, nenhuma casa`, rules, createRequests(8, 512, undefined, { url: 'https://nada.io/x?y=1' }));
}

// ── Casamento: curinga e regex (pior caso: nenhuma casa, todas testadas) ──
for (const count of [100, 500]) {
  const wildcard = createUniformRules(count, 'wildcard', (i) => `https://api${i}.exemplo.com/*/itens/*`);
  benchMatching(`curinga ${count} regras, nenhuma casa`, wildcard, createRequests(9, 256, 'page', { url: 'https://api.exemplo.com/v1/itens/3', pageUrl: undefined, tabId: 1 }));
  const regex = createUniformRules(count, 'regex', (i) => `^https://api${i}\\.exemplo\\.com/v\\d+/itens/\\d+$`);
  benchMatching(`regex ${count} regras, nenhuma casa`, regex, createRequests(9, 256, 'page', { url: 'https://api.exemplo.com/v1/itens/3', pageUrl: undefined, tabId: 1 }));
}

// ── Casamento: condições de header/query e escopo por domínio (URL casa, condição não) ──
for (const count of [100, 500]) {
  const rules = createUniformRules(count, 'contains', () => '/api/').map((rule, i) => ({
    ...rule,
    scope: i % 2 ? { type: 'domain', pattern: `*.site${i}.com` } : { type: 'global' },
    match: {
      ...rule.match,
      requestHeaders: [{ name: 'X-Tenant', value: `t${i}*` }],
      queryParams: [{ name: 'versao', value: `${i}` }],
    },
  }));
  benchMatching(`condições ${count} regras, nenhuma casa`, rules, createRequests(10, 256, 'page', {
    url: 'https://app.exemplo.com/api/itens?versao=x&page=2', pageUrl: 'https://app.exemplo.com/', tabId: 1,
    headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'x-tenant', value: 'outro' }],
  }));
}

// ── Casamento: GraphQL (o body é lido e interpretado) ──
for (const count of [100, 500]) {
  const rules = createUniformRules(count, 'contains', () => '/graphql').map((rule, i) => ({
    ...rule, match: { ...rule.match, graphqlOperation: `Operacao${i}` },
  }));
  const bodyText = JSON.stringify({ operationName: 'OutraOperacao', query: 'query OutraOperacao { a b c }', variables: { id: 1, lista: Array.from({ length: 50 }, (_, i) => i) } });
  benchMatching(`GraphQL ${count} regras, nenhuma casa`, rules, createRequests(11, 64, 'page', { url: 'https://api.exemplo.com/graphql', method: 'POST', bodyText, pageUrl: undefined, tabId: 1 }));
}

// ── Templates e transformação de body ──
const templateRule = {
  templatesEnabled: true,
  response: {
    headers: [{ name: 'X-Id', value: '{{uuid}}' }, { name: 'X-Q', value: '{{query.page}}' }],
    body: { type: 'replace', content: JSON.stringify({ agora: '{{now}}', pagina: '{{query.page}}', metodo: '{{method}}', corpo: '{{body.id}}', lista: Array.from({ length: 50 }, (_, i) => `item ${i}`) }) },
  },
};
const templateContext = { url: 'https://api.exemplo.com/x?page=3', method: 'POST', headers: [], bodyText: '{"id":7}', hitCount: 1 };
report('templates: replace com 4 variáveis', () => lib.renderRuleTemplates(templateRule, templateContext));

const bigJson = JSON.stringify({
  data: { items: Array.from({ length: 14000 }, (_, i) => ({ id: i, name: `item ${i}`, price: i * 1.5, tags: ['a', 'b'], active: i % 2 === 0 })) },
  meta: { total: 14000 },
});
const patchAction = { type: 'jsonPatch', operations: [
  { op: 'set', path: 'meta.total', value: '0' },
  { op: 'set', path: 'data.items[0].price', value: '0' },
  { op: 'remove', path: 'data.items[1]' },
] };
console.log(`\n(JSON de ${(bigJson.length / 1024 / 1024).toFixed(2)} MB)`);
report('jsonPatch: 3 operações em JSON de ~1 MB', () => lib.applyBodyAction(bigJson, patchAction));
report('regex: troca global em texto de ~1 MB', () => lib.applyBodyAction(bigJson, { type: 'regex', pattern: '"active":false', flags: 'g', replacement: '"active":true' }));

if (process.argv.includes('--json')) console.log(JSON.stringify(rows));
