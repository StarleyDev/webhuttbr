import { describe, expect, it } from 'vitest';
import { attachGraphqlSchemasToRules } from '../src/shared/graphql-schema-rules';
import {
  buildGraphqlMockResponseText,
  buildGraphqlSchemaMockBody,
  convertImportedDataToGraphqlSchemas,
  executeGraphqlMock,
  getGraphqlPayloadsFromRequest,
} from '../src/shared/graphql-mock';
import {
  GraphqlSyntaxError,
  convertIntrospectionToSdl,
  convertTextToGraphqlSdl,
  formatTypeRef,
  getPossibleTypeNames,
  parseGraphqlQuery,
  parseGraphqlSdl,
} from '../src/shared/graphql-schema';
import { switchBodyActionType } from '../src/shared/body-action-switch';
import { convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import type { BodyAction, GraphqlSchema } from '../src/shared/types';

const SDL = `
"""Raiz das consultas"""
type Query {
  user(id: ID!): User
  users(first: Int = 10): [User!]!
  search(text: String!): [SearchResult!]!
  node(id: ID!): Node
}

type Mutation {
  createUser(input: CreateUserInput!): User!
}

interface Node {
  id: ID!
}

type User implements Node {
  id: ID!
  name: String!
  email: String
  createdAt: DateTime
  age: Int
  role: Role!
  posts: [Post!]!
}

type Post implements Node {
  id: ID!
  title: String!
  author: User!
}

union SearchResult = User | Post

enum Role {
  ADMIN
  EDITOR
}

input CreateUserInput {
  name: String!
  role: Role = EDITOR
}

scalar DateTime

extend type User {
  active: Boolean!
}

directive @cached(ttl: Int) on FIELD_DEFINITION
`;

const schema = parseGraphqlSdl(SDL);

function run(query: string, variables?: Record<string, unknown>, operationName?: string) {
  return executeGraphqlMock(schema, { query, variables, operationName });
}

describe('parser de SDL', () => {
  it('lê tipos, interfaces, unions, enums, inputs, escalares e extensões', () => {
    expect(schema.queryType).toBe('Query');
    expect(schema.mutationType).toBe('Mutation');
    const user = schema.types.get('User');
    expect(user?.kind).toBe('object');
    if (user?.kind !== 'object') return;
    expect(user.interfaces).toEqual(['Node']);
    expect([...user.fields.keys()]).toContain('active');
    expect(formatTypeRef(user.fields.get('posts')!.type)).toBe('[Post!]!');
    expect(schema.types.get('Role')).toMatchObject({ kind: 'enum', values: ['ADMIN', 'EDITOR'] });
    expect(schema.types.get('SearchResult')).toMatchObject({ kind: 'union', types: ['User', 'Post'] });
    expect(schema.types.get('CreateUserInput')?.kind).toBe('input');
    expect(schema.types.get('DateTime')?.kind).toBe('scalar');
    expect(getPossibleTypeNames(schema, 'Node')).toEqual(['User', 'Post']);
  });

  it('aceita o bloco schema { query: … } com outro nome de raiz', () => {
    const parsed = parseGraphqlSdl('schema { query: Root } type Root { ping: String }');
    expect(parsed.queryType).toBe('Root');
  });

  it('recusa tipo não definido, schema sem Query e sintaxe quebrada', () => {
    expect(() => parseGraphqlSdl('type Query { user: Usuario }')).toThrow(/Unknown type "Usuario"/);
    expect(() => parseGraphqlSdl('type User { id: ID }')).toThrow(/no Query type/);
    expect(() => parseGraphqlSdl('type Query { user: }')).toThrow(GraphqlSyntaxError);
  });
});

describe('parser de query', () => {
  it('lê operações, variáveis com padrão, aliases, argumentos, diretivas e fragments', () => {
    const document = parseGraphqlQuery(`
      query GetUser($id: ID!, $first: Int = 2) {
        me: user(id: $id) { ...UserFields @include(if: true) ... on User { email } }
        users(first: $first) { id }
      }
      fragment UserFields on User { id name }
    `);
    expect(document.operations).toHaveLength(1);
    const operation = document.operations[0];
    expect(operation.name).toBe('GetUser');
    expect(operation.variableDefinitions.map((v) => v.name)).toEqual(['id', 'first']);
    expect(operation.variableDefinitions[1].defaultValue).toEqual({ kind: 'int', value: '2' });
    const field = operation.selectionSet[0];
    expect(field).toMatchObject({ kind: 'field', alias: 'me', name: 'user', arguments: { id: { kind: 'variable', name: 'id' } } });
    expect(document.fragments.get('UserFields')?.typeCondition).toBe('User');
  });

  it('erro de sintaxe traz linha e coluna', () => {
    try {
      parseGraphqlQuery('{\n  user(id: ) { id }\n}');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(GraphqlSyntaxError);
      expect((error as GraphqlSyntaxError).line).toBe(2);
    }
  });
});

describe('resolução do mock', () => {
  it('monta o data só com os campos pedidos, com valores pelo tipo e pelo nome', () => {
    const result = run('{ users { id name email createdAt age role active } }');
    expect(result.errors).toBeUndefined();
    const users = result.data!.users as Array<Record<string, unknown>>;
    expect(users.length).toBeGreaterThanOrEqual(2);
    expect(users.length).toBeLessThanOrEqual(3);
    for (const user of users) {
      expect(Object.keys(user)).toEqual(['id', 'name', 'email', 'createdAt', 'age', 'role', 'active']);
      expect(user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(user.name).toMatch(/^\S+ \S+$/);
      expect(user.email).toMatch(/^[a-z.]+\d*@exemplo\.com$/);
      expect(new Date(user.createdAt as string).toISOString()).toBe(user.createdAt);
      expect(Number.isInteger(user.age)).toBe(true);
      expect(user.role).toBe('ADMIN');
      expect(typeof user.active).toBe('boolean');
    }
    // Itens diferentes na lista.
    expect(users[0].id).not.toBe(users[1].id);
  });

  it('respeita aliases e repete o id do argumento', () => {
    const result = run('query { a: user(id: "7") { id nome: name } b: user(id: "8") { id } }');
    expect(result.data).toMatchObject({ a: { id: '7' }, b: { id: '8' } });
    expect(Object.keys(result.data!.a as object)).toEqual(['id', 'nome']);
  });

  it('expande fragments nomeados e inline, também em interface e union', () => {
    const result = run(`
      query {
        user(id: "1") { ...Basic }
        node(id: "2") { id __typename ... on Post { title } }
        search(text: "x") { __typename ... on Post { title author { name } } }
      }
      fragment Basic on User { name posts { title } }
    `);
    expect(result.errors).toBeUndefined();
    const data = result.data!;
    expect(Object.keys(data.user as object)).toEqual(['name', 'posts']);
    // Interface/union: escolhe o tipo que a query pede por fragment.
    expect(data.node).toMatchObject({ id: '2', __typename: 'Post' });
    expect(typeof (data.node as { title: unknown }).title).toBe('string');
    for (const item of data.search as Array<Record<string, unknown>>) {
      expect(item.__typename).toBe('Post');
      expect(Object.keys(item)).toEqual(['__typename', 'title', 'author']);
    }
  });

  it('usa variáveis (com padrão) e @skip/@include', () => {
    const query = 'query Q($id: ID!, $withEmail: Boolean = false) { user(id: $id) { id email @include(if: $withEmail) name @skip(if: true) } }';
    expect(run(query, { id: 'abc' }).data).toEqual({ user: { id: 'abc' } });
    const withEmail = run(query, { id: 'abc', withEmail: true }).data!.user as Record<string, unknown>;
    expect(Object.keys(withEmail)).toEqual(['id', 'email']);
  });

  it('semente estável: mesma operação e variáveis = mesma resposta; variáveis diferentes mudam', () => {
    const query = 'query List($first: Int) { users(first: $first) { id name } }';
    const first = JSON.stringify(run(query, { first: 2 }));
    expect(JSON.stringify(run(query, { first: 2 }))).toBe(first);
    // Espaços diferentes no texto da query não mudam a semente.
    expect(JSON.stringify(run('query List($first: Int) {\n  users(first: $first) {\n    id\n    name\n  }\n}', { first: 2 }))).toBe(first);
    expect(JSON.stringify(run(query, { first: 3 }))).not.toBe(first);
  });

  it('valores fixos por caminho no schema e por tipo.campo', () => {
    const overrides = [
      { path: 'Query.user.name', value: '"Ana"' },
      { path: 'User.age', value: '42' },
      { path: 'Post.title', value: 'Título fixo' },
    ];
    const result = executeGraphqlMock(schema, { query: '{ user(id: "1") { name age posts { title } } users { name age } }' }, overrides);
    const data = result.data!;
    expect(data.user).toMatchObject({ name: 'Ana', age: 42 });
    expect((data.user as { posts: Array<{ title: string }> }).posts.every((p) => p.title === 'Título fixo')).toBe(true);
    // Query.user.name não vale em Query.users.name; User.age vale em todo lugar.
    for (const user of data.users as Array<{ name: string; age: number }>) {
      expect(user.name).not.toBe('Ana');
      expect(user.age).toBe(42);
    }
  });

  it('mutation usa o tipo Mutation', () => {
    const result = run('mutation { createUser(input: { name: "Ana" }) { id role } }');
    expect(result.data).toMatchObject({ createUser: { role: 'ADMIN' } });
  });

  it('operação que o schema não tem responde { errors } como um servidor', () => {
    expect(run('{ produtos { id } }')).toEqual({
      errors: [{ message: 'Cannot query field "produtos" on type "Query".', locations: [{ line: 1, column: 3 }] }],
    });
    expect(run('{ user(id: "1") }').errors?.[0].message).toMatch(/must have a selection of subfields/);
    expect(run('{ user(id: "1") { name { x } } }').errors?.[0].message).toMatch(/must not have a selection/);
    expect(run('subscription { x }').errors?.[0].message).toBe('Schema is not configured for subscriptions.');
    expect(run('{ user(id: ').errors?.[0].message).toMatch(/^Syntax Error/);
    expect(run('query A { users { id } } query B { users { id } }').errors?.[0].message).toMatch(/operation name/);
    expect(run('query A { users { id } } query B { users { name } }', undefined, 'B').data).toBeDefined();
    expect(run('{ user(id: "1") { ...Nada } }').errors?.[0].message).toBe('Unknown fragment "Nada".');
  });

  it('para com erro quando a query pede dados demais (recursão)', () => {
    // 10 níveis de lista (3^10 itens) passam do limite: a resposta é cortada com erro.
    const deep = `{ users { ${'posts { author { '.repeat(10)}name${' } }'.repeat(10)} } }`;
    const result = run(deep);
    expect(result.errors?.[0].message).toMatch(/too much data/);
  });
});

describe('requisição HTTP', () => {
  const sdlSchema: GraphqlSchema = { id: 's1', name: 'Loja', sdl: SDL };
  const action: Extract<BodyAction, { type: 'graphqlSchema' }> = { type: 'graphqlSchema', schemaId: 's1' };

  it('lê POST JSON, lote em array, GET ?query= e texto puro', () => {
    expect(getGraphqlPayloadsFromRequest({ url: 'https://x/graphql', method: 'POST', bodyText: '{"query":"{ a }"}' }))
      .toEqual({ payloads: [{ query: '{ a }' }], isBatch: false });
    expect(getGraphqlPayloadsFromRequest({ url: 'https://x/graphql', method: 'POST', bodyText: '[{"query":"{ a }"},{"query":"{ b }"}]' }).isBatch).toBe(true);
    expect(getGraphqlPayloadsFromRequest({ url: 'https://x/graphql?query=%7B%20a%20%7D&variables=%7B%22id%22%3A1%7D', method: 'GET' }).payloads[0])
      .toEqual({ query: '{ a }', operationName: undefined, variables: { id: 1 } });
    expect(getGraphqlPayloadsFromRequest({ url: 'https://x/graphql', method: 'POST', bodyText: '{ a }' }).payloads[0]).toEqual({ query: '{ a }' });
  });

  it('responde um resultado ou um array no lote', () => {
    const single = JSON.parse(buildGraphqlMockResponseText(schema, { url: 'https://x/graphql', method: 'POST', bodyText: JSON.stringify({ query: '{ users { id } }' }) }));
    expect(Array.isArray(single.data.users)).toBe(true);
    const batch = JSON.parse(buildGraphqlMockResponseText(schema, {
      url: 'https://x/graphql', method: 'POST',
      bodyText: JSON.stringify([{ query: '{ users { id } }' }, { query: '{ user(id: "9") { name } }' }]),
    }));
    expect(batch).toHaveLength(2);
    expect(batch[1].data.user.name).toEqual(expect.any(String));
    const missing = JSON.parse(buildGraphqlMockResponseText(schema, { url: 'https://x/graphql', method: 'POST', bodyText: '{}' }));
    expect(missing.errors[0].message).toBe('Must provide query string.');
  });

  it('schema ausente ou inválido vira { errors }', () => {
    const request = { url: 'https://x/graphql', method: 'POST', bodyText: '{"query":"{ users { id } }"}' };
    expect(JSON.parse(buildGraphqlSchemaMockBody(action, [], request)).errors[0].message).toMatch(/schema not found/);
    expect(JSON.parse(buildGraphqlSchemaMockBody(action, [{ ...sdlSchema, sdl: 'type X {' }], request)).errors[0].message).toMatch(/invalid GraphQL schema/);
    expect(JSON.parse(buildGraphqlSchemaMockBody(action, [sdlSchema], request)).data.users).toBeDefined();
  });
});

describe('introspecção', () => {
  it('converte o JSON de introspecção em SDL equivalente', () => {
    const introspection = {
      data: {
        __schema: {
          queryType: { name: 'Query' }, mutationType: null, subscriptionType: null,
          types: [
            { kind: 'OBJECT', name: 'Query', interfaces: [], fields: [
              { name: 'user', args: [{ name: 'id', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } }], type: { kind: 'OBJECT', name: 'User' } },
              { name: 'tags', args: [], type: { kind: 'LIST', ofType: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'String' } } } },
            ] },
            { kind: 'OBJECT', name: 'User', interfaces: [], fields: [
              { name: 'id', args: [], type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } },
              { name: 'status', args: [], type: { kind: 'ENUM', name: 'Status' } },
            ] },
            { kind: 'ENUM', name: 'Status', enumValues: [{ name: 'ON' }, { name: 'OFF' }] },
            { kind: 'SCALAR', name: 'String' },
            { kind: 'SCALAR', name: 'ID' },
            { kind: 'OBJECT', name: '__Type', fields: [] },
          ],
        },
      },
    };
    const sdl = convertIntrospectionToSdl(introspection);
    expect(sdl).toContain('user(id: ID!): User');
    expect(sdl).toContain('tags: [String!]');
    expect(sdl).not.toContain('__Type');
    const converted = convertTextToGraphqlSdl(JSON.stringify(introspection));
    expect('sdl' in converted && converted.sdl).toBe(sdl);
    const result = executeGraphqlMock(parseGraphqlSdl(sdl), { query: '{ user(id: "1") { id status } }' });
    expect(result.data).toEqual({ user: { id: '1', status: 'ON' } });
  });

  it('texto que não é SDL nem introspecção dá erro legível', () => {
    expect(convertTextToGraphqlSdl('{"foo":1}')).toEqual({ error: expect.stringMatching(/introspection/) });
    expect(convertTextToGraphqlSdl('')).toEqual({ error: 'Empty schema' });
  });
});

