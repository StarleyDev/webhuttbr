import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENTS_ENTITY_KEY, UNGROUPED_ENTITY_KEY, applySyncEntitiesToState, convertDataToSyncedRule, getGroupEntityKey, getLocalSyncEntities,
  getSyncEntityChanges, getSyncEntityHash, getSyncEntityHashes, getSyncRuleDiff, getUpdatedSyncBase, isSecretVariable, mergeSyncEntitiesWithoutBase,
  SYNC_SECRET_PLACEHOLDER,
  type SyncEntity, type SyncLocalState,
} from '../src/shared/sync-entities';
import type { Rule, RuleGroup } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: crypto.randomUUID(), name: 'regra', enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '/api/data', matchType: 'contains', methods: [] }, mode: 'modify',
    response: { headers: [], body: { type: 'none' } }, delayMs: 0, createdAt: 1, updatedAt: 2,
    ...partial,
  };
}

function makeGroup(partial: Partial<RuleGroup> = {}): RuleGroup {
  return { id: crypto.randomUUID(), name: 'Pagamentos', enabled: true, collapsed: false, createdAt: 10, ...partial };
}

describe('entidades locais: sem segredo e sem o que é só deste navegador', () => {
  const group = makeGroup({ collapsed: true, variables: [{ name: 'baseUrl', value: 'http://x' }, { name: 'apiToken', value: 'abc' }] });
  const groupRule = makeRule({ name: 'no grupo', groupId: group.id, curl: { url: 'http://x', method: 'GET', headers: [{ name: 'Cookie', value: 'sid=1' }] } });
  const tabRule = makeRule({ name: 'de aba', scope: { type: 'tab', tabId: 5 } });
  const loose = makeRule({ name: 'solta' });
  const state: SyncLocalState = {
    rules: [groupRule, tabRule, loose], groups: [group],
    environments: [{ id: 'dev', name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://dev' }, { name: 'auth', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc' }] }],
  };
  const entities = getLocalSyncEntities(state);

  it('um grupo por entidade, "sem grupo" e ambientes; regra de aba fica de fora', () => {
    expect([...entities.keys()].sort()).toEqual([ENVIRONMENTS_ENTITY_KEY, getGroupEntityKey(group.id), UNGROUPED_ENTITY_KEY].sort());
    const ungrouped = entities.get(UNGROUPED_ENTITY_KEY) as Extract<SyncEntity, { kind: 'ungrouped' }>;
    expect(ungrouped.rules.map((r) => r.name)).toEqual(['solta']);
  });

  it('tira cURL, "recolhido" e variáveis secretas (nome de credencial ou valor de token)', () => {
    const entity = entities.get(getGroupEntityKey(group.id)) as Extract<SyncEntity, { kind: 'group' }>;
    expect(entity.rules[0].curl).toBeUndefined();
    expect(entity.rules[0].groupId).toBeUndefined();
    expect(entity.group).not.toHaveProperty('collapsed');
    expect(entity.group.variables).toEqual([{ name: 'baseUrl', value: 'http://x' }]);
    const environments = entities.get(ENVIRONMENTS_ENTITY_KEY) as Extract<SyncEntity, { kind: 'environments' }>;
    expect(environments.environments[0].variables).toEqual([{ name: 'baseUrl', value: 'http://dev' }]);
    expect(JSON.stringify([...entities.values()])).not.toMatch(/sid=1|apiToken|eyJhbGci/);
  });

  it('segredo: nome de credencial ou valor Bearer/JWT', () => {
    expect(isSecretVariable({ name: 'senha', value: 'x' })).toBe(true);
    expect(isSecretVariable({ name: 'API_KEY', value: 'x' })).toBe(true);
    expect(isSecretVariable({ name: 'header', value: 'Bearer abc.def' })).toBe(true);
    expect(isSecretVariable({ name: 'baseUrl', value: 'https://api.exemplo' })).toBe(false);
  });

  it('headers e cookies secretos dentro da regra saem com o marcador, não com o valor', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.assinatura';
    const rule = makeRule({
      request: {
        redirectUrl: '', queryParams: [], body: { type: 'none' },
        headers: [{ op: 'set', name: 'Authorization', value: `Bearer ${jwt}` }, { op: 'set', name: 'X-Debug', value: '1' }],
        cookies: [{ op: 'set', name: 'sessionid', value: 'abc123' }],
      },
      response: { headers: [{ name: 'Set-Cookie', value: 'sid=9' }, { name: 'X-Mock', value: 'sim' }], body: { type: 'none' } },
    });
    const synced = (getLocalSyncEntities({ rules: [rule], groups: [], environments: [] }).get(UNGROUPED_ENTITY_KEY) as Extract<SyncEntity, { kind: 'ungrouped' }>).rules[0];
    expect(JSON.stringify(synced)).not.toMatch(/eyJhbGci|abc123|sid=9/);
    expect(synced.request?.headers).toEqual([{ op: 'set', name: 'Authorization', value: SYNC_SECRET_PLACEHOLDER }, { op: 'set', name: 'X-Debug', value: '1' }]);
    expect(synced.request?.cookies).toEqual([{ op: 'set', name: 'sessionid', value: SYNC_SECRET_PLACEHOLDER }]);
    expect(synced.response.headers).toEqual([{ name: 'Set-Cookie', value: SYNC_SECRET_PLACEHOLDER }, { name: 'X-Mock', value: 'sim' }]);
  });

  it('hash estável: a ordem das chaves dos objetos não muda o hash', () => {
    const reordered = { ...loose, response: { body: loose.response.body, headers: [] }, name: loose.name };
    const a = getSyncEntityHashes(getLocalSyncEntities({ rules: [loose], groups: [], environments: [] }));
    const b = getSyncEntityHashes(getLocalSyncEntities({ rules: [reordered as Rule], groups: [], environments: [] }));
    expect(a.get(UNGROUPED_ENTITY_KEY)).toBe(b.get(UNGROUPED_ENTITY_KEY));
  });
});

describe('regra lida de fora', () => {
  it('validada como na importação, mas mantém id e datas', () => {
    const rule = makeRule({ id: 'fixo', createdAt: 5, updatedAt: 6 });
    expect(convertDataToSyncedRule(rule, 'x')).toMatchObject({ id: 'fixo', createdAt: 5, updatedAt: 6 });
  });

  it('sem id: id estável derivado; inválida ou de aba: descartada', () => {
    const { id: _id, ...withoutId } = makeRule();
    expect(convertDataToSyncedRule(withoutId, 'derivado')?.id).toBe('derivado');
    expect(convertDataToSyncedRule({ ...makeRule(), match: { url: 5 } }, 'x')).toBeUndefined();
    expect(convertDataToSyncedRule(makeRule({ scope: { type: 'tab', tabId: 1 } }), 'x')).toBeUndefined();
    expect(convertDataToSyncedRule({ ...makeRule(), response: { headers: [], body: { type: 'regex', pattern: '(', flags: '', replacement: '' } } }, 'x')).toBeUndefined();
  });
});

describe('diferença em três vias (base × local × remoto)', () => {
  const base = { a: 'h1', b: 'h1', c: 'h1', d: 'h1', e: 'h1' };
  const local = new Map([['a', 'h1'], ['b', 'h2'], ['c', 'h2'], ['e', 'h1'], ['f', 'n1']]);
  const remote = new Map([['a', 'h1'], ['b', 'h1'], ['c', 'h3'], ['d', 'h1'], ['g', 'n2']]);
  const changes = getSyncEntityChanges(base, local, remote);
  const byKey = Object.fromEntries(changes.map((change) => [change.key, change]));

  it('só lista o que difere; classifica cada lado', () => {
    expect(byKey.a).toBeUndefined();
    expect(byKey.b).toMatchObject({ local: 'changed', remote: 'none', isConflict: false });
    expect(byKey.d).toMatchObject({ local: 'removed', remote: 'none', isConflict: false });
    expect(byKey.e).toMatchObject({ local: 'none', remote: 'removed', isConflict: false });
    expect(byKey.f).toMatchObject({ local: 'added', remote: 'none' });
    expect(byKey.g).toMatchObject({ local: 'none', remote: 'added' });
  });

  it('os dois lados mudaram desde a última sincronização = conflito', () => {
    expect(byKey.c).toMatchObject({ local: 'changed', remote: 'changed', isConflict: true });
  });

  it('primeira vez (sem base) com conteúdo diferente nos dois lados = conflito', () => {
    const [change] = getSyncEntityChanges({}, new Map([['x', '1']]), new Map([['x', '2']]));
    expect(change).toMatchObject({ local: 'added', remote: 'added', isConflict: true });
  });

  it('base nova: o que ficou igual vira base; o que sumiu dos dois lados sai; o pendente mantém', () => {
    const next = getUpdatedSyncBase({ a: 'old', b: 'old', z: 'old' }, new Map([['a', 'new'], ['b', 'mine']]), new Map([['a', 'new'], ['b', 'theirs']]));
    expect(next).toEqual({ a: 'new', b: 'old' });
  });
});

describe('aplicar o que veio de fora', () => {
  it('troca as regras do grupo no mesmo lugar da lista e mantém cURL, "recolhido" e segredos locais', () => {
    const group = makeGroup({ collapsed: true, variables: [{ name: 'token', value: 'segredo' }] });
    const before = makeRule({ name: 'antes' });
    const inGroup = makeRule({ id: 'r1', name: 'velha', groupId: group.id, curl: { url: 'u', method: 'GET', headers: [] } });
    const after = makeRule({ name: 'depois' });
    const incoming: SyncEntity = {
      kind: 'group', group: { id: group.id, name: 'Renomeado', enabled: false, createdAt: 10, variables: [{ name: 'base', value: 'x' }] },
      rules: [{ ...makeRule({ id: 'r1', name: 'nova versão' }) }, makeRule({ id: 'r2', name: 'nova' })],
    };
    const next = applySyncEntitiesToState({ rules: [before, inGroup, after], groups: [group], environments: [] }, new Map([[getGroupEntityKey(group.id), incoming]]));
    expect(next.rules.map((r) => r.name)).toEqual(['antes', 'nova versão', 'nova', 'depois']);
    expect(next.rules[1]).toMatchObject({ groupId: group.id, curl: { url: 'u' } });
    expect(next.groups[0]).toMatchObject({ name: 'Renomeado', enabled: false, collapsed: true });
    expect(next.groups[0].variables).toEqual([{ name: 'base', value: 'x' }, { name: 'token', value: 'segredo' }]);
  });

  it('o hash local depois de aplicar é o mesmo do remoto (não fica "alterado" para sempre)', () => {
    const group = makeGroup({ variables: [{ name: 'senha', value: '1' }] });
    const remote = getLocalSyncEntities({ rules: [makeRule({ groupId: group.id })], groups: [{ ...group, variables: [] }], environments: [] });
    const applied = applySyncEntitiesToState({ rules: [], groups: [group], environments: [] }, remote);
    const localHashes = getSyncEntityHashes(getLocalSyncEntities(applied));
    expect(localHashes.get(getGroupEntityKey(group.id))).toBe(getSyncEntityHash(remote.get(getGroupEntityKey(group.id)) as SyncEntity));
  });

  it('header secreto que chega com o marcador mantém o valor local; regra nova fica com o marcador', () => {
    const request = (value: string) => ({
      redirectUrl: '', queryParams: [], body: { type: 'none' as const }, headers: [{ op: 'set' as const, name: 'Authorization', value }],
    });
    const local = makeRule({ id: 'r1', request: request('Bearer local.token.aqui') });
    const remote = getLocalSyncEntities({ rules: [{ ...local, name: 'renomeada', request: request('Bearer outro.token.la') }], groups: [], environments: [] });
    const applied = applySyncEntitiesToState({ rules: [local], groups: [], environments: [] }, remote);
    expect(applied.rules[0]).toMatchObject({ name: 'renomeada', request: { headers: [{ name: 'Authorization', value: 'Bearer local.token.aqui' }] } });
    // Hash local depois de aplicar = hash remoto (não fica pendente para sempre).
    expect(getSyncEntityHashes(getLocalSyncEntities(applied)).get(UNGROUPED_ENTITY_KEY)).toBe(getSyncEntityHash(remote.get(UNGROUPED_ENTITY_KEY) as SyncEntity));
    const onNewComputer = applySyncEntitiesToState({ rules: [], groups: [], environments: [] }, remote);
    expect(onNewComputer.rules[0].request?.headers[0].value).toBe(SYNC_SECRET_PLACEHOLDER);
  });

  it('grupo apagado lá: sai daqui com as regras dele; regra de aba fica, sem grupo', () => {
    const group = makeGroup();
    const tabRule = makeRule({ groupId: group.id, scope: { type: 'tab', tabId: 3 } });
    const next = applySyncEntitiesToState(
      { rules: [makeRule({ groupId: group.id }), tabRule], groups: [group], environments: [] }, new Map([[getGroupEntityKey(group.id), null]]),
    );
    expect(next.groups).toEqual([]);
    expect(next.rules).toEqual([{ ...tabRule, groupId: undefined }]);
  });

  it('regra que mudou de grupo: sai do antigo e entra no novo', () => {
    const a = makeGroup({ name: 'A' });
    const b = makeGroup({ name: 'B' });
    const moved = makeRule({ id: 'm', groupId: a.id });
    const next = applySyncEntitiesToState({ rules: [moved], groups: [a, b], environments: [] }, new Map<string, SyncEntity>([
      [getGroupEntityKey(a.id), { kind: 'group', group: { id: a.id, name: 'A', enabled: true, createdAt: 10 }, rules: [] }],
      [getGroupEntityKey(b.id), { kind: 'group', group: { id: b.id, name: 'B', enabled: true, createdAt: 10 }, rules: [{ ...moved, groupId: undefined }] }],
    ]));
    expect(next.rules).toHaveLength(1);
    expect(next.rules[0].groupId).toBe(b.id);
  });

  it('ambientes: lista de fora + segredos locais do mesmo ambiente', () => {
    const next = applySyncEntitiesToState(
      { rules: [], groups: [], environments: [{ id: 'dev', name: 'Dev', variables: [{ name: 'token', value: 's' }] }] },
      new Map<string, SyncEntity>([[ENVIRONMENTS_ENTITY_KEY, { kind: 'environments', environments: [{ id: 'dev', name: 'Dev 2', variables: [{ name: 'base', value: 'b' }] }] }]]),
    );
    expect(next.environments).toEqual([{ id: 'dev', name: 'Dev 2', variables: [{ name: 'base', value: 'b' }, { name: 'token', value: 's' }] }]);
  });
});

describe('prévia e junção', () => {
  it('diferença por regra: nomes das adicionadas, alteradas e removidas', () => {
    const kept = makeRule({ id: 'k', name: 'igual' });
    const from: SyncEntity = { kind: 'ungrouped', rules: [kept, makeRule({ id: 'c', name: 'muda' }), makeRule({ id: 'r', name: 'sai' })] };
    const to: SyncEntity = { kind: 'ungrouped', rules: [kept, makeRule({ id: 'c', name: 'muda', delayMs: 5 }), makeRule({ id: 'n', name: 'entra' })] };
    expect(getSyncRuleDiff(from, to)).toEqual({ added: ['entra'], changed: ['muda'], removed: ['sai'] });
  });

  it('primeira sincronização: junta "sem grupo" sem perder regra de nenhum lado', () => {
    const merged = mergeSyncEntitiesWithoutBase(
      { kind: 'ungrouped', rules: [makeRule({ id: 'a' }), makeRule({ id: 'b', name: 'daqui' })] },
      { kind: 'ungrouped', rules: [makeRule({ id: 'b', name: 'de lá' }), makeRule({ id: 'c' })] },
    ) as Extract<SyncEntity, { kind: 'ungrouped' }>;
    expect(merged.rules.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(merged.rules[1].name).toBe('daqui');
  });
});
