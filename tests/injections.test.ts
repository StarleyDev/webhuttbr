import { describe, expect, it } from 'vitest';
import { setCurrentLanguage } from '../src/shared/i18n';
import { convertImportedDataToInjection, getInjectionValidationErrors } from '../src/shared/injection-validation';
import {
  buildUserScriptCode, convertUrlMatchToRegexSource, getChromeMajorVersion, getEffectiveInjections, getInjectionsForPageUrl,
  getUserScriptsSetupStep, isInjectionMatchingSearch, isRunAtReached,
} from '../src/shared/injections';
import { isUrlMatching } from '../src/shared/match';
import type { PageInjection, RuleGroup, UrlMatchType } from '../src/shared/types';

function makeInjection(partial: Partial<PageInjection> = {}): PageInjection {
  return {
    id: 'i1', name: 'Banner', enabled: true, match: { url: 'example.com', matchType: 'contains' }, kind: 'css',
    code: '.banner { display: none }', runAt: 'document_idle', createdAt: 1, updatedAt: 1, ...partial,
  };
}

const group = (id: string, enabled: boolean): RuleGroup => ({ id, name: id, enabled, collapsed: false, createdAt: 1 });

describe('injeções: casamento', () => {
  const urls = [
    'https://example.com/', 'https://example.com/app?x=1', 'http://example.com.br/a.b', 'https://other.dev/example.com',
    'https://exampleXcom/', 'https://a.example.com/path/(1)', 'file:///tmp/a+b.html',
  ];
  const patterns: Array<[string, UrlMatchType]> = [
    ['example.com', 'contains'], ['a.b', 'contains'], ['(1)', 'contains'], ['a+b', 'contains'], ['*', 'contains'],
    ['https://example.com', 'startsWith'], ['file:///', 'startsWith'],
    ['https://example.com/', 'equals'], ['https://example.com/app?x=1', 'equals'],
    ['https://*.example.com/*', 'wildcard'], ['*example.com*', 'wildcard'], ['http://example.com.br/a.b', 'wildcard'],
    ['^https://example\\.com/', 'regex'], ['other\\.(dev|io)', 'regex'],
  ];

  it('a regex do script de usuário casa exatamente como isUrlMatching (todos os tipos)', () => {
    for (const [pattern, matchType] of patterns) {
      const regex = new RegExp(convertUrlMatchToRegexSource(pattern, matchType));
      for (const url of urls) {
        expect(regex.test(url), `${matchType} ${pattern} × ${url}`).toBe(isUrlMatching(url, pattern, matchType));
      }
    }
  });

  it('injeção desligada, grupo desligado ou extensão desligada ficam de fora', () => {
    const list = [
      makeInjection({ id: 'on' }),
      makeInjection({ id: 'off', enabled: false }),
      makeInjection({ id: 'groupOff', groupId: 'g-off' }),
      makeInjection({ id: 'groupOn', groupId: 'g-on' }),
      makeInjection({ id: 'groupGone', groupId: 'excluido' }),
    ];
    const groups = [group('g-off', false), group('g-on', true)];
    expect(getEffectiveInjections(list, groups, { enabled: true }).map((i) => i.id)).toEqual(['on', 'groupOn', 'groupGone']);
    expect(getEffectiveInjections(list, groups, { enabled: false })).toEqual([]);
  });

  it('filtra pela URL da página e respeita a ordem dos momentos', () => {
    const list = [makeInjection({ id: 'a' }), makeInjection({ id: 'b', match: { url: 'https://outro/*', matchType: 'wildcard' } })];
    expect(getInjectionsForPageUrl(list, 'https://example.com/x').map((i) => i.id)).toEqual(['a']);
    expect(isRunAtReached('document_start', 'document_start')).toBe(true);
    expect(isRunAtReached('document_idle', 'document_end')).toBe(false);
    expect(isRunAtReached('document_end', 'document_idle')).toBe(true);
  });
});

