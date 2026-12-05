import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENTS_FILE_NAME, UNGROUPED_FILE_NAME, buildProjectFolderReadme, formatProjectFolderFile, formatStableJson, getGroupFileSlug,
  getProjectFolderFileNames, parseProjectFolderFiles, planProjectFolderWrite,
} from '../src/shared/project-folder-files';
import { getGroupEntityKey, getLocalSyncEntities, getSyncEntityHashes, type SyncEntity } from '../src/shared/sync-entities';
import type { Rule, RuleGroup } from '../src/shared/types';

function makeRule(partial: Partial<Rule> = {}): Rule {
  return {
    id: crypto.randomUUID(), name: 'regra', enabled: true, scope: { type: 'global' }, engine: 'page',
    match: { url: '/api/data', matchType: 'contains', methods: [] }, mode: 'mock',
    response: { status: 200, headers: [], body: { type: 'replace', content: '{"ok":true}' } }, delayMs: 0, createdAt: 1, updatedAt: 2,
    ...partial,
  };
}

function makeGroup(partial: Partial<RuleGroup> = {}): RuleGroup {
  return { id: crypto.randomUUID(), name: 'Pagamentos PIX', enabled: true, collapsed: false, createdAt: 10, ...partial };
}

function buildFiles(entities: Map<string, SyncEntity>): Map<string, string> {
  const names = getProjectFolderFileNames(entities);
  return new Map([...entities].map(([key, entity]) => [names.get(key) as string, formatProjectFolderFile(entity)]));
}

describe('JSON estável e legível', () => {
  it('chaves em ordem, 2 espaços e quebra de linha no fim; a ordem de origem não importa', () => {
    expect(formatStableJson({ b: 1, a: { d: 1, c: [2, { f: 1, e: 0 }] } })).toBe(
      '{\n  "a": {\n    "c": [\n      2,\n      {\n        "e": 0,\n        "f": 1\n      }\n    ],\n    "d": 1\n  },\n  "b": 1\n}\n',
    );
    expect(formatStableJson({ x: 1, y: 2 })).toBe(formatStableJson({ y: 2, x: 1 }));
  });

  it('nome do arquivo: sem acento, minúsculas e hífens; nomes repetidos ganham o começo do id', () => {
    expect(getGroupFileSlug('Pagamentos  PIX — Homologação!')).toBe('pagamentos-pix-homologacao');
    expect(getGroupFileSlug('***')).toBe('grupo');
    const older = makeGroup({ id: 'aaaaaaaa-1111', createdAt: 1 });
    const newer = makeGroup({ id: 'bbbbbbbb-2222', createdAt: 2 });
    const names = getProjectFolderFileNames(getLocalSyncEntities({ rules: [], groups: [newer, older], environments: [] }));
    expect(names.get(getGroupEntityKey(older.id))).toBe('grupo-pagamentos-pix.json');
    expect(names.get(getGroupEntityKey(newer.id))).toBe('grupo-pagamentos-pix-bbbbbb.json');
  });
});

