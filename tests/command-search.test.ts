import { describe, expect, it } from 'vitest';
import {
  addRecentCommandId, formatShortcutKeys, getCommandMatch, getFuzzyTermMatch, isCommandPaletteShortcut, normalizeSearchText, searchCommands,
  type SearchableCommand,
} from '../src/shared/command-search';

const COMMANDS: SearchableCommand[] = [
  { id: 'navigate:listen', category: 'navigate', title: 'Ir para Escuta', keywords: ['listen', 'network'] },
  { id: 'navigate:settings', category: 'navigate', title: 'Ir para Configurações' },
  { id: 'rules.new', category: 'rules', title: 'Nova regra' },
  { id: 'group.toggle:1', category: 'groups', title: 'Desligar grupo: Pagamentos' },
  { id: 'group.toggle:2', category: 'groups', title: 'Desligar grupo: Catálogo' },
  { id: 'environment.use:1', category: 'environments', title: 'Trocar ambiente para Produção' },
  { id: 'settings.language:en', category: 'settings', title: 'Idioma: English', keywords: ['language'] },
];

const titlesFor = (query: string, recent: string[] = []) => searchCommands(COMMANDS, query, recent).map((r) => r.command.title);

describe('normalizeSearchText', () => {
  it('tira acentos, põe em minúsculas e guarda a posição original de cada letra', () => {
    expect(normalizeSearchText('Configurações')).toEqual({ text: 'configuracoes', sourceIndexes: [...Array(13).keys()] });
    expect(normalizeSearchText('ÁÉ').text).toBe('ae');
  });
});

describe('getFuzzyTermMatch', () => {
  it('trecho seguido vale mais que letras soltas; começo de palavra vale mais que meio', () => {
    const contiguous = getFuzzyTermMatch('esc', 'ir para escuta')!;
    const scattered = getFuzzyTermMatch('eta', 'ir para escuta')!;
    expect(contiguous.positions).toEqual([8, 9, 10]);
    expect(contiguous.score).toBeGreaterThan(scattered.score);
    expect(getFuzzyTermMatch('gra', 'nova regra')!.score).toBeLessThan(getFuzzyTermMatch('reg', 'nova regra')!.score);
  });

  it('letras fora de ordem ou ausentes não casam', () => {
    expect(getFuzzyTermMatch('xz', 'ir para escuta')).toBeUndefined();
    expect(getFuzzyTermMatch('atu', 'tua')).toBeUndefined();
  });

  it('letras salteadas preferem começo de palavra (dg → Desligar Grupo)', () => {
    expect(getFuzzyTermMatch('dg', 'desligar grupo: x')!.positions).toEqual([0, 9]);
  });
});

