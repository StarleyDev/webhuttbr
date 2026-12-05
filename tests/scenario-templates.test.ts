import { beforeAll, describe, expect, it } from 'vitest';
import { setCurrentLanguage } from '../src/shared/i18n';
import { findMatchingRule } from '../src/shared/match';
import { applyBodyAction } from '../src/shared/body-transform';
import { resolveRuleForHit } from '../src/shared/response-sequence';
import { convertImportedDataToRule, getRuleValidationErrors } from '../src/shared/rule-validation';
import {
  SCENARIO_TEMPLATES, buildScenarioRules, getScenarioGroupName, getScenarioMatchType, getScenarioTemplate, getScenarioUrlSuggestion,
  type ScenarioTemplateId,
} from '../src/shared/scenario-templates';

const API = 'https://api.exemplo.com/v1/';

function buildOnlyRule(id: ScenarioTemplateId, listField?: string) {
  const template = getScenarioTemplate(id)!;
  const rules = buildScenarioRules(template, { url: API, listField: listField ?? template.listFieldDefault }, 'grupo-1');
  expect(rules).toHaveLength(1);
  return rules[0];
}

describe('cenários prontos', () => {
  beforeAll(() => setCurrentLanguage('pt-BR'));

  it('tem os 10 cenários pedidos, com ids únicos e de 1 a 3 regras cada', () => {
    expect(SCENARIO_TEMPLATES.map((template) => template.id)).toEqual([
      'api-offline', 'server-error-500', 'session-expired-401', 'forbidden-403', 'empty-list',
      'slow-api', 'connection-3g', 'intermittent-failure', 'retry-after-failures', 'rate-limit-429',
    ]);
    for (const template of SCENARIO_TEMPLATES) {
      expect(template.rules.length, template.id).toBeGreaterThanOrEqual(1);
      expect(template.rules.length, template.id).toBeLessThanOrEqual(3);
    }
  });

  it.each(SCENARIO_TEMPLATES.map((template) => [template.id, template] as const))(
    '%s gera regras válidas, ligadas, no grupo e com a URL pedida (nos dois idiomas)', (_id, template) => {
      for (const language of ['pt-BR', 'en'] as const) {
        setCurrentLanguage(language);
        for (const url of [API, '/api/pedidos', 'https://*.exemplo.com/api/*']) {
          const rules = buildScenarioRules(template, { url, listField: template.listFieldDefault }, 'grupo-1');
          for (const rule of rules) {
            expect(getRuleValidationErrors(rule), `${template.id} ${url}`).toEqual([]);
            expect(rule).toMatchObject({ enabled: true, groupId: 'grupo-1', engine: 'page', scope: { type: 'global' } });
            expect(rule.match).toMatchObject({ url, matchType: getScenarioMatchType(url), methods: [] });
            // Exportar e importar de novo mantém a regra (todo campo usado passa pela importação).
            const imported = convertImportedDataToRule(JSON.parse(JSON.stringify(rule)));
            expect(imported && getRuleValidationErrors(imported)).toEqual([]);
          }
        }
      }
      setCurrentLanguage('pt-BR');
    },
  );

  it('ids das regras são novos a cada criação', () => {
    const template = getScenarioTemplate('slow-api')!;
    const [a] = buildScenarioRules(template, { url: API });
    const [b] = buildScenarioRules(template, { url: API });
    expect(a.id).not.toBe(b.id);
  });

  it('tipo de casamento: * = curinga, com http = começa com, senão contém', () => {
    expect(getScenarioMatchType('https://api.x.com/')).toBe('startsWith');
    expect(getScenarioMatchType('  HTTP://localhost:3000/api ')).toBe('startsWith');
    expect(getScenarioMatchType('/api/pedidos')).toBe('contains');
    expect(getScenarioMatchType('https://*.x.com/*')).toBe('wildcard');
  });

  it('sugestão da URL: origem da página http(s); outras páginas ficam sem sugestão', () => {
    expect(getScenarioUrlSuggestion('https://app.exemplo.com/pedidos?id=1#topo')).toBe('https://app.exemplo.com/');
    expect(getScenarioUrlSuggestion('http://localhost:3000/')).toBe('http://localhost:3000/');
    expect(getScenarioUrlSuggestion('chrome://extensions/')).toBe('');
    expect(getScenarioUrlSuggestion('texto')).toBe('');
    expect(getScenarioUrlSuggestion(undefined)).toBe('');
  });

  it('nome do grupo leva o cenário e a URL (cortada quando longa)', () => {
    const template = getScenarioTemplate('server-error-500')!;
    expect(getScenarioGroupName(template, API)).toBe(`Servidor com erro 500 · ${API}`);
    expect(getScenarioGroupName(template, '')).toBe('Servidor com erro 500');
    const long = getScenarioGroupName(template, `https://x.com/${'a'.repeat(100)}`);
    expect(long.endsWith('…')).toBe(true);
    expect(long.length).toBeLessThan(80);
  });

  it('a regra criada casa com a chamada da URL pedida', () => {
    const rule = buildOnlyRule('server-error-500');
    const request = { method: 'GET', tabId: 1, engine: 'page' as const };
    expect(findMatchingRule([rule], { ...request, url: `${API}pedidos` })?.id).toBe(rule.id);
    expect(findMatchingRule([rule], { ...request, url: 'https://outro.com/v1/pedidos' })).toBeUndefined();
  });

  it('cada cenário faz o que promete', () => {
    expect(buildOnlyRule('api-offline')).toMatchObject({ mode: 'fail', failureReason: 'offline' });
    expect(buildOnlyRule('server-error-500').response).toMatchObject({ status: 500, body: { type: 'replace' } });
    expect(buildOnlyRule('session-expired-401')).toMatchObject({ mode: 'mock', response: { status: 401 } });
    expect(buildOnlyRule('forbidden-403')).toMatchObject({ mode: 'mock', response: { status: 403 } });
    expect(buildOnlyRule('slow-api')).toMatchObject({ mode: 'modify', delayMs: 3000 });
    expect(buildOnlyRule('connection-3g')).toMatchObject({ mode: 'modify', response: { throttleKbps: 200 } });
    expect(buildOnlyRule('intermittent-failure')).toMatchObject({ mode: 'fail', match: { probability: 30 } });
    const rateLimit = buildOnlyRule('rate-limit-429');
    expect(rateLimit.response.status).toBe(429);
    expect(rateLimit.response.headers).toContainEqual({ name: 'Retry-After', value: '5' });
  });

  it('lista vazia: com campo, jsonPatch zera a lista; sem campo, a resposta inteira vira []', () => {
    const withField = buildOnlyRule('empty-list');
    expect(withField.mode).toBe('modify');
    expect(applyBodyAction(JSON.stringify({ items: [1, 2], total: 2 }), withField.response.body)).toBe(JSON.stringify({ items: [], total: 2 }));
    const nested = buildOnlyRule('empty-list', 'data.results');
    expect(JSON.parse(applyBodyAction('{"data":{"results":[{"id":1}]}}', nested.response.body))).toEqual({ data: { results: [] } });
    const withoutField = buildOnlyRule('empty-list', '  ');
    expect(applyBodyAction('[{"id":1}]', withoutField.response.body)).toBe('[]');
  });

  it('retry: 1ª e 2ª chamadas falham, da 3ª em diante passa a resposta real', () => {
    const rule = buildOnlyRule('retry-after-failures');
    expect([1, 2, 3, 4, 10].map((hit) => resolveRuleForHit(rule, hit).mode)).toEqual(['fail', 'fail', 'modify', 'modify', 'modify']);
  });
});
