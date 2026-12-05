import { describe, expect, it } from 'vitest';
import { getJsonErrorPosition, getJsonSyntaxError, getLineNumberAt, isJsonLikeText, replaceTemplatesKeepingPositions } from '../src/shared/json-syntax';
import { applyLiveFileContent, getLiveFileErrorKind, getLiveFileIdOfResponse, getLiveFileIdsUsedByRule } from '../src/shared/live-file';
import {
  attachLibraryResponsesToRules, convertImportedDataToLibraryEntries, convertLibraryReferencesToCopies, countLibraryEntryUsage,
  createLibraryEntry, filterLibraryEntries, getLibraryEntryIdsUsedByRule, getLibraryEntryProblems, mergeLibraryHeaders, parseLibraryTags,
} from '../src/shared/response-library';
import { getPageEngineRuleForTab } from '../src/shared/page-rules';
import { resolveRuleForHit } from '../src/shared/response-sequence';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import type { Rule } from '../src/shared/types';

function createMockRule(overrides: Partial<Rule> = {}): Rule {
  const rule = createEmptyRule();
  return { ...rule, name: 'r', match: { ...rule.match, url: '/api' }, mode: 'mock', ...overrides };
}

describe('json-syntax (lint do editor de código)', () => {
  it('JSON válido, vazio ou que não parece JSON: sem erro', () => {
    expect(getJsonSyntaxError('{"a": 1}')).toBeUndefined();
    expect(getJsonSyntaxError('')).toBeUndefined();
    expect(getJsonSyntaxError('<html>')).toBeUndefined();
    expect(isJsonLikeText('  [1]')).toBe(true);
    expect(isJsonLikeText('texto')).toBe(false);
  });

  it('variáveis {{…}} não contam como erro, com e sem aspas', () => {
    expect(getJsonSyntaxError('{"id": {{randomInt 1 100}}, "cpf": "{{cpf}}", "n": {{hit}}}')).toBeUndefined();
    const text = '{"a": {{now}}}';
    expect(replaceTemplatesKeepingPositions(text)).toHaveLength(text.length);
  });

  it('aponta a posição e a linha do erro', () => {
    const text = '{\n  "a": 1,\n  "b": ,\n}';
    const error = getJsonSyntaxError(text);
    expect(error).toBeDefined();
    expect(getLineNumberAt(text, error!.from)).toBe(3);
    expect(error!.to).toBe(error!.from + 1);
  });

  it('fim inesperado marca o último caractere', () => {
    const text = '{"a": [1, 2';
    const error = getJsonSyntaxError(text)!;
    expect(error.from).toBe(text.length - 1);
  });

  it('lê "position N" e "line L column C" das mensagens do V8', () => {
    expect(getJsonErrorPosition('Unexpected token } in JSON at position 7', 'x'.repeat(20))).toBe(7);
    expect(getJsonErrorPosition('Expected property name (line 2 column 3)', 'ab\ncdef')).toBe(5);
    expect(getJsonErrorPosition('Unexpected end of JSON input', 'abc')).toBe(3);
  });
});