describe('searchCommands', () => {
  it('acha sem acento e sem maiúsculas ("configuracoes", "catalogo", "producao")', () => {
    expect(titlesFor('configuracoes')[0]).toBe('Ir para Configurações');
    expect(titlesFor('catalogo')[0]).toBe('Desligar grupo: Catálogo');
    expect(titlesFor('producao')[0]).toBe('Trocar ambiente para Produção');
  });

  it('vários termos: todos precisam casar, em qualquer ordem e abreviados', () => {
    expect(titlesFor('desl pag')).toEqual(['Desligar grupo: Pagamentos']);
    expect(titlesFor('pag desl')).toEqual(['Desligar grupo: Pagamentos']);
    expect(titlesFor('desl inexistente')).toEqual([]);
  });

  it('letras salteadas: "desl grp" acha os dois grupos; o termo precisa começar numa palavra', () => {
    expect(titlesFor('desl grp')).toEqual(['Desligar grupo: Pagamentos', 'Desligar grupo: Catálogo']);
    // "grupo: Catálogo" tem p, a e g na ordem, mas nenhuma palavra começa com p.
    expect(titlesFor('pag')[0]).toBe('Desligar grupo: Pagamentos');
    expect(titlesFor('pag')).not.toContain('Desligar grupo: Catálogo');
    expect(titlesFor('scuta')).toEqual(['Ir para Escuta']); // trecho seguido no meio da palavra ainda vale
  });

  it('palavras-chave acham o comando (em inglês), sem destacar o título', () => {
    const [result] = searchCommands(COMMANDS, 'network', []);
    expect(result.command.id).toBe('navigate:listen');
    expect(result.titlePositions).toEqual([]);
  });

  it('marca as posições do título original (com acento) para destacar', () => {
    const [result] = searchCommands(COMMANDS, 'catal', []);
    expect(result.titlePositions).toEqual([16, 17, 18, 19, 20]);
    expect(result.command.title.slice(16, 21)).toBe('Catál');
  });

  it('sem busca: recentes primeiro (na ordem de uso) e depois por categoria', () => {
    const results = searchCommands(COMMANDS, '  ', ['settings.language:en', 'group.toggle:2']);
    expect(results.slice(0, 2).map((r) => [r.command.id, r.isRecent])).toEqual([['settings.language:en', true], ['group.toggle:2', true]]);
    expect(results.slice(2).map((r) => r.command.category)).toEqual(['navigate', 'navigate', 'rules', 'groups', 'environments']);
  });

  it('com busca: o recente ganha o empate', () => {
    expect(titlesFor('desligar grupo')[0]).toBe('Desligar grupo: Pagamentos');
    expect(titlesFor('desligar grupo', ['group.toggle:2'])[0]).toBe('Desligar grupo: Catálogo');
  });

  it('categoria desconhecida (módulo futuro) vai para o fim', () => {
    const results = searchCommands([{ id: 'x', category: 'futuro', title: 'A' }, { id: 'y', category: 'rules', title: 'B' }], '', []);
    expect(results.map((r) => r.command.id)).toEqual(['y', 'x']);
  });

  it('getCommandMatch: termo vazio casa tudo com 0 ponto', () => {
    expect(getCommandMatch(COMMANDS[0], '')).toEqual({ score: 0, titlePositions: [] });
  });
});

describe('recentes e atalhos', () => {
  it('addRecentCommandId põe no topo sem repetir e respeita o limite', () => {
    expect(addRecentCommandId(['a', 'b', 'c'], 'b')).toEqual(['b', 'a', 'c']);
    expect(addRecentCommandId(['a', 'b', 'c'], 'd', 3)).toEqual(['d', 'a', 'b']);
  });

  it('formatShortcutKeys: Mod vira Ctrl ou ⌘; no Mac Alt/Shift viram ⌥/⇧; texto do chrome.commands do Mac', () => {
    expect(formatShortcutKeys('Mod+Shift+P', false)).toEqual(['Ctrl', 'Shift', 'P']);
    expect(formatShortcutKeys('Mod+Shift+P', true)).toEqual(['⌘', '⇧', 'P']);
    expect(formatShortcutKeys('Alt+Shift+W', true)).toEqual(['⌥', '⇧', 'W']);
    expect(formatShortcutKeys('⌥⇧W', true)).toEqual(['⌥', '⇧', 'W']);
  });

  it('isCommandPaletteShortcut: Ctrl+Shift+P e ⌘⇧P; não Ctrl+P, nem Alt+Shift+P (abrir painel), nem Ctrl+K', () => {
    const key = (init: Partial<KeyboardEvent>) => ({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, key: '', code: '', ...init });
    expect(isCommandPaletteShortcut(key({ ctrlKey: true, shiftKey: true, key: 'P', code: 'KeyP' }))).toBe(true);
    expect(isCommandPaletteShortcut(key({ metaKey: true, shiftKey: true, key: 'p', code: 'KeyP' }))).toBe(true);
    expect(isCommandPaletteShortcut(key({ ctrlKey: true, key: 'p', code: 'KeyP' }))).toBe(false);
    expect(isCommandPaletteShortcut(key({ altKey: true, shiftKey: true, key: 'P', code: 'KeyP' }))).toBe(false);
    expect(isCommandPaletteShortcut(key({ ctrlKey: true, altKey: true, shiftKey: true, key: 'P', code: 'KeyP' }))).toBe(false);
    expect(isCommandPaletteShortcut(key({ ctrlKey: true, key: 'k', code: 'KeyK' }))).toBe(false);
  });
});