describe('ida e volta: gravar e ler a pasta', () => {
  const group = makeGroup();
  const state = {
    rules: [makeRule({ name: 'pix', groupId: group.id }), makeRule({ name: 'solta' })],
    groups: [group],
    environments: [{ id: 'hml', name: 'Homologação', variables: [{ name: 'baseUrl', value: 'https://hml' }] }],
  };
  const entities = getLocalSyncEntities(state);
  const files = buildFiles(entities);

  it('um arquivo por grupo, regras-sem-grupo.json e ambientes.json', () => {
    expect([...files.keys()].sort()).toEqual([ENVIRONMENTS_FILE_NAME, 'grupo-pagamentos-pix.json', UNGROUPED_FILE_NAME].sort());
    expect(JSON.parse(files.get('grupo-pagamentos-pix.json') as string)).toMatchObject({ format: 'webhuttbr-folder', version: 1, group: { name: 'Pagamentos PIX' } });
  });

  it('ler o que foi gravado dá os mesmos hashes (nada aparece como alterado)', () => {
    const read = parseProjectFolderFiles(files);
    expect(read.errors).toEqual([]);
    expect(getSyncEntityHashes(read.entities)).toEqual(getSyncEntityHashes(entities));
  });

  it('o mesmo estado gera exatamente o mesmo texto', () => {
    expect(buildFiles(getLocalSyncEntities(state))).toEqual(files);
  });

  it('edição à mão com regra inválida: a regra é descartada e contada; o resto entra', () => {
    const data = JSON.parse(files.get(UNGROUPED_FILE_NAME) as string);
    data.rules.push({ name: 'quebrada', match: { url: 42 } });
    const read = parseProjectFolderFiles(new Map([[UNGROUPED_FILE_NAME, JSON.stringify(data)]]));
    expect(read.skippedRules.get(UNGROUPED_FILE_NAME)).toBe(1);
    expect((read.entities.get('ungrouped') as Extract<SyncEntity, { kind: 'ungrouped' }>).rules.map((r) => r.name)).toEqual(['solta']);
  });

  it('JSON quebrado (conflito do git), formato errado e grupo repetido viram erro do arquivo', () => {
    const groupText = files.get('grupo-pagamentos-pix.json') as string;
    const read = parseProjectFolderFiles(new Map([
      ['grupo-a.json', '<<<<<<< HEAD\n{}'],
      ['grupo-b.json', '{"format":"outro"}'],
      ['grupo-c.json', groupText],
      ['grupo-d.json', groupText],
      ['notas.json', 'ignorado'],
    ]));
    expect(read.errors.map((e) => [e.fileName, e.code])).toEqual([
      ['grupo-a.json', 'invalidJson'], ['grupo-b.json', 'wrongFormat'], ['grupo-d.json', 'duplicateGroup'],
    ]);
    expect(read.entities.size).toBe(1);
  });

  it('grupo escrito à mão sem id: id estável derivado do arquivo', () => {
    const text = JSON.stringify({ format: 'webhuttbr-folder', version: 1, group: { name: 'Novo' }, rules: [] });
    const first = parseProjectFolderFiles(new Map([['grupo-novo.json', text]]));
    const second = parseProjectFolderFiles(new Map([['grupo-novo.json', text]]));
    expect([...first.entities.keys()]).toEqual([...second.entities.keys()]);
  });
});

describe('plano de escrita', () => {
  const group = makeGroup();
  const entities = getLocalSyncEntities({ rules: [makeRule({ groupId: group.id })], groups: [group], environments: [] });
  const files = buildFiles(entities);
  const key = getGroupEntityKey(group.id);

  it('arquivo igual não é regravado', () => {
    const plan = planProjectFolderWrite([key], entities, new Map([[key, 'grupo-pagamentos-pix.json']]), files);
    expect(plan.write.size).toBe(0);
    expect(plan.remove).toEqual([]);
  });

  it('grupo renomeado: arquivo novo e o antigo apagado', () => {
    const renamed = getLocalSyncEntities({ rules: [], groups: [{ ...group, name: 'Cartões' }], environments: [] });
    const plan = planProjectFolderWrite([key], renamed, new Map([[key, 'grupo-pagamentos-pix.json']]), files);
    expect([...plan.write.keys()]).toEqual(['grupo-cartoes.json']);
    expect(plan.remove).toEqual(['grupo-pagamentos-pix.json']);
  });

  it('grupo apagado aqui: apaga o arquivo', () => {
    const plan = planProjectFolderWrite([key], new Map(), new Map([[key, 'grupo-pagamentos-pix.json']]), files);
    expect(plan.remove).toEqual(['grupo-pagamentos-pix.json']);
  });

  it('README explica o formato e não tem segredo', () => {
    const readme = buildProjectFolderReadme();
    expect(readme).toContain('regras-sem-grupo.json');
    expect(readme).toContain('git pull');
  });
});
