import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  JSON_SHAPE_DIFFS_MAX, compareJsonWithShape, copyJsonShape, countJsonShapeFields, describeJsonShapeType, getContractUrlPattern,
  getIsoDateFormat, inferJsonShape, inferJsonShapeFromSamples, isIdPathSegment, isJsonShapeValid, mergeJsonShapes,
} from '../src/shared/json-shape';
import {
  convertToPascalCase, convertToSingular, formatPropertyKey, generateJsonSchema, generateTypeScript, generateZodSchema, getSuggestedTypeName,
  getValidTypeName,
} from '../src/shared/json-type-generator';
import { isUrlMatching } from '../src/shared/match';
import {
  convertImportedDataToTrafficAssertion, evaluateTrafficAssertions, getExchangeResponseJson, getFailedCheckCount, getJsonShapeForTypes,
  hasBodyCheck, isAssertionCheckValid, mergeStoredContractSamples, saveContractSampleInAssertions,
} from '../src/shared/traffic-assertions';
import type { CapturedExchange, JsonShape, TrafficAssertion } from '../src/shared/types';

function makeExchange(url = 'https://api.test/users/42?x=1', partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'e1', tabId: 7, source: 'page', resourceType: 'fetch', startedAt: 1000, durationMs: 120,
    request: { url, method: 'GET', headers: [], hasBody: false },
    response: {
      status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json' }],
      mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false,
    },
    ...partial,
  };
}

const user = {
  id: 1, name: 'Ana', email: null, createdAt: '2024-05-01T10:20:30Z', birthday: '1990-02-03',
  tags: ['a', 'b'], roles: [], address: { city: 'Recife', zip: '50000-000' },
  orders: [{ id: 10, total: 9.9 }, { id: 11, total: 5, coupon: 'X' }],
  'x-trace-id': 'abc', '1st': true,
};

describe('json-shape: inferência', () => {
  it('infere tipos, campos, itens, datas ISO e arrays vazios', () => {
    const shape = inferJsonShape(user);
    expect(shape.types).toEqual(['object']);
    const field = (name: string) => shape.fields!.find((item) => item.name === name)!;
    expect(field('id').shape).toEqual({ types: ['number'] });
    expect(field('email').shape).toEqual({ types: ['null'] });
    expect(field('createdAt').shape).toEqual({ types: ['string'], format: 'date-time' });
    expect(field('birthday').shape).toEqual({ types: ['string'], format: 'date' });
    expect(field('tags').shape).toEqual({ types: ['array'], items: { types: ['string'] } });
    expect(field('roles').shape).toEqual({ types: ['array'] });
    expect(field('address').shape.fields!.map((item) => item.name)).toEqual(['city', 'zip']);
    // Itens heterogêneos: coupon só em um → opcional.
    const orderFields = field('orders').shape.items!.fields!;
    expect(orderFields.find((item) => item.name === 'coupon')).toMatchObject({ optional: true });
    expect(orderFields.find((item) => item.name === 'id')).toMatchObject({ optional: false });
    expect(shape.fields!.every((item) => !item.optional)).toBe(true);
  });

  it('não guarda valores (só nomes e tipos)', () => {
    const text = JSON.stringify(inferJsonShape({ password: 'segredo123', card: 4111111111111111 }));
    expect(text).not.toContain('segredo123');
    expect(text).not.toContain('4111');
  });

  it('itens de tipos diferentes viram união; raiz primitiva ou array', () => {
    expect(inferJsonShape([1, 'a', null])).toEqual({ types: ['array'], items: { types: ['string', 'number', 'null'] } });
    expect(inferJsonShape('x')).toEqual({ types: ['string'] });
    expect(inferJsonShape(null)).toEqual({ types: ['null'] });
  });

  it('reconhece datas ISO e recusa o que só parece data', () => {
    expect(getIsoDateFormat('2024-05-01T10:20:30.123+03:00')).toBe('date-time');
    expect(getIsoDateFormat('2024-05-01 10:20')).toBe('date-time');
    expect(getIsoDateFormat('2024-05-01')).toBe('date');
    expect(getIsoDateFormat('2024-13-45')).toBeUndefined();
    expect(getIsoDateFormat('ontem')).toBeUndefined();
    expect(getIsoDateFormat('20240501')).toBeUndefined();
  });
});

