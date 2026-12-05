/**
 * Exportar regras como código de teste: a saída de cada gerador é COMPILADA (TypeScript → JS, sem
 * erros de sintaxe) e EXECUTADA com dublês das APIs do MSW, Playwright, Cypress e Puppeteer, para
 * conferir o comportamento (status, body, falha, sequência, condições, ordem de prioridade).
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createEmptyRule } from '../src/shared/storage';
import {
  generateCypressIntercepts, generateMswHandlers, generatePlaywrightRoutes, generatePuppeteerInterception, generateTestCode, TEST_CODE_TOOLS,
} from '../src/shared/test-code';
import { getUrlRegexSource, toRegexLiteral } from '../src/shared/test-code/core';
import type { Rule } from '../src/shared/types';

// ───────────────────────────── compilar e executar ─────────────────────────────

/** Compila o TS gerado (falha com qualquer erro de sintaxe) e roda como CommonJS com os módulos/globais dados. */
function runGeneratedCode(code: string, modules: Record<string, unknown>, globals: Record<string, unknown> = {}): Record<string, any> {
  const source = ts.createSourceFile('generated.ts', code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const syntaxErrors = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  expect(syntaxErrors).toEqual([]);
  const output = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, reportDiagnostics: true,
  });
  expect(output.diagnostics ?? []).toEqual([]);
  const exports: Record<string, any> = {};
  const requireModule = (name: string) => {
    if (name in modules) return modules[name];
    throw new Error(`módulo inesperado: ${name}`);
  };
  const names = Object.keys(globals);
  new Function('exports', 'require', ...names, output.outputText)(exports, requireModule, ...names.map((name) => globals[name]));
  return exports;
}

/** Regex de um literal gerado (`/…/`), para conferir o casamento. */
function evalRegexLiteral(literal: string): RegExp {
  return new Function(`return ${literal};`)() as RegExp;
}

// ───────────────────────────── dublês ─────────────────────────────

class FakeHttpResponse extends Response {
  static error(): Response {
    return Response.error();
  }
}

interface MswHandler { method: string; predicate: RegExp; resolver: (info: { request: Request }) => Promise<Response | undefined> }

function createMswModule(): Record<string, unknown> {
  const http = new Proxy({}, {
    get: (_target, method: string) => (predicate: RegExp, resolver: MswHandler['resolver']): MswHandler => ({ method, predicate, resolver }),
  });
  return {
    msw: {
      http, HttpResponse: FakeHttpResponse, bypass: (request: Request) => request,
      delay: (ms: number | 'infinite') => (ms === 'infinite' ? new Promise(() => undefined) : Promise.resolve()),
    },
  };
}

/** Executa os handlers do MSW como ele faz: o primeiro que casa e devolve resposta vence. */
async function callMsw(handlers: MswHandler[], request: Request): Promise<Response | undefined> {
  for (const handler of handlers) {
    if (handler.method !== 'all' && handler.method.toUpperCase() !== request.method) continue;
    if (!handler.predicate.test(request.url)) continue;
    const response = await handler.resolver({ request });
    if (response) return response;
  }
  return undefined;
}

interface FakeRoute {
  fulfilled?: { status?: number; headers?: Record<string, string>; body?: string; response?: unknown };
  aborted?: string;
  continued?: Record<string, unknown> | true;
  fallback: boolean;
  fetchOverrides?: Record<string, unknown>;
}

function createPlaywrightRoute(request: { url: string; method: string; headers?: Record<string, string>; postData?: string },
  serverResponse = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"user":{"name":"Ana"},"price":10}' }) {
  const state: FakeRoute = { fallback: false };
  const route = {
    request: () => ({
      url: () => request.url, method: () => request.method, headers: () => request.headers ?? {}, postData: () => request.postData ?? null,
    }),
    fulfill: async (options: FakeRoute['fulfilled']) => { state.fulfilled = options; },
    abort: async (reason: string) => { state.aborted = reason; },
    continue: async (overrides?: Record<string, unknown>) => { state.continued = overrides ?? true; },
    fallback: async () => { state.fallback = true; },
    fetch: async (overrides?: Record<string, unknown>) => {
      state.fetchOverrides = overrides;
      return { status: () => serverResponse.status, headers: () => serverResponse.headers, text: async () => serverResponse.body };
    },
  };
  return { route, state };
}