describe('biblioteca de respostas', () => {
  const admin = createLibraryEntry({ id: 'admin', name: 'Usuário admin', body: '{"role":"admin"}', tags: ['admin'], status: 201, headers: [{ name: 'X-Lib', value: '1' }, { name: 'Content-Type', value: 'application/json' }] });

  it('etiquetas: separa por vírgula, minúsculas, sem repetir nem vazias', () => {
    expect(parseLibraryTags('Admin, lista vazia ,, admin,  erro ')).toEqual(['admin', 'lista vazia', 'erro']);
    expect(parseLibraryTags(Array.from({ length: 20 }, (_, i) => `t${i}`).join(','))).toHaveLength(12);
  });

  it('validação: nome, status e header', () => {
    expect(getLibraryEntryProblems({ ...admin })).toEqual([]);
    expect(getLibraryEntryProblems({ ...admin, name: '  ' })).toContain('name');
    expect(getLibraryEntryProblems({ ...admin, status: 99 })).toContain('status');
    expect(getLibraryEntryProblems({ ...admin, headers: [{ name: 'com espaço', value: '' }] })).toContain('header');
    expect(getLibraryEntryProblems({ ...admin, body: 'x'.repeat(600 * 1024) })).toContain('bodyTooLarge');
  });

  it('importação confere campo a campo e mantém o id', () => {
    const imported = convertImportedDataToLibraryEntries([
      { id: 'admin', name: 'Admin', body: '{}', tags: ['A', 3], status: 200, headers: [{ name: 'X', value: 'y' }, { name: '', value: 'z' }] },
      { id: 'sem-body', name: 'x' },
      { id: 'status-ruim', name: 'x', body: '', status: 9999 },
      'lixo',
    ]);
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({ id: 'admin', name: 'Admin', tags: ['a'], status: 200, headers: [{ name: 'X', value: 'y' }] });
    expect(convertImportedDataToLibraryEntries({})).toEqual([]);
  });

  it('referência: troca o body pelo da entrada, usa o status sem sobrescrever e mescla os headers', () => {
    const rule = createMockRule({
      response: { headers: [{ name: 'content-type', value: 'text/plain' }], body: { type: 'replace', content: 'cópia velha', libraryEntryId: 'admin' } },
    });
    const [resolved] = attachLibraryResponsesToRules([rule], [admin]);
    expect(resolved.response.body).toEqual({ type: 'replace', content: '{"role":"admin"}', libraryEntryId: 'admin' });
    expect(resolved.response.status).toBe(201);
    // O header da regra (mesmo nome, outra caixa) vence o da entrada.
    expect(resolved.response.headers).toEqual([{ name: 'X-Lib', value: '1' }, { name: 'content-type', value: 'text/plain' }]);

    const withStatus = attachLibraryResponsesToRules([{ ...rule, response: { ...rule.response, status: 404 } }], [admin])[0];
    expect(withStatus.response.status).toBe(404);
  });

  it('referência nos passos da sequência e entrada apagada (vale a cópia)', () => {
    const rule = createMockRule({
      response: { headers: [], body: { type: 'replace', content: 'a' } },
      sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'replace', content: 'cópia', libraryEntryId: 'admin' }, delayMs: 0 }] },
    });
    const [resolved] = attachLibraryResponsesToRules([rule], [admin]);
    expect(resolved.sequence!.steps[0]).toMatchObject({ status: 201, body: { content: '{"role":"admin"}' } });
    expect(resolveRuleForHit(resolved, 2).response.body).toMatchObject({ content: '{"role":"admin"}' });
    const [missing] = attachLibraryResponsesToRules([rule], [createLibraryEntry({ id: 'outra', name: 'x', body: 'y' })]);
    expect(missing.sequence!.steps[0].body).toMatchObject({ content: 'cópia' });
    // Sem referência: o mesmo objeto (sem custo para as outras regras).
    const plain = createMockRule();
    expect(attachLibraryResponsesToRules([plain], [admin])[0]).toBe(plain);
  });

  it('uso: conta regras, ids usados e converte referências em cópia antes de apagar', () => {
    const using = createMockRule({ response: { headers: [], body: { type: 'replace', content: '', libraryEntryId: 'admin' } } });
    const other = createMockRule();
    expect(getLibraryEntryIdsUsedByRule(using)).toEqual(['admin']);
    expect(countLibraryEntryUsage([using, using, other]).get('admin')).toBe(2);
    const [copied, untouched] = convertLibraryReferencesToCopies([using, other], admin);
    expect(copied.response.body).toEqual({ type: 'replace', content: '{"role":"admin"}' });
    expect(untouched).toBe(other);
  });

  it('busca por nome, etiqueta ou trecho do body', () => {
    const empty = createLibraryEntry({ id: 'vazia', name: 'Lista vazia', body: '[]', tags: ['lista'] });
    expect(filterLibraryEntries([admin, empty], 'ADMIN').map((e) => e.id)).toEqual(['admin']);
    expect(filterLibraryEntries([admin, empty], 'lista').map((e) => e.id)).toEqual(['vazia']);
    expect(filterLibraryEntries([admin, empty], 'role')).toHaveLength(1);
    expect(filterLibraryEntries([admin, empty], '')).toHaveLength(2);
  });

  it('mergeLibraryHeaders sem headers da entrada devolve os da regra', () => {
    const ruleHeaders = [{ name: 'a', value: '1' }];
    expect(mergeLibraryHeaders(undefined, ruleHeaders)).toBe(ruleHeaders);
  });
});