describe('json-shape: combinar amostras', () => {
  it('campo ausente numa amostra vira opcional; tipo diferente vira união; null entra na união', () => {
    const shape = inferJsonShapeFromSamples([
      { id: 1, name: 'Ana', nick: 'a', avatar: null },
      { id: '2', name: 'Bia', avatar: 'http://x' },
    ])!;
    expect(shape.fields).toEqual([
      { name: 'id', optional: false, shape: { types: ['string', 'number'] } },
      { name: 'name', optional: false, shape: { types: ['string'] } },
      { name: 'nick', optional: true, shape: { types: ['string'] } },
      { name: 'avatar', optional: false, shape: { types: ['string', 'null'] } },
    ]);
  });

  it('campo que só aparece na segunda amostra também vira opcional', () => {
    const shape = mergeJsonShapes(inferJsonShape({ a: 1 }), inferJsonShape({ a: 2, b: true }));
    expect(shape.fields!.find((field) => field.name === 'b')).toMatchObject({ optional: true });
  });

  it('objeto e null: campos ficam obrigatórios (null não é "faltou")', () => {
    const shape = mergeJsonShapes(inferJsonShape(null), inferJsonShape({ a: 1 }));
    expect(shape.types).toEqual(['object', 'null']);
    expect(shape.fields).toEqual([{ name: 'a', optional: false, shape: { types: ['number'] } }]);
  });

  it('array vazio combinado com cheio fica com o tipo dos itens', () => {
    expect(mergeJsonShapes(inferJsonShape([]), inferJsonShape([1]))).toEqual({ types: ['array'], items: { types: ['number'] } });
  });

  it('formato de data só fica quando todas as strings concordam', () => {
    expect(mergeJsonShapes(inferJsonShape('2024-01-01'), inferJsonShape('2024-02-01')).format).toBe('date');
    expect(mergeJsonShapes(inferJsonShape('2024-01-01'), inferJsonShape('texto')).format).toBeUndefined();
    expect(mergeJsonShapes(inferJsonShape('2024-01-01'), inferJsonShape(5)).format).toBe('date');
  });

  it('é idempotente e não depende da ordem dos tipos', () => {
    const a = inferJsonShape(user);
    expect(mergeJsonShapes(a, a)).toEqual(a);
    expect(mergeJsonShapes(inferJsonShape(1), inferJsonShape('x')).types).toEqual(mergeJsonShapes(inferJsonShape('x'), inferJsonShape(1)).types);
    expect(inferJsonShapeFromSamples([])).toBeUndefined();
  });

  it('conta campos e descreve tipos', () => {
    expect(countJsonShapeFields(inferJsonShape({ a: 1, b: { c: [{ d: 1 }] } }))).toBe(4);
    expect(describeJsonShapeType({ types: ['string', 'null'], format: 'date-time' })).toBe('string (date-time) | null');
    expect(describeJsonShapeType(inferJsonShape([1]))).toBe('array<number>');
    expect(describeJsonShapeType({ types: [] })).toBe('unknown');
  });
});