/** Roda as rotas do Playwright na ordem dele: a última registrada tenta primeiro; fallback passa adiante. */
async function callPlaywright(routes: Array<[RegExp, (route: unknown) => Promise<void>]>, request: Parameters<typeof createPlaywrightRoute>[0],
  serverResponse?: Parameters<typeof createPlaywrightRoute>[1]): Promise<FakeRoute> {
  for (const [pattern, handler] of [...routes].reverse()) {
    if (!pattern.test(request.url)) continue;
    const { route, state } = createPlaywrightRoute(request, serverResponse);
    await handler(route);
    if (!state.fallback) return state;
  }
  return { fallback: true };
}

async function registerPlaywright(code: string): Promise<Array<[RegExp, (route: unknown) => Promise<void>]>> {
  const exports = runGeneratedCode(code, {}, { Buffer });
  const routes: Array<[RegExp, (route: unknown) => Promise<void>]> = [];
  await exports.mockWebHuttBrRules({ route: async (pattern: RegExp, handler: (route: unknown) => Promise<void>) => { routes.push([pattern, handler]); } });
  return routes;
}

interface CypressIntercept { matcher: { method?: string; url: RegExp }; handler: (req: any) => void }

function registerCypress(code: string): CypressIntercept[] {
  const intercepts: CypressIntercept[] = [];
  const cy = { intercept: (matcher: CypressIntercept['matcher'], handler: CypressIntercept['handler']) => { intercepts.push({ matcher, handler }); } };
  const exports = runGeneratedCode(code, {}, { cy, Cypress: { Buffer } });
  exports.interceptWebHuttBrRules();
  return intercepts;
}

/** Como o Cypress: o intercept definido por último tenta primeiro; sem reply, passa para o próximo. */
function callCypress(intercepts: CypressIntercept[], request: { method: string; url: string; headers?: Record<string, string>; body?: unknown },
  serverResponse = { statusCode: 200, headers: {} as Record<string, string>, body: { user: { name: 'Ana' }, price: 10 } as unknown }) {
  const req: any = { ...request, headers: { ...(request.headers ?? {}) }, replied: undefined, response: undefined };
  req.reply = (response: unknown) => { req.replied = response; };
  req.continue = (callback: (res: any) => void) => {
    const res: any = { ...serverResponse, headers: { ...serverResponse.headers }, setDelay: (ms: number) => { res.delay = ms; } };
    callback(res);
    req.response = res;
  };
  for (const intercept of [...intercepts].reverse()) {
    if (intercept.matcher.method && intercept.matcher.method !== request.method) continue;
    if (!intercept.matcher.url.test(request.url)) continue;
    intercept.handler(req);
    if (req.replied || req.response) break;
  }
  return req;
}

function createPuppeteerPage() {
  let listener: ((request: unknown) => void) | undefined;
  const page = {
    isInterceptionOn: false,
    setRequestInterception: async (value: boolean) => { page.isInterceptionOn = value; },
    on: (event: string, callback: (request: unknown) => void) => { if (event === 'request') listener = callback; },
  };
  const sendRequest = async (request: { url: string; method: string; headers?: Record<string, string>; postData?: string }) => {
    const state: { responded?: any; aborted?: string; continued?: any } = {};
    let resolveDone: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    listener!({
      url: () => request.url, method: () => request.method, headers: () => request.headers ?? {}, postData: () => request.postData,
      isInterceptResolutionHandled: () => false,
      respond: async (response: unknown) => { state.responded = response; resolveDone(); },
      abort: async (reason: string) => { state.aborted = reason; resolveDone(); },
      continue: async (overrides?: unknown) => { state.continued = overrides ?? true; resolveDone(); },
    });
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 50))]);
    return state;
  };
  return { page, sendRequest };
}