describe('arquivo local sempre atualizado', () => {
  const fileRule = createMockRule({
    response: { headers: [], body: { type: 'file', name: 'old.json', mimeType: 'application/json', dataBase64: 'e30=', liveFileId: 'file-1' } },
    sequence: { loop: false, steps: [{ mode: 'mock', body: { type: 'file', name: 'b', mimeType: '', dataBase64: '', liveFileId: 'file-2' }, delayMs: 0 }] },
  });

  it('acha os arquivos usados e o da chamada', () => {
    expect(getLiveFileIdsUsedByRule(fileRule)).toEqual(['file-1', 'file-2']);
    expect(getLiveFileIdOfResponse(fileRule)).toBe('file-1');
    expect(getLiveFileIdOfResponse(resolveRuleForHit(fileRule, 2))).toBe('file-2');
    expect(getLiveFileIdOfResponse(createMockRule())).toBeUndefined();
  });

  it('aplica o conteúdo lido e mantém a cópia quando não há leitura', () => {
    const applied = applyLiveFileContent(fileRule, { name: 'novo.json', mimeType: 'application/json', dataBase64: 'eyJhIjoxfQ==', lastModified: 1 });
    expect(applied.response.body).toMatchObject({ name: 'novo.json', dataBase64: 'eyJhIjoxfQ==', liveFileId: 'file-1' });
    expect(applyLiveFileContent(fileRule, null)).toBe(fileRule);
    // Arquivo sem tipo (extensão desconhecida): fica o tipo da cópia.
    expect(applyLiveFileContent(fileRule, { name: 'x', mimeType: '', dataBase64: '', lastModified: 1 }).response.body).toMatchObject({ mimeType: 'application/json' });
  });

  it('acha a regra do motor página que vale na aba, inclusive com escopo de domínio', () => {
    const pageRule = { ...fileRule, id: 'r-dominio', engine: 'page' as const, scope: { type: 'domain' as const, pattern: 'localhost:4200' } };
    const rules = [pageRule, { ...fileRule, id: 'r-cdp', engine: 'cdp' as const }];
    expect(getPageEngineRuleForTab(rules, 'r-dominio', 7, 'http://localhost:4200/home')?.id).toBe('r-dominio');
    expect(getPageEngineRuleForTab(rules, 'r-dominio', 7, 'http://outro.com/')).toBeUndefined();
    expect(getPageEngineRuleForTab(rules, 'r-dominio', 7, undefined)).toBeUndefined();
    expect(getPageEngineRuleForTab(rules, 'r-cdp', 7, 'http://localhost:4200/')).toBeUndefined();
    expect(getPageEngineRuleForTab([{ ...pageRule, enabled: false }], 'r-dominio', 7, 'http://localhost:4200/')).toBeUndefined();
  });

  it('tipo do erro a partir da exceção do navegador', () => {
    expect(getLiveFileErrorKind(new DOMException('x', 'NotAllowedError'))).toBe('permission');
    expect(getLiveFileErrorKind(new DOMException('x', 'NotFoundError'))).toBe('notFound');
    expect(getLiveFileErrorKind(new Error('x'))).toBe('read');
  });
});

describe('importação e validação dos campos novos', () => {
  const base = { name: 'x', match: { url: '/a' }, mode: 'mock' };

  it('mantém libraryEntryId e liveFileId válidos e descarta ids estranhos', () => {
    const withRef = convertImportedDataToRule({ ...base, response: { body: { type: 'replace', content: 'c', libraryEntryId: 'admin-1' } } });
    expect(withRef!.response.body).toEqual({ type: 'replace', content: 'c', libraryEntryId: 'admin-1' });
    const badRef = convertImportedDataToRule({ ...base, response: { body: { type: 'replace', content: 'c', libraryEntryId: '<script>' } } });
    expect(badRef!.response.body).toEqual({ type: 'replace', content: 'c' });
    const live = convertImportedDataToRule({ ...base, response: { body: { type: 'file', name: 'a.json', mimeType: '', dataBase64: '', liveFileId: 'file-abc' } } });
    expect(live!.response.body).toMatchObject({ type: 'file', liveFileId: 'file-abc' });
  });

  it('arquivo vazio só é válido quando segue um arquivo do disco', () => {
    const empty = createMockRule({ response: { headers: [], body: { type: 'file', name: 'a', mimeType: '', dataBase64: '' } } });
    expect(getRuleValidationErrors(empty).length).toBeGreaterThan(0);
    const live = createMockRule({ response: { headers: [], body: { type: 'file', name: 'a', mimeType: '', dataBase64: '', liveFileId: 'file-1' } } });
    expect(getRuleValidationErrors(live)).toEqual([]);
  });

  it('referência à biblioteca no body da requisição é recusada', () => {
    const rule = createMockRule({
      mode: 'modify',
      request: { redirectUrl: '', headers: [], queryParams: [], body: { type: 'replace', content: 'x', libraryEntryId: 'admin' } },
    });
    expect(getRuleValidationErrors(rule).join(' ')).toMatch(/biblioteca|library/i);
  });
});