describe('json-shape: comparar com a referência', () => {
  const reference = inferJsonShapeFromSamples([user, { ...user, email: 'a@b.c' }])!;

  it('resposta igual (ou só com valores diferentes) não tem diferença', () => {
    expect(compareJsonWithShape(user, reference)).toEqual([]);
    expect(compareJsonWithShape({ ...user, id: 99, name: 'Zé', tags: [], orders: [] }, reference)).toEqual([]);
  });

  it('campo que sumiu, campo novo, tipo trocado e null inesperado', () => {
    const { name: _name, ...withoutName } = user;
    const diffs = compareJsonWithShape({ ...withoutName, id: '1', address: null, extra: [1] }, reference);
    expect(diffs).toEqual([
      { path: 'id', kind: 'typeChanged', expected: 'number', actual: 'string' },
      { path: 'name', kind: 'missing', expected: 'string' },
      { path: 'address', kind: 'unexpectedNull', expected: 'object', actual: 'null' },
      { path: 'extra', kind: 'added', actual: 'array<number>' },
    ]);
  });

  it('confere itens de arrays e chaves com caracteres especiais no caminho', () => {
    const diffs = compareJsonWithShape({ ...user, orders: [{ id: 1, total: '9' }, { id: 2, total: 1 }], 'x-trace-id': 1 }, reference);
    expect(diffs).toEqual([
      { path: 'orders[].total', kind: 'typeChanged', expected: 'number', actual: 'string' },
      { path: '["x-trace-id"]', kind: 'typeChanged', expected: 'string', actual: 'number' },
    ]);
  });

  it('opcional ausente não é diferença; null aceito quando a referência viu null', () => {
    const orders = [{ id: 1, total: 2 }];
    expect(compareJsonWithShape({ ...user, orders, email: null }, reference)).toEqual([]);
  });

  it('raiz de outro tipo aparece com caminho vazio; cada caminho aparece uma vez', () => {
    expect(compareJsonWithShape([], reference)).toEqual([{ path: '', kind: 'typeChanged', expected: 'object', actual: 'array' }]);
    const list = inferJsonShape([{ a: 1 }]);
    expect(compareJsonWithShape([{ a: 'x' }, { a: 'y' }, { a: 'z' }], list)).toHaveLength(1);
  });

  it('corta em JSON_SHAPE_DIFFS_MAX diferenças', () => {
    const big = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`f${index}`, 1]));
    expect(compareJsonWithShape(big, inferJsonShape({}))).toHaveLength(JSON_SHAPE_DIFFS_MAX);
  });

  it('itens desconhecidos (só vieram arrays vazios) aceitam qualquer coisa', () => {
    expect(compareJsonWithShape({ roles: [1, 'a'] }, inferJsonShape({ roles: [] }))).toEqual([]);
  });
});

describe('json-shape: padrão de URL', () => {
  it('generaliza ids no caminho e ignora a query', () => {
    expect(getContractUrlPattern('https://api.test/users/123?x=1').pattern).toBe('https://api.test/users/:id');
    expect(getContractUrlPattern('https://api.test/v2/orgs/3f2504e0-4f89-11d3-9a0c-0305e82c3301/repos').path).toBe('/v2/orgs/:id/repos');
    expect(getContractUrlPattern('https://api.test/items/507f1f77bcf86cd799439011').path).toBe('/items/:id');
    expect(getContractUrlPattern('https://api.test/users/me').path).toBe('/users/me');
  });

  it('a regex casa a mesma rota com outro id e outra query, e não uma rota mais funda', () => {
    const { regex } = getContractUrlPattern('https://api.test/users/123');
    expect(isUrlMatching('https://api.test/users/9', regex, 'regex')).toBe(true);
    expect(isUrlMatching('https://api.test/users/9?full=1', regex, 'regex')).toBe(true);
    expect(isUrlMatching('https://api.test/users/9/orders', regex, 'regex')).toBe(false);
    expect(isUrlMatching('https://api.testXusers/9', regex, 'regex')).toBe(false);
  });

  it('o que é id', () => {
    expect(isIdPathSegment('42')).toBe(true);
    expect(isIdPathSegment('a1b2c3d4e5f6')).toBe(true);
    expect(isIdPathSegment('abcdefabcdef')).toBe(false);
    expect(isIdPathSegment('v2')).toBe(false);
    expect(isIdPathSegment('users')).toBe(false);
    expect(isIdPathSegment('tok_1234567890abcdefXYZ')).toBe(true);
  });
});

describe('json-shape: validação da importação', () => {
  it('aceita formato válido e recusa lixo', () => {
    expect(isJsonShapeValid(inferJsonShape(user))).toBe(true);
    expect(isJsonShapeValid({ types: ['string', 'string'] })).toBe(false);
    expect(isJsonShapeValid({ types: ['date'] })).toBe(false);
    expect(isJsonShapeValid({ types: ['object'], fields: [{ name: 'a', optional: 'no', shape: { types: [] } }] })).toBe(false);
    expect(isJsonShapeValid({ types: ['object'], fields: [{ name: 'a', optional: false, shape: { types: [] } }, { name: 'a', optional: false, shape: { types: [] } }] })).toBe(false);
    expect(isJsonShapeValid({ types: ['string'], format: 'email' })).toBe(false);
    expect(isJsonShapeValid([])).toBe(false);
  });

  it('copyJsonShape descarta campos extras', () => {
    const copy = copyJsonShape({ types: ['object'], fields: [{ name: 'a', optional: false, shape: { types: ['number'], junk: 1 } as JsonShape }] });
    expect(copy).toEqual({ types: ['object'], fields: [{ name: 'a', optional: false, shape: { types: ['number'] } }] });
  });
});