describe('injeções: script de usuário', () => {
  /** Roda o código gerado com uma `location` falsa e devolve o que o código do usuário fez. */
  function runUserScript(code: string, href: string): { ran: boolean; errors: unknown[] } {
    const state = { ran: false, errors: [] as unknown[] };
    const fakeConsole = { error: (...args: unknown[]) => state.errors.push(args) };
    new Function('location', 'console', 'state', code)({ href }, fakeConsole, state);
    return state;
  }

  it('só roda na URL que casa, isola as variáveis e transforma erro em aviso no console', () => {
    const injection = makeInjection({ kind: 'js', match: { url: 'https://site.com/', matchType: 'startsWith' }, code: 'const x = 1;\nstate.ran = x === 1; // fim' });
    expect(runUserScript(buildUserScriptCode(injection), 'https://site.com/app').ran).toBe(true);
    expect(runUserScript(buildUserScriptCode(injection), 'https://outro.com/').ran).toBe(false);
    const broken = runUserScript(buildUserScriptCode({ ...injection, code: "throw new Error('boom')" }), 'https://site.com/');
    expect(broken.errors).toHaveLength(1);
  });

  it('nome e padrão com aspas não escapam da string do código gerado', () => {
    const injection = makeInjection({ name: "x'); alert(1); ('", match: { url: '"); state.ran = true; ("', matchType: 'contains' }, code: '' });
    expect(runUserScript(buildUserScriptCode(injection), 'https://a/').ran).toBe(false);
  });
});

describe('injeções: validação e importação', () => {
  setCurrentLanguage('pt-BR');

  it('exige nome, padrão, código e regex válida', () => {
    expect(getInjectionValidationErrors(makeInjection())).toEqual([]);
    expect(getInjectionValidationErrors(makeInjection({ name: ' ', match: { url: '', matchType: 'contains' }, code: '' }))).toHaveLength(3);
    expect(getInjectionValidationErrors(makeInjection({ match: { url: '(', matchType: 'regex' } }))).toHaveLength(1);
    expect(getInjectionValidationErrors(makeInjection({ code: 'a'.repeat(100_001) }))).toHaveLength(1);
  });

  it('importa campo a campo, com id novo e padrões para campos ausentes', () => {
    const imported = convertImportedDataToInjection({
      id: 'antigo', name: ' Flag ', groupId: 'g1', match: { url: ' localhost ' }, kind: 'js', code: 'localStorage.x = 1',
    });
    expect(imported).toMatchObject({
      name: 'Flag', enabled: true, groupId: 'g1', match: { url: 'localhost', matchType: 'contains' }, kind: 'js', runAt: 'document_idle',
    });
    expect(imported?.id).not.toBe('antigo');
  });

  it('recusa tipo, momento, padrão ou código inválidos', () => {
    const valid = { name: 'a', match: { url: 'x', matchType: 'contains' }, kind: 'css', code: 'a{}', runAt: 'document_end' };
    expect(convertImportedDataToInjection(valid)).toBeDefined();
    expect(convertImportedDataToInjection({ ...valid, kind: 'html' })).toBeUndefined();
    expect(convertImportedDataToInjection({ ...valid, runAt: 'later' })).toBeUndefined();
    expect(convertImportedDataToInjection({ ...valid, match: { url: 'x', matchType: 'glob' } })).toBeUndefined();
    expect(convertImportedDataToInjection({ ...valid, match: { url: '[', matchType: 'regex' } })).toBeUndefined();
    expect(convertImportedDataToInjection({ ...valid, code: 42 })).toBeUndefined();
    expect(convertImportedDataToInjection('texto')).toBeUndefined();
  });
});

describe('injeções: painel', () => {
  it('busca por nome, padrão ou código', () => {
    const injection = makeInjection({ name: 'Esconde banner', code: '#cookie { display: none }' });
    expect(isInjectionMatchingSearch(injection, 'banner')).toBe(true);
    expect(isInjectionMatchingSearch(injection, 'EXAMPLE')).toBe(true);
    expect(isInjectionMatchingSearch(injection, '#cookie')).toBe(true);
    expect(isInjectionMatchingSearch(injection, 'nada')).toBe(false);
  });

  it('escolhe o passo a passo dos scripts de usuário pela versão do Chrome', () => {
    expect(getChromeMajorVersion('Mozilla/5.0 ... Chrome/158.0.0.0 Safari/537.36')).toBe(158);
    expect(getChromeMajorVersion('Firefox')).toBeUndefined();
    expect(getUserScriptsSetupStep(119)).toBe('unsupported');
    expect(getUserScriptsSetupStep(130)).toBe('developerMode');
    expect(getUserScriptsSetupStep(138)).toBe('allowUserScripts');
    expect(getUserScriptsSetupStep(undefined)).toBe('allowUserScripts');
  });
});
