import { describe, expect, it } from 'vitest';
import {
  applyCrudRequest, createCrudState, filterCrudItems, getCrudStateForRule, getCrudTarget, normalizeCrudBasePath, parseCrudSeed, replaceCrudItems,
} from '../src/shared/crud-mock';
import { getCrudErrors, getRateLimitErrors, trimCrudAndRateLimit } from '../src/shared/crud-rate-limit-validation';
import { convertRuleToPageEngineRule } from '../src/shared/page-rules';
import {
  buildRateLimitResponse, getRateLimitKey, registerRateLimitedCall, removeExpiredRateLimitWindows,
} from '../src/shared/rate-limit';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import type { CrudResource, CrudResourceState, RuleRateLimit } from '../src/shared/types';

const crud: CrudResource = { basePath: '/api/users', seed: '[{"id":1,"name":"Ana","status":"ativo"},{"id":2,"name":"Bia","status":"inativo"}]' };
const origin = 'https://app.test';

function call(state: CrudResourceState, method: string, path: string, body?: unknown, resource: CrudResource = crud) {
  return applyCrudRequest(resource, state, {
    method, url: `${origin}${path}`, ...(body !== undefined ? { bodyText: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }, () => 'uuid-1');
}

const header = (response: { headers: Array<{ name: string; value: string }> }, name: string) =>
  response.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

describe('mock com memória: rotas', () => {
  it('acha lista e item pelo caminho base (em qualquer ponto do caminho)', () => {
    expect(getCrudTarget('/api/users', 'https://a.test/api/users')).toEqual({ kind: 'collection' });
    expect(getCrudTarget('/api/users/', 'https://a.test/api/users/?x=1')).toEqual({ kind: 'collection' });
    expect(getCrudTarget('/api/users', 'https://a.test/v1/api/users/42')).toEqual({ kind: 'item', id: '42' });
    expect(getCrudTarget('api/users', 'https://a.test/api/users/a%20b')).toEqual({ kind: 'item', id: 'a b' });
    expect(getCrudTarget('/api/users', 'https://a.test/api/users/1/posts')).toBeUndefined();
    expect(getCrudTarget('/api/users', 'https://a.test/api/superusers')).toBeUndefined();
    expect(normalizeCrudBasePath('https://a.test/api/users/?q=1')).toBe('/api/users');
  });

  it('seed: lista de objetos; vazio = lista vazia; outra coisa é inválida', () => {
    expect(parseCrudSeed('')).toEqual([]);
    expect(parseCrudSeed('[{"id":1}]')).toEqual([{ id: 1 }]);
    expect(parseCrudSeed('{"id":1}')).toBeUndefined();
    expect(parseCrudSeed('[1,2]')).toBeUndefined();
    expect(parseCrudSeed('[{')).toBeUndefined();
    expect(createCrudState(crud).nextId).toBe(3);
  });

  it('CRUD completo: lista, cria (201 + id incremental), lê, troca, mescla e apaga (204)', () => {
    let state = createCrudState(crud);
    const list = call(state, 'GET', '/api/users');
    expect(list.response.status).toBe(200);
    expect(JSON.parse(list.response.body)).toHaveLength(2);
    expect(header(list.response, 'X-Total-Count')).toBe('2');
    expect(list.isChanged).toBe(false);

    const created = call(state, 'POST', '/api/users', { name: 'Caio' });
    expect(created.response.status).toBe(201);
    expect(JSON.parse(created.response.body)).toEqual({ name: 'Caio', id: 3 });
    expect(header(created.response, 'Location')).toBe('/api/users/3');
    state = created.state;

    expect(JSON.parse(call(state, 'GET', '/api/users/3').response.body)).toEqual({ name: 'Caio', id: 3 });
    const replaced = call(state, 'PUT', '/api/users/3', { name: 'Caio Silva', id: 99 });
    expect(JSON.parse(replaced.response.body)).toEqual({ name: 'Caio Silva', id: 3 });
    state = replaced.state;
    const patched = call(state, 'PATCH', '/api/users/1', { status: 'inativo' });
    expect(JSON.parse(patched.response.body)).toEqual({ id: 1, name: 'Ana', status: 'inativo' });
    state = patched.state;

    const removed = call(state, 'DELETE', '/api/users/2');
    expect(removed.response.status).toBe(204);
    expect(removed.response.body).toBe('');
    state = removed.state;
    expect(call(state, 'GET', '/api/users/2').response.status).toBe(404);
    expect(JSON.parse(call(state, 'GET', '/api/users').response.body).map((u: { id: number }) => u.id)).toEqual([1, 3]);
    // Apagar o último não reaproveita o id.
    expect(JSON.parse(call(call(state, 'DELETE', '/api/users/3').state, 'POST', '/api/users', {}).response.body).id).toBe(4);
  });

  it('404 para id inexistente em GET/PUT/PATCH/DELETE; 400 sem JSON; 405 método fora; 409 id repetido', () => {
    const state = createCrudState(crud);
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      expect(call(state, method, '/api/users/77', method === 'GET' || method === 'DELETE' ? undefined : {}).response.status).toBe(404);
    }
    expect(call(state, 'POST', '/api/users', 'não é json').response.status).toBe(400);
    expect(call(state, 'POST', '/api/users', [1]).response.status).toBe(400);
    expect(call(state, 'PUT', '/api/users/1', '').response.status).toBe(400);
    const notAllowed = call(state, 'DELETE', '/api/users');
    expect(notAllowed.response.status).toBe(405);
    expect(header(notAllowed.response, 'Allow')).toContain('POST');
    expect(call(state, 'POST', '/api/users/1', {}).response.status).toBe(405);
    expect(call(state, 'POST', '/api/users', { id: 1 }).response.status).toBe(409);
    expect(call(state, 'GET', '/outra/rota').response.status).toBe(404);
    expect(call(state, 'OPTIONS', '/api/users').response.status).toBe(204);
  });

  it('id: UUID, campo próprio e id informado no POST', () => {
    const uuidCrud: CrudResource = { basePath: '/api/items', idField: 'codigo', idType: 'uuid', seed: '[{"codigo":"x"}]' };
    const state = createCrudState(uuidCrud);
    const created = call(state, 'POST', '/api/items', { nome: 'novo' }, uuidCrud);
    expect(JSON.parse(created.response.body)).toEqual({ nome: 'novo', codigo: 'uuid-1' });
    expect(call(created.state, 'GET', '/api/items/uuid-1', undefined, uuidCrud).response.status).toBe(200);
    expect(call(created.state, 'GET', '/api/items/x', undefined, uuidCrud).response.status).toBe(200);

    const withId = call(createCrudState(crud), 'POST', '/api/users', { id: 10, name: 'Dez' });
    expect(withId.response.status).toBe(201);
    expect(JSON.parse(call(withId.state, 'POST', '/api/users', {}).response.body).id).toBe(11);
  });

  it('filtros por query e paginação _page/_limit com o total', () => {
    const items = [{ id: 1, s: 'a' }, { id: 2, s: 'b' }, { id: 3, s: 'a' }, { id: 4, s: 'a', ok: true }];
    expect(filterCrudItems(items, new URLSearchParams('s=a')).items.map((i) => i.id)).toEqual([1, 3, 4]);
    expect(filterCrudItems(items, new URLSearchParams('s=a&s=b')).total).toBe(4);
    expect(filterCrudItems(items, new URLSearchParams('ok=true')).items.map((i) => i.id)).toEqual([4]);
    expect(filterCrudItems(items, new URLSearchParams('id=2')).items.map((i) => i.id)).toEqual([2]);
    const page = filterCrudItems(items, new URLSearchParams('s=a&_page=2&_limit=2'));
    expect(page).toEqual({ items: [{ id: 4, s: 'a', ok: true }], total: 3 });
    const response = call(createCrudState(crud), 'GET', '/api/users?status=ativo&_limit=1').response;
    expect(JSON.parse(response.body)).toEqual([{ id: 1, name: 'Ana', status: 'ativo' }]);
    expect(header(response, 'X-Total-Count')).toBe('1');
  });

  it('estado: seed igual mantém os dados; seed novo recomeça; o painel troca a lista', () => {
    const changed = call(createCrudState(crud), 'DELETE', '/api/users/1').state;
    expect(getCrudStateForRule(crud, changed)).toBe(changed);
    expect(getCrudStateForRule({ ...crud, seed: '[]' }, changed).items).toEqual([]);
    const replaced = replaceCrudItems(crud, changed, [{ id: 50 }]);
    expect(replaced.nextId).toBe(51);
    expect(replaced.seed).toBe(crud.seed);
  });
});

describe('limite de chamadas (janela deslizante)', () => {
  const limit: RuleRateLimit = { maxRequests: 2, windowSeconds: 10 };

  it('aceita N chamadas, recusa a seguinte e libera quando a mais antiga sai da janela', () => {
    const first = registerRateLimitedCall(limit, undefined, 1000);
    const second = registerRateLimitedCall(limit, first.window, 2000);
    const third = registerRateLimitedCall(limit, second.window, 3000);
    expect([first.isLimited, second.isLimited, third.isLimited]).toEqual([false, false, true]);
    // A mais antiga (1000) sai em 11000: faltam 8 s.
    expect(third.secondsUntilFree).toBe(8);
    // A recusada não conta: em 11001 a de 1000 saiu e cabe mais uma.
    const later = registerRateLimitedCall(limit, third.window, 11_001);
    expect(later.isLimited).toBe(false);
    expect(later.window.calls).toEqual([2000, 11_001]);
    expect(registerRateLimitedCall(limit, later.window, 11_500).isLimited).toBe(true);
  });

  it('chave por regra (e versão) e, se pedido, por origem; janelas vencidas saem', () => {
    const rule = { id: 'r', updatedAt: 5, rateLimit: limit };
    expect(getRateLimitKey(rule, 'https://a.test/x')).toBe('r|5');
    expect(getRateLimitKey({ ...rule, rateLimit: { ...limit, isPerOrigin: true } }, 'https://a.test/x')).toBe('r|5|https://a.test');
    const windows = { a: { windowMs: 1000, calls: [100] }, b: { windowMs: 1000, calls: [100, 1900] } };
    expect(removeExpiredRateLimitWindows(windows, 2000)).toEqual({ b: { windowMs: 1000, calls: [1900] } });
  });

  it('resposta 429: Retry-After configurado ou automático, body e CORS', () => {
    const auto = buildRateLimitResponse(limit, 7);
    expect(auto.status).toBe(429);
    expect(header(auto, 'Retry-After')).toBe('7');
    expect(header(auto, 'Access-Control-Allow-Origin')).toBe('*');
    expect(header(auto, 'Access-Control-Expose-Headers')).toBe('Retry-After');
    expect(auto.body).toBe('');
    const custom = buildRateLimitResponse({ ...limit, retryAfterSeconds: 30, body: '{"erro":"calma"}' }, 7, 'https://a.test');
    expect(header(custom, 'Retry-After')).toBe('30');
    expect(header(custom, 'Content-Type')).toContain('application/json');
    expect(header(custom, 'Access-Control-Allow-Origin')).toBe('https://a.test');
    expect(custom.body).toBe('{"erro":"calma"}');
  });
});

describe('validação, importação, limpeza e payload', () => {
  const mockRule = () => createEmptyRule({ name: 'users', mode: 'mock', match: { url: '/api/users', matchType: 'contains', methods: [] } });

  it('valida o CRUD e o limite', () => {
    expect(getRuleValidationErrors({ ...mockRule(), crud })).toEqual([]);
    expect(getCrudErrors({ ...mockRule(), crud: { ...crud, seed: '{' } })).toHaveLength(1);
    expect(getCrudErrors({ ...mockRule(), crud: { ...crud, basePath: '/' } })).toHaveLength(1);
    expect(getCrudErrors({ ...mockRule(), crud: { ...crud, idField: 'a.b' } })).toHaveLength(1);
    expect(getCrudErrors({ ...mockRule(), mode: 'modify', crud })).toHaveLength(1);
    expect(getRateLimitErrors({ ...mockRule(), rateLimit: { maxRequests: 0, windowSeconds: 1 } })).toHaveLength(1);
    expect(getRateLimitErrors({ ...mockRule(), rateLimit: { maxRequests: 1, windowSeconds: Number.NaN } })).toHaveLength(1);
    expect(getRateLimitErrors({ ...mockRule(), mode: 'stream', rateLimit: { maxRequests: 1, windowSeconds: 1 } })).toHaveLength(1);
    expect(getRateLimitErrors({ ...mockRule(), rateLimit: { maxRequests: 1, windowSeconds: 1, retryAfterSeconds: 0 } })).toEqual([]);
  });

  it('importa crud e rateLimit (e recusa malformados)', () => {
    const data = {
      name: 'users', mode: 'mock', match: { url: '/api/users' }, response: {},
      crud: { basePath: ' /api/users ', idType: 'uuid', seed: '[]' },
      rateLimit: { maxRequests: 3, windowSeconds: 10, body: 'devagar', isPerOrigin: true },
    };
    const rule = convertImportedDataToRule(data);
    expect(rule?.crud).toEqual({ basePath: '/api/users', idType: 'uuid', seed: '[]' });
    expect(rule?.rateLimit).toEqual({ maxRequests: 3, windowSeconds: 10, body: 'devagar', isPerOrigin: true });
    expect(convertImportedDataToRule({ ...data, crud: { basePath: 1 } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...data, rateLimit: { maxRequests: '3', windowSeconds: 10 } })).toBeUndefined();
    // CRUD fora do mock é descartado na importação (o resto da regra vale).
    expect(convertImportedDataToRule({ ...data, mode: 'modify' })?.crud).toBeUndefined();
  });

  it('limpeza: CRUD só no mock, limite fora do stream, opcionais vazios saem', () => {
    const rule = { ...mockRule(), crud: { ...crud, idField: ' id ', idType: 'number' as const }, rateLimit: { maxRequests: 1, windowSeconds: 1, body: '', isPerOrigin: false } };
    trimCrudAndRateLimit(rule);
    expect(rule.crud).toEqual(crud);
    expect(rule.rateLimit).toEqual({ maxRequests: 1, windowSeconds: 1 });
    const modify = { ...mockRule(), mode: 'modify' as const, crud: { ...crud } };
    trimCrudAndRateLimit(modify);
    expect(modify.crud).toBeUndefined();
  });

  it('payload do motor página: sem seed nem body do 429', () => {
    const payload = convertRuleToPageEngineRule({
      ...mockRule(), crud, rateLimit: { maxRequests: 2, windowSeconds: 5, body: 'segredo', isPerOrigin: true },
    });
    expect(payload.crud).toEqual({ basePath: '/api/users', seed: '' });
    expect(payload.rateLimit).toEqual({ maxRequests: 2, windowSeconds: 5 });
    expect(convertRuleToPageEngineRule(mockRule()).crud).toBeUndefined();
  });
});