describe('asserções: check de contrato (jsonShape)', () => {
  const body = JSON.stringify(user);

  it('salvar referência cria asserção da rota; salvar de novo combina a amostra', () => {
    const first = saveContractSampleInAssertions([], makeExchange(), user);
    expect(first.isNew).toBe(true);
    expect(first.assertion).toMatchObject({
      name: 'GET /users/:id', match: { matchType: 'regex', methods: ['GET'] },
      checks: [{ type: 'jsonShape', sampleCount: 1, urlPattern: 'https://api.test/users/:id' }],
    });
    const second = saveContractSampleInAssertions(first.assertions, makeExchange('https://api.test/users/7'), { ...user, nick: 'a' });
    expect(second.isNew).toBe(false);
    expect(second.assertions).toHaveLength(1);
    const check = second.assertion.checks[0];
    expect(check.type === 'jsonShape' && check.sampleCount).toBe(2);
    expect(check.type === 'jsonShape' && check.shape.fields!.find((field) => field.name === 'nick')?.optional).toBe(true);
    // Outro método = outra referência.
    const post = saveContractSampleInAssertions(second.assertions, makeExchange('https://api.test/users/7', {
      request: { url: 'https://api.test/users/7', method: 'post', headers: [], hasBody: false },
    }), user);
    expect(post.isNew).toBe(true);
    expect(post.assertions).toHaveLength(2);
  });

  it('avalia: passa igual; falha com as diferenças; conta no selo', () => {
    const { assertion } = saveContractSampleInAssertions([], makeExchange(), user);
    expect(hasBodyCheck(assertion)).toBe(true);
    expect(isAssertionCheckValid(assertion.checks[0])).toBe(true);
    const ok = evaluateTrafficAssertions([assertion], makeExchange('https://api.test/users/5'), { id: 'e1', responseBody: body });
    expect(ok[0].failedCount).toBe(0);
    const changed = JSON.stringify({ ...user, id: 'x', address: undefined });
    const failed = evaluateTrafficAssertions([assertion], makeExchange('https://api.test/users/5'), { id: 'e1', responseBody: changed });
    expect(getFailedCheckCount(failed)).toBe(1);
    expect(failed[0].checks[0]).toMatchObject({ passed: false, actual: '2' });
    expect(failed[0].checks[0].diffs!.map((diff) => `${diff.kind}:${diff.path}`)).toEqual(['typeChanged:id', 'missing:address']);
  });

  it('sem body, body truncado ou que não é JSON: motivo em vez de diferenças', () => {
    const { assertion } = saveContractSampleInAssertions([], makeExchange(), user);
    expect(evaluateTrafficAssertions([assertion], makeExchange(), undefined)[0].checks[0]).toEqual({ passed: false, reason: 'noBody' });
    expect(evaluateTrafficAssertions([assertion], makeExchange(), { id: 'e1', responseBody: '<html>' })[0].checks[0].reason).toBe('notJson');
    const truncated = makeExchange();
    truncated.response!.bodyTruncated = true;
    expect(evaluateTrafficAssertions([assertion], truncated, { id: 'e1', responseBody: '{"a"' })[0].checks[0].reason).toBe('truncated');
  });

  it('exporta e importa junto com as asserções (validado campo a campo)', () => {
    const { assertion } = saveContractSampleInAssertions([], makeExchange(), user);
    const imported = convertImportedDataToTrafficAssertion(JSON.parse(JSON.stringify(assertion)));
    expect(imported?.checks).toEqual(assertion.checks);
    const broken = JSON.parse(JSON.stringify(assertion)) as TrafficAssertion;
    (broken.checks[0] as { shape: unknown }).shape = { types: ['wat'] };
    expect(convertImportedDataToTrafficAssertion(broken)).toBeUndefined();
    const empty = { ...JSON.parse(JSON.stringify(assertion)), checks: [{ type: 'jsonShape', shape: { types: [] }, sampleCount: 0, urlPattern: '' }] };
    expect(convertImportedDataToTrafficAssertion(empty)).toBeUndefined();
  });

  it('getExchangeResponseJson só com JSON completo', () => {
    expect(getExchangeResponseJson(makeExchange(), { id: 'e1', responseBody: '{"a":1}' })).toEqual({ value: { a: 1 } });
    expect(getExchangeResponseJson(makeExchange(), { id: 'e1', responseBody: 'oi' })).toBeUndefined();
    expect(getExchangeResponseJson(makeExchange(), undefined)).toBeUndefined();
    expect(getExchangeResponseJson(makeExchange('https://x', { response: undefined }), { id: 'e1', responseBody: '{}' })).toBeUndefined();
  });

  it('gerar tipos usa a referência da rota quando existe', () => {
    const { assertions } = saveContractSampleInAssertions([], makeExchange(), { a: 1, b: 2 });
    const fromReference = getJsonShapeForTypes(assertions, makeExchange('https://api.test/users/3'), { a: 1 });
    expect(fromReference.referenceSampleCount).toBe(1);
    expect(fromReference.shape.fields!.find((field) => field.name === 'b')?.optional).toBe(true);
    const alone = getJsonShapeForTypes(assertions, makeExchange('https://api.test/other'), { a: 1 });
    expect(alone).toEqual({ shape: inferJsonShape({ a: 1 }), referenceSampleCount: 0 });
  });
});

