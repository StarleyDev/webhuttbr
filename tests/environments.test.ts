import { describe, expect, it } from 'vitest';
import { convertImportedDataToEnvironments, getEnvironmentTone, isEnvironmentVariableNameValid } from '../src/shared/environments';
import { applyGroupStateToRules, buildPageRulesPayload, convertRuleToPageEngineRule } from '../src/shared/page-rules';
import { convertImportedDataToRule } from '../src/shared/rule-validation';
import { DEFAULT_LISTEN_STATE, DEFAULT_SETTINGS, createEmptyRule } from '../src/shared/storage';
import { TEMPLATE_VARIABLES, renderRuleTemplates, renderTemplate } from '../src/shared/template';
import type { Environment, RuleGroup } from '../src/shared/types';

const context = { url: 'https://api.test/users?id=7', method: 'GET', headers: [], hitCount: 1 };
const dev: Environment = { id: 'dev', name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://localhost:3000' }, { name: ' ', value: 'ignorada' }] };

describe('template {{env.*}}', () => {
  it('troca pela variável do ambiente; não definida ou sem ambiente fica como está', () => {
    const withEnvironment = { ...context, environmentVariables: dev.variables };
    expect(renderTemplate('{{env.baseUrl}}/a {{env.outra}}', withEnvironment)).toBe('http://localhost:3000/a {{env.outra}}');
    expect(renderTemplate('{{env.baseUrl}}', context)).toBe('{{env.baseUrl}}');
  });

  it('a regra usa as variáveis anexadas pelo motor (body, headers e redirect)', () => {
    const rule = {
      templatesEnabled: true,
      environmentVariables: dev.variables,
      groupVariables: [{ name: 'token', value: 'abc' }],
      response: {
        headers: [{ name: 'X-Base', value: '{{env.baseUrl}}' }],
        body: { type: 'replace' as const, content: '{"base":"{{env.baseUrl}}","token":"{{vars.token}}"}' },
      },
      request: {
        redirectUrl: '{{env.baseUrl}}/api', headers: [], queryParams: [], body: { type: 'none' as const },
      },
    };
    const rendered = renderRuleTemplates(rule, context);
    expect(rendered.response.body).toEqual({ type: 'replace', content: '{"base":"http://localhost:3000","token":"abc"}' });
    expect(rendered.response.headers[0].value).toBe('http://localhost:3000');
    expect(rendered.request.redirectUrl).toBe('http://localhost:3000/api');
  });

  it('a ajuda do editor cita {{env.baseUrl}}', () => {
    expect(TEMPLATE_VARIABLES).toContain('{{env.baseUrl}}');
  });
});

describe('anexação do ambiente ativo aos motores', () => {
  const withTemplates = createEmptyRule({ id: 'a', templatesEnabled: true, enabled: true });
  const withoutTemplates = createEmptyRule({ id: 'b', enabled: true });

  it('só regras com variáveis ligadas recebem as variáveis (sem linhas em branco)', () => {
    const [a, b] = applyGroupStateToRules([withTemplates, withoutTemplates], [], dev);
    expect(a.environmentVariables).toEqual([{ name: 'baseUrl', value: 'http://localhost:3000' }]);
    expect(b.environmentVariables).toBeUndefined();
  });

  it('sem ambiente ativo, nada é anexado e as regras originais não mudam', () => {
    const [a] = applyGroupStateToRules([withTemplates], []);
    expect(a.environmentVariables).toBeUndefined();
    applyGroupStateToRules([withTemplates], [], dev);
    expect(withTemplates.environmentVariables).toBeUndefined();
  });

  it('convive com o estado e as variáveis do grupo', () => {
    const group: RuleGroup = { id: 'g', name: 'G', enabled: false, collapsed: false, createdAt: 0, variables: [{ name: 'token', value: 't' }] };
    const [rule] = applyGroupStateToRules([{ ...withTemplates, groupId: 'g' }], [group], dev);
    expect(rule.enabled).toBe(false);
    expect(rule.groupVariables).toEqual([{ name: 'token', value: 't' }]);
    expect(rule.environmentVariables).toEqual([{ name: 'baseUrl', value: 'http://localhost:3000' }]);
  });

  it('o motor página recebe as variáveis do ambiente no payload', () => {
    const rule = { ...withTemplates, scope: { type: 'global' as const } };
    const payload = buildPageRulesPayload(1, applyGroupStateToRules([rule], [], dev), DEFAULT_SETTINGS, DEFAULT_LISTEN_STATE);
    expect(payload.rules[0].environmentVariables).toEqual([{ name: 'baseUrl', value: 'http://localhost:3000' }]);
    expect(convertRuleToPageEngineRule({ ...rule, templatesEnabled: false, environmentVariables: dev.variables }).environmentVariables).toBeUndefined();
  });
});

describe('exportar / importar ambientes', () => {
  it('importa com ids novos, validando campo a campo', () => {
    const imported = convertImportedDataToEnvironments([
      { id: 'dev', name: ' Dev ', variables: [{ name: 'baseUrl', value: 'http://x' }, { name: '1invalido', value: 'y' }, { name: 'n', value: 2 }] },
      { id: 'sem-nome', name: '  ', variables: [] },
      { id: 'hml', name: 'Homologação' },
      'lixo',
      null,
    ]);
    expect(imported).toHaveLength(2);
    expect(imported[0].id).not.toBe('dev');
    expect(imported[0]).toMatchObject({ name: 'Dev', variables: [{ name: 'baseUrl', value: 'http://x' }] });
    expect(imported[1]).toMatchObject({ name: 'Homologação', variables: [] });
  });

  it('arquivo sem ambientes (ou formato errado) não importa nenhum', () => {
    expect(convertImportedDataToEnvironments(undefined)).toEqual([]);
    expect(convertImportedDataToEnvironments({ name: 'Dev' })).toEqual([]);
  });

  it('regra importada nunca traz variáveis de ambiente de tempo de execução', () => {
    const exported = { ...createEmptyRule({ templatesEnabled: true, match: { url: '/api', matchType: 'contains', methods: [] } }), environmentVariables: dev.variables };
    const rule = convertImportedDataToRule(JSON.parse(JSON.stringify(exported)));
    expect(rule).toBeDefined();
    expect(rule!.environmentVariables).toBeUndefined();
  });
});

describe('nome e cor do ambiente', () => {
  it('nome de variável segue o padrão das variáveis de grupo', () => {
    expect(isEnvironmentVariableNameValid('baseUrl')).toBe(true);
    expect(isEnvironmentVariableNameValid('_api-v2')).toBe(true);
    expect(isEnvironmentVariableNameValid('2x')).toBe(false);
    expect(isEnvironmentVariableNameValid('a b')).toBe(false);
  });

  it('cor pelo nome: produção vermelho, homologação amarelo, local/dev verde', () => {
    expect(getEnvironmentTone('Produção')).toBe('danger');
    expect(getEnvironmentTone('Homologação')).toBe('warn');
    expect(getEnvironmentTone('Staging')).toBe('warn');
    expect(getEnvironmentTone('Localhost')).toBe('ok');
    expect(getEnvironmentTone('Dev')).toBe('ok');
    expect(getEnvironmentTone('Cliente X')).toBe('accent');
  });
});
