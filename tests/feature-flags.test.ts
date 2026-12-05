import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyJsonPatch, parseJsonPatchPath } from '../src/shared/body-transform';
import {
  FEATURE_FLAGS_GROUP_ID, buildFeatureFlagOperations, buildFeatureFlagRule, buildFeatureFlagStreamOperations, detectFeatureFlagSource,
  findFeatureFlagRule, getFeatureFlagRuleOperations, getForcedFeatureFlags, isFeatureFlagStreamUrl, readFeatureFlags,
  readFeatureFlagsFromStream, removeFeatureFlagOperations,
} from '../src/shared/feature-flags';
import { createRuleMatcher } from '../src/shared/match';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/feature-flags/${name}`, import.meta.url), 'utf8');

const LD_URL = 'https://clientsdk.launchdarkly.com/sdk/evalx/5f0c1a2b3c4d5e6f7a8b9c0d/contexts/eyJraW5kIjoidXNlciIsImtleSI6ImFuYSJ9';
const LD_STREAM_URL = 'https://clientstream.launchdarkly.com/eval/5f0c1a2b3c4d5e6f7a8b9c0d/eyJraW5kIjoidXNlciIsImtleSI6ImFuYSJ9';
const UNLEASH_FRONTEND_URL = 'https://unleash.exemplo.com/api/frontend?appName=loja&environment=production&userId=42';
const UNLEASH_CLIENT_URL = 'https://unleash.exemplo.com/api/client/features';
const CONFIGCAT_URL = 'https://cdn-global.configcat.com/configuration-files/PKDVCLf-Hq-h-kCzMp-L7Q/HhOWfwVtZ0mb30i9wi17GQ/config_v6.json?sdk=ConfigCat-JS/m-9.0.0';

describe('caminho do JSON Patch com chave entre aspas e filtro de lista', () => {
  it('mantém os caminhos de sempre', () => {
    expect(parseJsonPatchPath('$.data.items[0].price')).toEqual(['data', 'items', '0', 'price']);
    expect(parseJsonPatchPath("a['b'].c")).toEqual(['a', 'b', 'c']);
  });

  it('chave com ponto e hífen entre aspas; filtro campo=valor', () => {
    expect(parseJsonPatchPath('["banner.text"].value')).toEqual(['banner.text', 'value']);
    expect(parseJsonPatchPath('toggles[name="new-ui"].enabled')).toEqual(['toggles', { field: 'name', equals: 'new-ui' }, 'enabled']);
    expect(parseJsonPatchPath('toggles[name=new-ui].enabled')).toEqual(['toggles', { field: 'name', equals: 'new-ui' }, 'enabled']);
    expect(parseJsonPatchPath('a["com \\"aspas\\""]')).toEqual(['a', 'com "aspas"']);
  });

  it('filtro acha o item, cria quando falta e não mexe em objeto de outro item', () => {
    const body = JSON.stringify({ toggles: [{ name: 'a', enabled: true }] });
    expect(JSON.parse(applyJsonPatch(body, [{ op: 'set', path: 'toggles[name="a"].enabled', value: 'false' }])))
      .toEqual({ toggles: [{ name: 'a', enabled: false }] });
    expect(JSON.parse(applyJsonPatch(body, [{ op: 'set', path: 'toggles[name="b"].enabled', value: 'true' }])).toggles[1])
      .toEqual({ name: 'b', enabled: true });
    expect(JSON.parse(applyJsonPatch(body, [{ op: 'remove', path: 'toggles[name="a"]' }]))).toEqual({ toggles: [] });
    // Num objeto (mensagem `patch` do LaunchDarkly), o filtro vale só se o campo bater.
    const patch = JSON.stringify({ key: 'outra', value: 1 });
    expect(JSON.parse(applyJsonPatch(patch, [{ op: 'set', path: '[key="minha"].value', value: '2' }]))).toEqual({ key: 'outra', value: 1 });
    expect(JSON.parse(applyJsonPatch(JSON.stringify({ key: 'minha', value: 1 }), [{ op: 'set', path: '[key="minha"].value', value: '2' }])))
      .toEqual({ key: 'minha', value: 2 });
  });
});

describe('detecção pela URL', () => {
  it('reconhece cada SDK', () => {
    expect(detectFeatureFlagSource(LD_URL)).toMatchObject({ provider: 'launchDarkly', id: 'launchDarkly:5f0c1a2b3c4d5e6f7a8b9c0d' });
    expect(detectFeatureFlagSource('https://clientsdk.launchdarkly.com/sdk/evalx/abc/context')).toMatchObject({ provider: 'launchDarkly' });
    expect(detectFeatureFlagSource(LD_STREAM_URL)).toMatchObject({ provider: 'launchDarkly', id: 'launchDarkly:5f0c1a2b3c4d5e6f7a8b9c0d' });
    expect(detectFeatureFlagSource(UNLEASH_FRONTEND_URL)).toMatchObject({ provider: 'unleashFrontend' });
    expect(detectFeatureFlagSource('https://edge.exemplo.com/api/proxy')).toMatchObject({ provider: 'unleashFrontend' });
    expect(detectFeatureFlagSource(UNLEASH_CLIENT_URL)).toMatchObject({ provider: 'unleashClient' });
    expect(detectFeatureFlagSource(CONFIGCAT_URL)).toMatchObject({ provider: 'configCat', configVersion: 6 });
  });

  it('não confunde endpoints parecidos', () => {
    expect(detectFeatureFlagSource('https://app.exemplo.com/api/eval/x')).toBeUndefined();
    expect(detectFeatureFlagSource('https://unleash.exemplo.com/api/frontend/client/metrics')).toBeUndefined();
    expect(detectFeatureFlagSource('https://app.exemplo.com/api/users')).toBeUndefined();
  });

  it('JSON próprio cadastrado vale antes', () => {
    const source = detectFeatureFlagSource('https://app.exemplo.com/api/config?v=2', [{ id: 'c1', urlContains: '/api/config', flagsPath: 'data.flags' }]);
    expect(source).toMatchObject({ provider: 'customJson', flagsPath: 'data.flags', id: 'customJson:c1' });
  });

  it('o padrão da regra casa a busca e não as métricas', () => {
    const frontend = detectFeatureFlagSource(UNLEASH_FRONTEND_URL)!;
    const pattern = new RegExp(frontend.urlPattern);
    expect(pattern.test(UNLEASH_FRONTEND_URL)).toBe(true);
    expect(pattern.test('https://unleash.exemplo.com/api/frontend/client/metrics')).toBe(false);
    const launchDarkly = detectFeatureFlagSource(LD_URL)!;
    expect(new RegExp(launchDarkly.urlPattern).test(LD_URL)).toBe(true);
    expect(new RegExp(launchDarkly.urlPattern).test(LD_STREAM_URL)).toBe(false);
    expect(isFeatureFlagStreamUrl(launchDarkly, LD_STREAM_URL)).toBe(true);
    expect(isFeatureFlagStreamUrl(launchDarkly, LD_URL)).toBe(false);
    const configCat = detectFeatureFlagSource(CONFIGCAT_URL)!;
    expect(new RegExp(configCat.urlPattern).test(CONFIGCAT_URL)).toBe(true);
  });
});

// Leitura como cada SDK faz, para conferir que o valor forçado chega.
const readLaunchDarkly = (body: string, key: string) => (JSON.parse(body) as Record<string, { value: unknown }>)[key]?.value;
const isUnleashFrontendEnabled = (body: string, key: string) =>
  (JSON.parse(body) as { toggles: { name: string; enabled: boolean }[] }).toggles.find((toggle) => toggle.name === key)?.enabled ?? false;
function readConfigCat(body: string, key: string): unknown {
  const setting = (JSON.parse(body) as { f: Record<string, { v: Record<string, unknown>; r?: unknown[]; p?: unknown[] }> }).f[key];
  // Segmentação e percentuais vêm antes do `v` (RolloutEvaluator): o teste exige que não existam.
  if (setting.r?.length || setting.p?.length) return 'avaliado por regra';
  return setting.v.b ?? setting.v.s ?? setting.v.i ?? setting.v.d;
}

describe('LaunchDarkly', () => {
  const source = detectFeatureFlagSource(LD_URL)!;
  const body = fixture('launchdarkly-evalx.json');

  it('lê as flags com os valores', () => {
    expect(readFeatureFlags(source, body)).toEqual([
      { key: 'new-checkout', value: false }, { key: 'banner.text', value: 'Bem-vindo' }, { key: 'max-items', value: 10 },
      { key: 'theme-config', value: { color: 'orange', dense: false } },
    ]);
  });

  it('força booleano, texto com ponto na chave e flag que não veio', () => {
    const operations = [
      ...buildFeatureFlagOperations(source, 'new-checkout', true),
      ...buildFeatureFlagOperations(source, 'banner.text', 'Promoção'),
      ...buildFeatureFlagOperations(source, 'nova-flag', 3),
    ];
    const patched = applyJsonPatch(body, operations);
    expect(readLaunchDarkly(patched, 'new-checkout')).toBe(true);
    expect(readLaunchDarkly(patched, 'banner.text')).toBe('Promoção');
    expect(readLaunchDarkly(patched, 'nova-flag')).toBe(3);
    expect(readLaunchDarkly(patched, 'max-items')).toBe(10);
    expect(JSON.parse(patched)['new-checkout'].version).toBe(42);
    expect(getForcedFeatureFlags(source, operations)).toEqual(new Map<string, unknown>([['new-checkout', true], ['banner.text', 'Promoção'], ['nova-flag', 3]]));
  });

  it('streaming: put e patch da mesma flag recebem o valor forçado; patch de outra não muda', () => {
    const operations = buildFeatureFlagStreamOperations('new-checkout', true);
    expect(readLaunchDarkly(applyJsonPatch(body, operations), 'new-checkout')).toBe(true);
    const patch = JSON.stringify({ key: 'new-checkout', value: false, variation: 1, version: 43, flagVersion: 8 });
    expect(JSON.parse(applyJsonPatch(patch, operations))).toMatchObject({ key: 'new-checkout', value: true, version: 43 });
    const otherPatch = JSON.stringify({ key: 'max-items', value: 20, version: 44 });
    expect(JSON.parse(applyJsonPatch(otherPatch, operations))).toMatchObject({ key: 'max-items', value: 20 });
    expect(removeFeatureFlagOperations(source, operations, 'new-checkout', true)).toEqual([]);
  });

  it('lê o último put do streaming gravado', () => {
    const streamSource = detectFeatureFlagSource(LD_STREAM_URL)!;
    const flags = readFeatureFlagsFromStream(streamSource, [
      { event: 'put', data: JSON.stringify({ a: { value: 1, version: 1 } }), direction: 'in' },
      { event: 'patch', data: JSON.stringify({ key: 'a', value: 2, version: 2 }), direction: 'in' },
      { event: 'put', data: body, direction: 'in' },
    ]);
    expect(flags?.map((flag) => flag.key)).toContain('new-checkout');
  });
});

describe('Unleash', () => {
  it('Frontend API: desligar a ligada e ligar a que nem veio (com variante)', () => {
    const source = detectFeatureFlagSource(UNLEASH_FRONTEND_URL)!;
    const body = fixture('unleash-frontend.json');
    const flags = readFeatureFlags(source, body)!;
    expect(flags).toEqual([{ key: 'new-ui', value: true }, { key: 'beta-search', value: true }]);
    const operations = [
      ...buildFeatureFlagOperations(source, 'new-ui', false, flags[0]),
      ...buildFeatureFlagOperations(source, 'dark-mode', true),
    ];
    const patched = applyJsonPatch(body, operations);
    expect(isUnleashFrontendEnabled(patched, 'new-ui')).toBe(false);
    expect(isUnleashFrontendEnabled(patched, 'dark-mode')).toBe(true);
    expect(isUnleashFrontendEnabled(patched, 'beta-search')).toBe(true);
    expect(JSON.parse(patched).toggles[2]).toEqual({ name: 'dark-mode', enabled: true, variant: { name: 'disabled', enabled: false }, impressionData: false });
    expect(getForcedFeatureFlags(source, operations)).toEqual(new Map([['new-ui', false], ['dark-mode', true]]));
    expect(getForcedFeatureFlags(source, removeFeatureFlagOperations(source, operations, 'dark-mode'))).toEqual(new Map([['new-ui', false]]));
  });

  it('Client API: ligar troca as estratégias pela padrão', () => {
    const source = detectFeatureFlagSource(UNLEASH_CLIENT_URL)!;
    const body = fixture('unleash-client.json');
    expect(readFeatureFlags(source, body)).toEqual([{ key: 'new-ui', value: true }, { key: 'legacy-export', value: false }]);
    const patched = JSON.parse(applyJsonPatch(body, [
      ...buildFeatureFlagOperations(source, 'new-ui', true),
      ...buildFeatureFlagOperations(source, 'legacy-export', true),
    ]));
    expect(patched.features[0]).toMatchObject({ enabled: true, strategies: [{ name: 'default', parameters: {}, constraints: [] }] });
    expect(patched.features[1].enabled).toBe(true);
    expect(patched.version).toBe(2);
  });
});

describe('ConfigCat', () => {
  const source = detectFeatureFlagSource(CONFIGCAT_URL)!;
  const body = fixture('configcat-v6.json');

  it('lê o valor de cada tipo', () => {
    expect(readFeatureFlags(source, body)).toEqual([
      { key: 'isPOCFeatureEnabled', value: false, settingType: 0 }, { key: 'welcomeText', value: 'Olá', settingType: 1 },
      { key: 'maxItems', value: 5, settingType: 2 }, { key: 'discountRate', value: 0.15, settingType: 3 },
    ]);
  });

  it('força no formato do tipo e apaga segmentação e percentuais', () => {
    const flags = readFeatureFlags(source, body)!;
    const reading = (key: string) => flags.find((flag) => flag.key === key);
    const operations = [
      ...buildFeatureFlagOperations(source, 'isPOCFeatureEnabled', true, reading('isPOCFeatureEnabled')),
      ...buildFeatureFlagOperations(source, 'maxItems', 99, reading('maxItems')),
      ...buildFeatureFlagOperations(source, 'welcomeText', 'Oi', reading('welcomeText')),
    ];
    const patched = applyJsonPatch(body, operations);
    expect(readConfigCat(patched, 'isPOCFeatureEnabled')).toBe(true);
    expect(readConfigCat(patched, 'maxItems')).toBe(99);
    expect(readConfigCat(patched, 'welcomeText')).toBe('Oi');
    expect(JSON.parse(patched).f.maxItems.v).toEqual({ i: 99 });
    expect(JSON.parse(patched).p.s).toBe('zG8k1Vg6RIvSaGd6cn2Tx0ZqfvlW1pXX6p8vQLtR7Kg=');
    expect(getForcedFeatureFlags(source, operations)).toEqual(new Map<string, unknown>([['isPOCFeatureEnabled', true], ['maxItems', 99], ['welcomeText', 'Oi']]));
  });

  it('v5: o valor vai direto no `v`', () => {
    const v5 = detectFeatureFlagSource(CONFIGCAT_URL.replace('config_v6', 'config_v5'))!;
    const body5 = JSON.stringify({ p: { u: 'https://cdn-global.configcat.com', r: 0 }, f: { flag: { v: false, t: 0, i: 'x', p: [], r: [] } } });
    expect(readFeatureFlags(v5, body5)).toEqual([{ key: 'flag', value: false, settingType: 0 }]);
    const patched = JSON.parse(applyJsonPatch(body5, buildFeatureFlagOperations(v5, 'flag', true, { key: 'flag', value: false, settingType: 0 })));
    expect(patched.f.flag).toEqual({ v: true, t: 0, i: 'x' });
  });
});

describe('JSON próprio', () => {
  it('lê e força dentro do caminho', () => {
    const source = detectFeatureFlagSource('https://app.exemplo.com/api/config', [{ id: 'c', urlContains: '/api/config', flagsPath: 'data.flags' }])!;
    const body = JSON.stringify({ data: { flags: { checkoutV2: false, limit: 3 }, user: 'ana' } });
    expect(readFeatureFlags(source, body)).toEqual([{ key: 'checkoutV2', value: false }, { key: 'limit', value: 3 }]);
    const operations = buildFeatureFlagOperations(source, 'checkoutV2', true);
    expect(JSON.parse(applyJsonPatch(body, operations))).toEqual({ data: { flags: { checkoutV2: true, limit: 3 }, user: 'ana' } });
    expect(getForcedFeatureFlags(source, operations)).toEqual(new Map([['checkoutV2', true]]));
    expect(readFeatureFlags(source, '{"data":{}}')).toBeUndefined();
  });
});

describe('regras geradas', () => {
  it('cria a regra no grupo, acha de novo e casa a URL nos motores', () => {
    const source = detectFeatureFlagSource(UNLEASH_FRONTEND_URL)!;
    const rule = buildFeatureFlagRule({
      existing: undefined, source, operations: buildFeatureFlagOperations(source, 'new-ui', false, { key: 'new-ui', value: true }), engine: 'cdp', name: 'flags',
    })!;
    expect(rule).toMatchObject({ groupId: FEATURE_FLAGS_GROUP_ID, engine: 'cdp', mode: 'modify', match: { matchType: 'regex', url: source.urlPattern } });
    expect(findFeatureFlagRule([rule], source)).toBe(rule);
    expect(getFeatureFlagRuleOperations(rule)).toHaveLength(1);
    expect(buildFeatureFlagRule({ existing: rule, source, operations: [], engine: 'page', name: 'flags' })).toBeUndefined();
    const matcher = createRuleMatcher([rule]);
    expect(matcher.findMatchingRule({ url: UNLEASH_FRONTEND_URL, method: 'GET', tabId: 1, engine: 'cdp' })?.id).toBe(rule.id);
    expect(matcher.findMatchingRule({ url: 'https://unleash.exemplo.com/api/frontend/client/metrics', method: 'POST', tabId: 1, engine: 'cdp' })).toBeUndefined();
  });

  it('LaunchDarkly: regra de streaming SSE no motor página', () => {
    const source = detectFeatureFlagSource(LD_URL)!;
    const stream = buildFeatureFlagRule({
      existing: undefined, source, operations: buildFeatureFlagStreamOperations('new-checkout', true), engine: 'cdp', name: 's', isStream: true,
    })!;
    expect(stream).toMatchObject({ engine: 'page', mode: 'stream', stream: { protocol: 'sse', behavior: 'modify' } });
    expect(findFeatureFlagRule([stream], source, true)).toBe(stream);
    expect(findFeatureFlagRule([stream], source)).toBeUndefined();
  });
});