// ───────────────────────────── regras de exemplo ─────────────────────────────

const GENERATED_AT = '2026-12-05T00:00:00.000Z';

function mockRule(partial: Partial<Rule> = {}): Rule {
  return createEmptyRule({
    name: 'Lista de usuários', mode: 'mock',
    match: { url: '/api/users', matchType: 'contains', methods: ['GET'] },
    response: { status: 201, headers: [{ name: 'X-Mock', value: 'sim' }], body: { type: 'replace', content: '{"users":[{"id":1}]}' } },
    ...partial,
  });
}

function failRule(): Rule {
  return createEmptyRule({ name: 'Queda', mode: 'fail', failureReason: 'timeout', match: { url: 'https://api.test/pay', matchType: 'startsWith', methods: [] } });
}

function modifyRule(): Rule {
  return createEmptyRule({
    name: 'Preço alterado', mode: 'modify',
    match: { url: '/api/data', matchType: 'contains', methods: ['GET'] },
    request: {
      redirectUrl: '', headers: [{ op: 'set', name: 'X-Custom', value: 'abc' }], queryParams: [{ op: 'set', name: 'debug', value: '1' }],
      body: { type: 'none' },
    },
    response: {
      status: 299, headers: [{ name: 'X-Changed', value: 'yes' }], whenStatus: '2xx',
      body: { type: 'jsonPatch', operations: [{ path: 'price', op: 'set', value: '99' }, { path: 'user.name', op: 'remove' }] },
    },
  });
}

function sequenceRule(): Rule {
  return createEmptyRule({
    name: 'Instável', mode: 'mock',
    match: { url: '/api/flaky', matchType: 'contains', methods: [] },
    response: { headers: [], body: { type: 'replace', content: 'ok' } },
    sequence: {
      loop: false,
      steps: [
        { mode: 'fail', failureReason: 'failed', body: { type: 'none' }, delayMs: 0 },
        { mode: 'mock', status: 500, body: { type: 'replace', content: 'erro' }, delayMs: 0 },
      ],
    },
  });
}

// ───────────────────────────── testes ─────────────────────────────

describe('padrão de URL', () => {
  it('converte cada tipo de casamento numa regex equivalente', () => {
    const regex = (url: string, matchType: Rule['match']['matchType']) => evalRegexLiteral(toRegexLiteral(getUrlRegexSource({ url, matchType, methods: [] })));
    expect(regex('/api/users?x=1', 'contains').test('https://a.test/api/users?x=1')).toBe(true);
    expect(regex('https://a.test/', 'startsWith').test('https://a.test/x')).toBe(true);
    expect(regex('https://a.test/', 'startsWith').test('http://b.test/https://a.test/')).toBe(false);
    expect(regex('https://a.test/x', 'equals').test('https://a.test/x/y')).toBe(false);
    expect(regex('https://*.test/v1/*', 'wildcard').test('https://api.test/v1/items')).toBe(true);
    // Barras sem escape numa regex do usuário viram `\/` no literal.
    expect(regex('^https://api\\.test/v\\d+/items$', 'regex').test('https://api.test/v2/items')).toBe(true);
    expect(regex('[/]x', 'regex').test('a/x')).toBe(true);
  });
});