describe('gerador de tipos: nomes', () => {
  it('PascalCase, singular, nome válido e chave entre aspas', () => {
    expect(convertToPascalCase('user_address')).toBe('UserAddress');
    expect(convertToPascalCase('userAddress')).toBe('UserAddress');
    expect(convertToPascalCase('x-trace-id')).toBe('XTraceId');
    expect(convertToPascalCase('1st')).toBe('_1st');
    expect(convertToSingular('Items')).toBe('Item');
    expect(convertToSingular('Categories')).toBe('Category');
    expect(convertToSingular('Boxes')).toBe('Box');
    expect(convertToSingular('Status')).toBe('Status');
    expect(getValidTypeName('  meu tipo ')).toBe('MeuTipo');
    expect(getValidTypeName('')).toBe('Root');
    expect(getValidTypeName('string')).toBe('stringType');
    expect(formatPropertyKey('ok_1')).toBe('ok_1');
    expect(formatPropertyKey('x-id')).toBe('"x-id"');
    expect(formatPropertyKey('1st')).toBe('"1st"');
  });

  it('nome sugerido vem do último trecho da rota que não é id', () => {
    expect(getSuggestedTypeName('https://api.test/users/123?x=1')).toBe('User');
    expect(getSuggestedTypeName('https://api.test/users/:id')).toBe('User');
    expect(getSuggestedTypeName('https://api.test/v1/order-items.json')).toBe('OrderItem');
    expect(getSuggestedTypeName('https://api.test/categories')).toBe('Category');
    expect(getSuggestedTypeName('https://api.test/v2/')).toBe('Root');
    expect(getSuggestedTypeName('/api/status')).toBe('Status');
  });
});