describe('regra com a ação graphqlSchema', () => {
  const schemas: GraphqlSchema[] = [{ id: 's1', name: 'Loja', sdl: SDL }, { id: 's2', name: 'Outro', sdl: 'type Query { a: Int }' }];

  it('valida schema escolhido, caminho dos valores fixos e só no mock', () => {
    const rule = createEmptyRule({ name: 'gql', mode: 'mock', match: { url: '/graphql', matchType: 'contains', methods: [] } });
    rule.response.body = { type: 'graphqlSchema', schemaId: '' };
    expect(getRuleValidationErrors(rule).join()).toMatch(/schema/i);
    rule.response.body = { type: 'graphqlSchema', schemaId: 's1', overrides: [{ path: 'nome', value: '1' }] };
    expect(getRuleValidationErrors(rule)).toHaveLength(1);
    rule.response.body = { type: 'graphqlSchema', schemaId: 's1', overrides: [{ path: 'Query.user.name', value: '"Ana"' }] };
    expect(getRuleValidationErrors(rule)).toEqual([]);
    expect(getRuleValidationErrors({ ...rule, mode: 'modify' })).toHaveLength(1);
  });

  it('importação confere campo a campo', () => {
    const base = { name: 'gql', mode: 'mock', match: { url: '/graphql', matchType: 'contains', methods: [] } };
    const imported = convertImportedDataToRule({ ...base, response: { headers: [], body: { type: 'graphqlSchema', schemaId: 's1', overrides: [{ path: 'User.name', value: '"Ana"' }] } } });
    expect(imported?.response.body).toEqual({ type: 'graphqlSchema', schemaId: 's1', overrides: [{ path: 'User.name', value: '"Ana"' }] });
    expect(convertImportedDataToRule({ ...base, response: { headers: [], body: { type: 'graphqlSchema', schemaId: 5 } } })).toBeUndefined();
    expect(convertImportedDataToRule({ ...base, response: { headers: [], body: { type: 'graphqlSchema', schemaId: 's1', overrides: [{ path: 1 }] } } })).toBeUndefined();
    expect(convertImportedDataToGraphqlSchemas([...schemas, { id: 'x', name: 'quebrado', sdl: 'type {' }, 'lixo'])).toHaveLength(2);
  });

  it('anexa só os schemas usados (resposta e sequência) e leva para o motor página', () => {
    const rule = createEmptyRule({ mode: 'mock' });
    rule.response.body = { type: 'graphqlSchema', schemaId: 's2' };
    const plain = createEmptyRule();
    const [withSchema, without] = attachGraphqlSchemasToRules([rule, plain], schemas);
    expect(withSchema.graphqlSchemas?.map((s) => s.id)).toEqual(['s2']);
    expect(without).toBe(plain);
    expect(convertRuleToPageEngineRule(withSchema).graphqlSchemas?.map((s) => s.id)).toEqual(['s2']);
    expect(convertRuleToPageEngineRule(plain).graphqlSchemas).toBeUndefined();
    const sequenced = createEmptyRule({ sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'graphqlSchema', schemaId: 's1' }, delayMs: 0 }] } });
    expect(attachGraphqlSchemasToRules([sequenced], schemas)[0].graphqlSchemas?.map((s) => s.id)).toEqual(['s1']);
  });

  it('trocar de tipo no editor cria a ação vazia e volta sem perder', () => {
    const graphql = switchBodyActionType('graphqlSchema', { type: 'none' });
    expect(graphql).toEqual({ type: 'graphqlSchema', schemaId: '' });
    if (graphql.type === 'graphqlSchema') graphql.schemaId = 's1';
    const replaced = switchBodyActionType('replace', graphql);
    expect(switchBodyActionType('graphqlSchema', replaced)).toEqual({ type: 'graphqlSchema', schemaId: 's1' });
  });
});