describe('MSW', () => {
  it('mock com status, headers e body JSON', async () => {
    const generated = generateMswHandlers([mockRule()], { generatedAt: GENERATED_AT });
    expect(generated.code).toContain("from 'msw'");
    expect(generated.code).toContain('http.get(');
    const { handlers } = runGeneratedCode(generated.code, createMswModule());
    const response = await callMsw(handlers, new Request('https://app.test/api/users'));
    expect(response!.status).toBe(201);
    expect(response!.headers.get('x-mock')).toBe('sim');
    expect(response!.headers.get('content-type')).toBe('application/json');
    expect(await response!.json()).toEqual({ users: [{ id: 1 }] });
    expect(await callMsw(handlers, new Request('https://app.test/api/users', { method: 'POST' }))).toBeUndefined();
  });

  it('falha de rede vira HttpResponse.error()', async () => {
    const generated = generateMswHandlers([failRule()]);
    const { handlers } = runGeneratedCode(generated.code, createMswModule());
    const response = await callMsw(handlers, new Request('https://api.test/pay', { method: 'POST' }));
    expect(response!.type).toBe('error');
    expect(generated.code).toContain('timeout');
  });

  it('modify: altera a requisição, busca a resposta real e aplica o JSON patch', async () => {
    const generated = generateMswHandlers([modifyRule()]);
    let outgoing: Request | undefined;
    const fetchStub = async (request: Request) => {
      outgoing = request;
      return new Response('{"user":{"name":"Ana"},"price":10}', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '33' } });
    };
    const { handlers } = runGeneratedCode(generated.code, createMswModule(), { fetch: fetchStub });
    const response = await callMsw(handlers, new Request('https://app.test/api/data?a=1'));
    expect(outgoing!.headers.get('x-custom')).toBe('abc');
    expect(new URL(outgoing!.url).searchParams.get('debug')).toBe('1');
    expect(response!.status).toBe(299);
    expect(response!.headers.get('x-changed')).toBe('yes');
    expect(await response!.json()).toEqual({ user: {}, price: 99 });
  });

  it('modify com "só alterar quando": status fora da lista devolve a resposta real', async () => {
    const generated = generateMswHandlers([modifyRule()]);
    const { handlers } = runGeneratedCode(generated.code, createMswModule(), { fetch: async () => new Response('{"price":10}', { status: 500 }) });
    const response = await callMsw(handlers, new Request('https://app.test/api/data'));
    expect(response!.status).toBe(500);
    expect(await response!.text()).toBe('{"price":10}');
  });

  it('sequência: 1ª resposta da regra, depois os passos e repete o último', async () => {
    const generated = generateMswHandlers([sequenceRule()]);
    const { handlers } = runGeneratedCode(generated.code, createMswModule());
    const call = () => callMsw(handlers, new Request('https://app.test/api/flaky'));
    expect(await (await call())!.text()).toBe('ok');
    expect((await call())!.type).toBe('error');
    expect((await call())!.status).toBe(500);
    expect((await call())!.status).toBe(500);
  });

  it('condições (header, body, limite de chamadas) e a ordem de prioridade', async () => {
    const guarded = mockRule({
      name: 'Admin', match: {
        url: '/api/users', matchType: 'contains', methods: ['POST'], bodyContains: '"role":"admin"', hitLimit: 1,
        requestHeaders: [{ name: 'Authorization', value: 'Bearer *' }],
      },
      response: { status: 403, headers: [], body: { type: 'replace', content: 'negado' } },
    });
    const fallback = mockRule({ name: 'Qualquer POST', match: { url: '/api/users', matchType: 'contains', methods: ['POST'] } });
    const { handlers } = runGeneratedCode(generateMswHandlers([guarded, fallback]).code, createMswModule());
    const post = (headers: Record<string, string>) => new Request('https://app.test/api/users', { method: 'POST', headers, body: '{"role":"admin"}' });
    expect((await callMsw(handlers, post({})))!.status).toBe(201);
    expect((await callMsw(handlers, post({ authorization: 'Bearer x' })))!.status).toBe(403);
    // Limite de 1 chamada: a segunda vai para a próxima regra.
    expect((await callMsw(handlers, post({ authorization: 'Bearer x' })))!.status).toBe(201);
  });
});