describe('gerador de tipos: TypeScript', () => {
  const shape = inferJsonShapeFromSamples([user, { ...user, email: 'a@b.c', extra: { deep: [{ v: 1 }, { v: 'x', w: true }] } }])!;

  it('interfaces aninhadas, opcionais, uniões, unknown[], datas comentadas e chaves com aspas', () => {
    const code = generateTypeScript(shape, 'User');
    expect(code).toContain('export interface User {');
    expect(code).toContain('  email: string | null;');
    expect(code).toContain('  /** ISO 8601 date-time */\n  createdAt: string;');
    expect(code).toContain('  /** ISO 8601 date (YYYY-MM-DD) */\n  birthday: string;');
    expect(code).toContain('  roles: unknown[];');
    expect(code).toContain('  tags: string[];');
    expect(code).toContain('  address: UserAddress;');
    expect(code).toContain('export interface UserAddress {');
    expect(code).toContain('  orders: UserOrder[];');
    expect(code).toContain('  coupon?: string;');
    expect(code).toContain('  "x-trace-id": string;');
    expect(code).toContain('  "1st": boolean;');
    expect(code).toContain('  extra?: UserExtra;');
    expect(code).toContain('  deep: UserExtraDeepItem[];');
    expect(code).toContain('  v: string | number;');
    expect(code).toContain('  w?: boolean;');
    // A raiz vem primeiro.
    expect(code.indexOf('export interface User {')).toBe(0);
  });

  it('raiz array, primitiva, união e objeto vazio', () => {
    expect(generateTypeScript(inferJsonShape([{ id: 1 }]), 'Users')).toBe('export type Users = User[];\n\nexport interface User {\n  id: number;\n}\n');
    expect(generateTypeScript(inferJsonShape([]), 'Root')).toBe('export type Root = unknown[];\n');
    expect(generateTypeScript(inferJsonShape('x'), 'Name')).toBe('export type Name = string;\n');
    expect(generateTypeScript(inferJsonShape({}), 'Empty')).toBe('export type Empty = Record<string, unknown>;\n');
    expect(generateTypeScript(inferJsonShape([1, 'a']), 'Mixed')).toBe('export type Mixed = (string | number)[];\n');
    expect(generateTypeScript(mergeJsonShapes(inferJsonShape({ a: 1 }), inferJsonShape(null)), 'Maybe'))
      .toBe('export type Maybe = MaybeObject | null;\n\nexport interface MaybeObject {\n  a: number;\n}\n');
  });

  it('nomes repetidos ganham sufixo', () => {
    const code = generateTypeScript(inferJsonShape({ a_b: { x: 1 }, aB: { y: 1 } }), 'R');
    expect(code).toContain('a_b: RAB;');
    expect(code).toContain('aB: RAB2;');
  });

  it('o código gerado (TypeScript e Zod) compila com o tsc do projeto', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webhutt-types-'));
    try {
      const nodeModules = resolve('node_modules');
      writeFileSync(join(dir, 'user.ts'), generateTypeScript(shape, 'User'));
      writeFileSync(join(dir, 'list.ts'), generateTypeScript(inferJsonShape([{ id: 1, tags: [] }, { id: 2, tags: ['a'], 'a b': null }]), 'Items'));
      writeFileSync(join(dir, 'odd.ts'), generateTypeScript(inferJsonShape({ __proto__x: 1, $ok: 2, 'ç': 3, constructor: { a: 1 } }), 'class'));
      writeFileSync(join(dir, 'schema.ts'), generateZodSchema(shape, 'User'));
      writeFileSync(join(dir, 'use.ts'), [
        "import type { User } from './user';",
        "import { UserSchema, type User as ZodUser } from './schema';",
        `const sample: User = ${JSON.stringify(user)};`,
        'const parsed: ZodUser = UserSchema.parse(sample);',
        'export const id: number = parsed.id;',
      ].join('\n'));
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          strict: true, noEmit: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', skipLibCheck: true,
          baseUrl: '.', paths: { zod: [join(nodeModules, 'zod')] }, typeRoots: [],
        },
        include: ['*.ts'],
      }));
      execFileSync(process.execPath, [join(nodeModules, 'typescript/bin/tsc'), '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
    } catch (error) {
      const output = (error as { stdout?: Buffer }).stdout?.toString() ?? String(error);
      throw new Error(`tsc falhou:\n${output}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('gerador de tipos: Zod', () => {
  it('z.object aninhado, optional, nullable, union, datas e unknown', () => {
    const shape = inferJsonShapeFromSamples([{ a: 1, d: '2024-01-01T00:00:00Z', n: null, l: [], o: { k: 'x' } }, { a: 'x', d: '2024-01-02T00:00:00Z', n: 2, l: [] }])!;
    expect(generateZodSchema(shape, 'Thing')).toBe([
      "import { z } from 'zod';",
      '',
      'export const ThingSchema = z.object({',
      '  a: z.union([z.string(), z.number()]),',
      '  d: z.string().datetime({ offset: true }),',
      '  n: z.number().nullable(),',
      '  l: z.array(z.unknown()),',
      '  o: z.object({',
      '    k: z.string(),',
      '  }).optional(),',
      '});',
      '',
      'export type Thing = z.infer<typeof ThingSchema>;',
      '',
    ].join('\n'));
  });

  it('chave inválida entre aspas e __proto__ entre colchetes', () => {
    const code = generateZodSchema(JSON.parse('{"types":["object"],"fields":[{"name":"x-id","optional":false,"shape":{"types":["number"]}},{"name":"__proto__","optional":false,"shape":{"types":["null"]}}]}'), 'R');
    expect(code).toContain('  "x-id": z.number(),');
    expect(code).toContain('  ["__proto__"]: z.null(),');
  });
});

describe('gerador de tipos: JSON Schema', () => {
  it('properties, required, format e uniões', () => {
    const shape = inferJsonShapeFromSamples([{ a: 1, d: '2024-01-01', n: null, o: { k: [1] } }, { a: 2, d: '2024-01-02', n: 'x' }])!;
    const schema = JSON.parse(generateJsonSchema(shape, 'Thing'));
    expect(schema).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'Thing',
      type: 'object',
      properties: {
        a: { type: 'number' },
        d: { type: 'string', format: 'date' },
        n: { type: ['string', 'null'] },
        o: { type: 'object', properties: { k: { type: 'array', items: { type: 'number' } } }, required: ['k'] },
      },
      required: ['a', 'd', 'n'],
    });
  });

  it('união com objeto vira anyOf; array vazio sem items; __proto__ vira propriedade', () => {
    const schema = JSON.parse(generateJsonSchema(mergeJsonShapes(inferJsonShape({ a: [] }), inferJsonShape('x')), 'R'));
    expect(schema.anyOf).toEqual([{ type: 'string' }, { type: 'object', properties: { a: { type: 'array' } }, required: ['a'] }]);
    const proto = JSON.parse(generateJsonSchema(inferJsonShape(JSON.parse('{"__proto__": 1}')), 'R'));
    expect(Object.keys(proto.properties)).toEqual(['__proto__']);
  });
});

describe('asserções: rascunho do editor × amostra de contrato combinada', () => {
  it('salvar o rascunho antigo não apaga a amostra combinada depois (mantém as edições do usuário)', () => {
    const first = saveContractSampleInAssertions([], makeExchange(), { a: 1 });
    // O editor copiou a asserção com 1 amostra; o usuário renomeia e acrescenta um check.
    const draft: TrafficAssertion = structuredClone(first.assertion);
    draft.name = 'renomeada';
    draft.checks.push({ type: 'status', statuses: '200' });
    // Enquanto isso, outra amostra é combinada no storage.
    const stored = saveContractSampleInAssertions(first.assertions, makeExchange('https://api.test/users/9'), { a: 1, b: 'x' }).assertion;
    const saved = mergeStoredContractSamples(draft, stored);
    expect(saved.name).toBe('renomeada');
    expect(saved.checks.map((check) => check.type)).toEqual(['jsonShape', 'status']);
    const contract = saved.checks[0];
    expect(contract.type === 'jsonShape' && contract.sampleCount).toBe(2);
    expect(contract.type === 'jsonShape' && contract.shape.fields!.map((field) => `${field.name}${field.optional ? '?' : ''}`)).toEqual(['a', 'b?']);
  });

  it('nada a trazer: devolve o próprio rascunho (sem gravado, outro id, ou gravado com menos amostras)', () => {
    const { assertion } = saveContractSampleInAssertions([], makeExchange(), { a: 1 });
    expect(mergeStoredContractSamples(assertion, undefined)).toBe(assertion);
    expect(mergeStoredContractSamples(assertion, { ...assertion, id: 'outra' })).toBe(assertion);
    expect(mergeStoredContractSamples(assertion, structuredClone(assertion))).toBe(assertion);
    const withMore = structuredClone(assertion);
    const older = structuredClone(assertion);
    (withMore.checks[0] as { sampleCount: number }).sampleCount = 3;
    expect(mergeStoredContractSamples(withMore, older)).toBe(withMore);
  });

  it('acha o check gravado pelo padrão de URL quando a posição mudou', () => {
    const { assertion } = saveContractSampleInAssertions([], makeExchange(), { a: 1 });
    const stored = structuredClone(assertion);
    stored.checks.unshift({ type: 'status', statuses: '2xx' });
    (stored.checks[1] as { sampleCount: number }).sampleCount = 5;
    const merged = mergeStoredContractSamples(assertion, stored);
    expect(merged.checks).toHaveLength(1);
    expect(merged.checks[0].type === 'jsonShape' && merged.checks[0].sampleCount).toBe(5);
  });
});