describe('Playwright', () => {
  it('mock, falha e prioridade (registra na ordem inversa)', async () => {
    const routes = await registerPlaywright(generatePlaywrightRoutes([mockRule(), failRule()], { generatedAt: GENERATED_AT }).code);
    expect(routes).toHaveLength(2);
    // A 1ª regra é registrada por último (o Playwright tenta a última primeiro).
    expect(routes[1][0].test('https://x.test/api/users')).toBe(true);
    const mocked = await callPlaywright(routes, { url: 'https://x.test/api/users', method: 'GET' });
    expect(mocked.fulfilled).toMatchObject({ status: 201, body: '{"users":[{"id":1}]}', headers: { 'X-Mock': 'sim', 'Content-Type': 'application/json' } });
    const wrongMethod = await callPlaywright(routes, { url: 'https://x.test/api/users', method: 'DELETE' });
    expect(wrongMethod.fallback).toBe(true);
    const failed = await callPlaywright(routes, { url: 'https://api.test/pay', method: 'POST' });
    expect(failed.aborted).toBe('timedout');
  });

  it('modify: route.fetch com as alterações e route.fulfill com o JSON alterado', async () => {
    const routes = await registerPlaywright(generatePlaywrightRoutes([modifyRule()]).code);
    const state = await callPlaywright(routes, { url: 'https://x.test/api/data', method: 'GET', headers: { accept: '*/*' } });
    expect(state.fetchOverrides).toMatchObject({ headers: { accept: '*/*', 'x-custom': 'abc' } });
    expect(new URL(state.fetchOverrides!.url as string).searchParams.get('debug')).toBe('1');
    expect(state.fulfilled!.status).toBe(299);
    expect(JSON.parse(state.fulfilled!.body!)).toEqual({ user: {}, price: 99 });
    expect(state.fulfilled!.headers).toMatchObject({ 'x-changed': 'yes', 'content-type': 'application/json' });
  });

  it('modify só na requisição usa route.continue', async () => {
    const rule = createEmptyRule({
      mode: 'modify', match: { url: '/api', matchType: 'contains', methods: [] },
      request: { redirectUrl: 'https://staging.test/api', headers: [{ op: 'remove', name: 'Cookie', value: '' }], queryParams: [], body: { type: 'none' } },
    });
    const routes = await registerPlaywright(generatePlaywrightRoutes([rule]).code);
    const state = await callPlaywright(routes, { url: 'https://prod.test/api', method: 'GET', headers: { cookie: 'a=1' } });
    expect(state.continued).toEqual({ url: 'https://staging.test/api', headers: {} });
  });

  it('sequência em loop', async () => {
    const rule = sequenceRule();
    rule.sequence!.loop = true;
    const routes = await registerPlaywright(generatePlaywrightRoutes([rule]).code);
    const call = () => callPlaywright(routes, { url: 'https://x.test/api/flaky', method: 'GET' });
    expect((await call()).fulfilled!.body).toBe('ok');
    expect((await call()).aborted).toBe('failed');
    expect((await call()).fulfilled!.status).toBe(500);
    expect((await call()).fulfilled!.body).toBe('ok');
  });
});

describe('Cypress', () => {
  it('mock com reply, falha com forceNetworkError e prioridade', () => {
    const intercepts = registerCypress(generateCypressIntercepts([mockRule({ delayMs: 300 }), failRule()]).code);
    // A 1ª regra é registrada por último (o Cypress tenta o último intercept primeiro).
    expect(intercepts.map((i) => i.matcher.method)).toEqual([undefined, 'GET']);
    const mocked = callCypress(intercepts, { method: 'GET', url: 'https://x.test/api/users' });
    expect(mocked.replied).toMatchObject({ statusCode: 201, delay: 300, body: '{"users":[{"id":1}]}' });
    const failed = callCypress(intercepts, { method: 'POST', url: 'https://api.test/pay' });
    expect(failed.replied).toEqual({ forceNetworkError: true });
  });

  it('modify: muda req e altera a resposta em req.continue', () => {
    const intercepts = registerCypress(generateCypressIntercepts([modifyRule()]).code);
    const req = callCypress(intercepts, { method: 'GET', url: 'https://x.test/api/data' });
    expect(req.headers['x-custom']).toBe('abc');
    expect(new URL(req.url).searchParams.get('debug')).toBe('1');
    expect(req.response.statusCode).toBe(299);
    expect(req.response.headers['x-changed']).toBe('yes');
    expect(JSON.parse(req.response.body)).toEqual({ user: {}, price: 99 });
  });
});

describe('Puppeteer', () => {
  it('respond, abort e continue com as alterações da requisição', async () => {
    const generated = generatePuppeteerInterception([mockRule(), failRule(), modifyRule()]);
    const exports = runGeneratedCode(generated.code, {}, { Buffer });
    const { page, sendRequest } = createPuppeteerPage();
    await exports.mockWebHuttBrRules(page);
    expect(page.isInterceptionOn).toBe(true);
    expect((await sendRequest({ method: 'GET', url: 'https://x.test/api/users' })).responded).toMatchObject({ status: 201 });
    expect((await sendRequest({ method: 'GET', url: 'https://api.test/pay' })).aborted).toBe('timedout');
    const modified = await sendRequest({ method: 'GET', url: 'https://x.test/api/data', headers: { accept: '*/*' } });
    expect(modified.continued.headers).toEqual({ accept: '*/*', 'x-custom': 'abc' });
    expect(generated.code).toContain('CDP');
    expect((await sendRequest({ method: 'GET', url: 'https://x.test/other' })).continued).toBe(true);
  });
});

describe('o que não tem equivalente', () => {
  it('WebSocket/SSE e CRUD ficam de fora com motivo; código JS vira comentário', () => {
    const stream = createEmptyRule({ name: 'WS', mode: 'stream', match: { url: 'wss://x', matchType: 'contains', methods: [] } });
    const script = createEmptyRule({ name: 'Script', mode: 'modify', match: { url: '/x', matchType: 'contains', methods: [] }, response: { headers: [], body: { type: 'script', code: 'return 1' } } });
    for (const tool of TEST_CODE_TOOLS) {
      const generated = generateTestCode(tool, [stream, script], { generatedAt: GENERATED_AT });
      expect(generated.ruleCount).toBe(1);
      expect(generated.skipped).toEqual([{ name: 'WS', reason: expect.any(String) }]);
      expect(generated.noteCount).toBeGreaterThan(0);
      expect(generated.code).toMatch(/\/\/ .*JS/);
      runGeneratedCode(generated.code, createMswModule(), { cy: { intercept: () => undefined }, Cypress: { Buffer }, Buffer });
    }
  });

  it('variáveis do grupo são trocadas com templates ligados; as outras ganham aviso', () => {
    const rule = mockRule({
      groupId: 'g1', templatesEnabled: true,
      response: { status: 200, headers: [], body: { type: 'replace', content: '{"base":"{{vars.baseUrl}}","now":"{{now}}"}' } },
    });
    const generated = generateMswHandlers([rule], { groups: [{ id: 'g1', name: 'G', enabled: true, collapsed: false, createdAt: 0, variables: [{ name: 'baseUrl', value: 'https://dev.test' }] }] });
    expect(generated.code).toContain('https://dev.test');
    expect(generated.code).toContain('{{now}}');
    expect(generated.noteCount).toBe(1);
  });

  it('textos com aspas, barras e quebras de linha continuam compilando', () => {
    const tricky = mockRule({
      name: 'Nome com "aspas" e */ comentário\nquebra',
      match: { url: "it's/a`b`${x}", matchType: 'contains', methods: ['GET', 'PROPFIND'] },
      response: { status: 200, headers: [{ name: 'X-Q', value: '"\'`' }], body: { type: 'replace', content: 'linha 1\nlinha `2` ${nada}\\' } },
    });
    for (const tool of TEST_CODE_TOOLS) {
      runGeneratedCode(generateTestCode(tool, [tricky]).code, createMswModule(), { cy: { intercept: () => undefined }, Cypress: { Buffer }, Buffer });
    }
  });
});
