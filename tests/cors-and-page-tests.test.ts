import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildCorsFixOptionsForDiagnosis, convertBrowserCorsError, getCorsDiagnosis, getNonSafelistedHeaderNames, getPreflightProblems,
  isPreflightExchange, isSimpleCorsRequest,
} from '../src/shared/cors-diagnosis';
import {
  type CorsFixOptions, buildCorsFixRules, getCorsFixGroupName, getCorsFixOptionsErrors, getCorsFixUrlMatch, isCorsAllowedOriginValid,
} from '../src/shared/cors-fix';
import { setCurrentLanguage } from '../src/shared/i18n';
import { findMatchingRule, isUrlMatching } from '../src/shared/match';
import {
  DEFAULT_PAGE_TESTS_SETTINGS, IMAGE_URL_REGEX, buildImageDelayRuleFields, buildPageDomTestsConfig, buildPageTestsDnrRules,
  getActivePageTestLabelKeys, hasActivePageTests, hasPageDomTests, normalizePageTestsByTab, normalizeTabPageTests,
} from '../src/shared/page-tests';
import {
  buildPlaceholderImageUrl, getPseudoPaddingLength, isPlaceholderImageUrl, pseudoLocalizeText,
} from '../src/shared/pseudo-locale';
import { getRuleValidationErrors } from '../src/shared/rule-validation';
import { createEmptyRule } from '../src/shared/storage';
import { renderRuleTemplates } from '../src/shared/template';
import {
  DEFAULT_TRACKER_DOMAINS, buildTrackerBlockRules, buildTrackerUrlPattern, formatDefaultTrackerList, getTrackerName, parseTrackerList,
} from '../src/shared/tracker-block';
import type { CapturedExchange, HeaderEntry } from '../src/shared/types';

beforeAll(() => setCurrentLanguage('pt-BR'));

const PAGE = 'https://app.exemplo.com';
const API = 'https://api.exemplo.com';

function makeExchange(partial: Partial<CapturedExchange> & { headers?: HeaderEntry[]; method?: string; url?: string }): CapturedExchange {
  const { headers, method, url, ...rest } = partial;
  return {
    id: 'x', tabId: 1, source: 'cdp', resourceType: 'fetch', startedAt: 0,
    request: { url: url ?? `${API}/users`, method: method ?? 'GET', headers: headers ?? [{ name: 'Origin', value: PAGE }], hasBody: false },
    ...rest,
  };
}

function makeResponse(status: number, headers: HeaderEntry[]): CapturedExchange['response'] {
  return { status, statusText: '', headers, mimeType: 'application/json', hasBody: false, isBinary: false, bodyTruncated: false };
}

describe('diagnóstico de CORS', () => {
  it('traduz os códigos do Chrome (Network.CorsError) e marca os do preflight', () => {
    expect(convertBrowserCorsError('MissingAllowOriginHeader')).toEqual({ code: 'missingAllowOrigin', isPreflight: false });
    expect(convertBrowserCorsError('PreflightMissingAllowOriginHeader')).toEqual({ code: 'missingAllowOrigin', isPreflight: true });
    expect(convertBrowserCorsError('AllowOriginMismatch', 'https://outro.com')).toEqual({ code: 'originMismatch', isPreflight: false, detail: 'https://outro.com' });
    expect(convertBrowserCorsError('PreflightWildcardOriginNotAllowed').code).toBe('wildcardWithCredentials');
    expect(convertBrowserCorsError('InvalidAllowCredentials').code).toBe('credentialsNotAllowed');
    expect(convertBrowserCorsError('PreflightInvalidStatus')).toMatchObject({ code: 'preflightStatus', isPreflight: true });
    expect(convertBrowserCorsError('PreflightDisallowedRedirect').code).toBe('preflightRedirect');
    expect(convertBrowserCorsError('MethodDisallowedByPreflightResponse', 'DELETE')).toEqual({ code: 'methodNotAllowed', isPreflight: true, detail: 'DELETE' });
    expect(convertBrowserCorsError('HeaderDisallowedByPreflightResponse', 'x-token')).toMatchObject({ code: 'headerNotAllowed', isPreflight: true });
    expect(convertBrowserCorsError('PreflightMissingAllowPrivateNetwork').code).toBe('privateNetwork');
    expect(convertBrowserCorsError('MultipleAllowOriginValues').code).toBe('multipleAllowOrigin');
    expect(convertBrowserCorsError('DisallowedByMode')).toEqual({ code: 'otherBrowserError', isPreflight: false, detail: 'DisallowedByMode' });
  });

  it('chamada simples × com preflight (método e headers fora da lista segura; os do navegador não contam)', () => {
    expect(isSimpleCorsRequest('GET', [{ name: 'Accept', value: '*/*' }, { name: 'User-Agent', value: 'x' }, { name: 'sec-ch-ua', value: 'x' }])).toBe(true);
    expect(isSimpleCorsRequest('POST', [{ name: 'Content-Type', value: 'text/plain;charset=UTF-8' }])).toBe(true);
    expect(isSimpleCorsRequest('POST', [{ name: 'Content-Type', value: 'application/json' }])).toBe(false);
    expect(isSimpleCorsRequest('PUT', [])).toBe(false);
    expect(getNonSafelistedHeaderNames([{ name: 'Authorization', value: 'x' }, { name: 'X-Trace', value: '1' }, { name: 'Accept', value: 'x' }]))
      .toEqual(['authorization', 'x-trace']);
  });

  it('motor CDP: usa o motivo do navegador e sugere a correção certa', () => {
    const diagnosis = getCorsDiagnosis(makeExchange({
      method: 'PUT', headers: [{ name: 'Origin', value: PAGE }, { name: 'X-Token', value: '1' }],
      error: 'net::ERR_FAILED', corsError: { error: 'PreflightMissingAllowOriginHeader' },
    }))!;
    expect(diagnosis.basis).toBe('browser');
    expect(diagnosis.problems).toEqual([{ code: 'missingAllowOrigin', isPreflight: true }]);
    expect(diagnosis.needsPreflight).toBe(true);
    expect(diagnosis.hasCredentials).toBe(false);
    const fix = buildCorsFixOptionsForDiagnosis(diagnosis);
    expect(fix).toMatchObject({ target: API, allowedOrigin: '', answerPreflight: true, addResponseHeaders: true, allowCredentials: false });
    expect(fix.scope).toEqual({ type: 'domain', pattern: 'app.exemplo.com' });
  });

  it('com cookie (credenciais) e * no Allow-Origin, a correção liga as credenciais', () => {
    const diagnosis = getCorsDiagnosis(makeExchange({
      headers: [{ name: 'Origin', value: PAGE }, { name: 'Cookie', value: 'sid=1' }],
      error: 'net::ERR_FAILED', corsError: { error: 'WildcardOriginNotAllowed' },
    }))!;
    expect(diagnosis.hasCredentials).toBe(true);
    expect(buildCorsFixOptionsForDiagnosis(diagnosis)).toMatchObject({ allowCredentials: true, answerPreflight: false });
  });

  it('preflight gravado: status, redirecionamento, Allow-Origin, método, header e rede privada', () => {
    const preflight = (status: number, responseHeaders: HeaderEntry[], requestHeaders: HeaderEntry[] = []) => makeExchange({
      method: 'OPTIONS', resourceType: 'preflight',
      headers: [{ name: 'Origin', value: PAGE }, { name: 'Access-Control-Request-Method', value: 'DELETE' }, ...requestHeaders],
      response: makeResponse(status, responseHeaders),
    });
    expect(isPreflightExchange(preflight(204, []))).toBe(true);
    expect(getPreflightProblems(preflight(405, []), PAGE)).toEqual([{ code: 'preflightStatus', isPreflight: true, detail: '405' }]);
    expect(getPreflightProblems(preflight(302, []), PAGE)[0].code).toBe('preflightRedirect');
    const allowed = [{ name: 'Access-Control-Allow-Origin', value: PAGE }];
    expect(getPreflightProblems(preflight(204, allowed), PAGE).map((p) => [p.code, p.detail])).toEqual([['methodNotAllowed', 'DELETE']]);
    const withMethods = [...allowed, { name: 'Access-Control-Allow-Methods', value: 'GET, delete' }];
    expect(getPreflightProblems(preflight(204, withMethods, [{ name: 'Access-Control-Request-Headers', value: 'content-type,x-token' }]), PAGE)
      .map((p) => [p.code, p.detail])).toEqual([['headerNotAllowed', 'content-type']]);
    expect(getPreflightProblems(preflight(204, [...withMethods, { name: 'Access-Control-Allow-Headers', value: '*' }],
      [{ name: 'Access-Control-Request-Private-Network', value: 'true' }]), PAGE).map((p) => p.code)).toEqual(['privateNetwork']);
    expect(getPreflightProblems(preflight(204, [{ name: 'Access-Control-Allow-Origin', value: 'https://outro.com' }, { name: 'Access-Control-Allow-Methods', value: '*' }]), PAGE)
      .map((p) => p.code)).toEqual(['originMismatch']);
    expect(getPreflightProblems(preflight(204, [{ name: 'Access-Control-Allow-Origin', value: 'https://a.com, https://b.com' }]), PAGE)[0].code).toBe('multipleAllowOrigin');
    // Preflight sem problema: nada a mostrar.
    expect(getCorsDiagnosis(preflight(204, [...withMethods]))).toBeUndefined();
  });

  it('motor página: só a falha de outra origem; com resposta, mesma origem ou falha da própria regra, nada', () => {
    const failed = makeExchange({ source: 'page', pageOrigin: PAGE, headers: [], error: 'Failed to fetch' });
    expect(getCorsDiagnosis(failed)).toMatchObject({ basis: 'pageEngine', problems: [{ code: 'pageEngineFailure' }], pageOrigin: PAGE });
    expect(getCorsDiagnosis({ ...failed, response: makeResponse(200, []) , error: undefined })).toBeUndefined();
    expect(getCorsDiagnosis({ ...failed, pageOrigin: API })).toBeUndefined();
    expect(getCorsDiagnosis({ ...failed, appliedRuleId: 'regra' })).toBeUndefined();
    expect(getCorsDiagnosis({ ...failed, resourceType: 'image' })).toBeUndefined();
    // Sem saber a origem da página (gravação antiga): não acusa.
    expect(getCorsDiagnosis({ ...failed, pageOrigin: undefined })).toBeUndefined();
  });

  it('CDP sem o motivo (gravação antiga): confere os headers da resposta', () => {
    const exchange = makeExchange({
      headers: [{ name: 'Origin', value: PAGE }, { name: 'Cookie', value: 'a=1' }], error: 'net::ERR_FAILED',
      response: makeResponse(200, [{ name: 'Access-Control-Allow-Origin', value: '*' }]),
    });
    expect(getCorsDiagnosis(exchange)?.problems.map((p) => p.code)).toEqual(['wildcardWithCredentials', 'credentialsNotAllowed']);
    expect(getCorsDiagnosis({ ...exchange, error: undefined })).toBeUndefined();
  });
});

describe('Corrigir CORS', () => {
  const base: CorsFixOptions = { target: `${API}/v1/users`, allowedOrigin: '', allowCredentials: true, answerPreflight: true, addResponseHeaders: true, scope: { type: 'global' } };

  it('padrão de URL: origem com protocolo = começa com; host e *.domínio = curinga', () => {
    expect(getCorsFixUrlMatch(`${API}/v1/users`)).toEqual({ url: `${API}/`, matchType: 'startsWith' });
    expect(getCorsFixUrlMatch('api.exemplo.com:8080')).toEqual({ url: '*://api.exemplo.com:8080/*', matchType: 'wildcard' });
    expect(getCorsFixUrlMatch('*.exemplo.com')).toEqual({ url: '*://*.exemplo.com/*', matchType: 'wildcard' });
    expect(getCorsFixUrlMatch('não é host')).toBeUndefined();
    expect(getCorsFixUrlMatch('')).toBeUndefined();
    expect(getCorsFixGroupName(`${API}/v1`)).toBe('Corrigir CORS · api.exemplo.com');
  });

  it('valida a origem fixa e o * com credenciais', () => {
    expect(isCorsAllowedOriginValid('')).toBe(true);
    expect(isCorsAllowedOriginValid(PAGE)).toBe(true);
    expect(isCorsAllowedOriginValid(`${PAGE}/caminho`)).toBe(false);
    expect(getCorsFixOptionsErrors(base)).toEqual([]);
    expect(getCorsFixOptionsErrors({ ...base, allowedOrigin: '*' })).toHaveLength(1);
    expect(getCorsFixOptionsErrors({ ...base, answerPreflight: false, addResponseHeaders: false })).toHaveLength(1);
    expect(getCorsFixOptionsErrors({ ...base, target: '' })).toHaveLength(1);
  });

  it('regras válidas no motor CDP: OPTIONS 204 antes, e os headers refletem a origem pedida', () => {
    const rules = buildCorsFixRules(base, 'grupo');
    expect(rules).toHaveLength(2);
    for (const rule of rules) {
      expect(getRuleValidationErrors(rule)).toEqual([]);
      expect(rule).toMatchObject({ engine: 'cdp', groupId: 'grupo', templatesEnabled: true, enabled: true });
    }
    expect(rules[0]).toMatchObject({ mode: 'mock', match: { methods: ['OPTIONS'] }, response: { status: 204 } });
    expect(rules[1]).toMatchObject({ mode: 'modify', match: { methods: [] } });

    // O OPTIONS casa a 1ª regra; o PUT, a 2ª.
    const request = (method: string) => ({ url: `${API}/v1/users`, method, tabId: 1, engine: 'cdp' as const });
    expect(findMatchingRule(rules, request('OPTIONS'))?.id).toBe(rules[0].id);
    expect(findMatchingRule(rules, request('PUT'))?.id).toBe(rules[1].id);

    const headers = [
      { name: 'Origin', value: PAGE }, { name: 'Access-Control-Request-Method', value: 'PUT' },
      { name: 'Access-Control-Request-Headers', value: 'content-type,x-token' },
    ];
    const rendered = renderRuleTemplates(rules[0], { url: `${API}/v1/users`, method: 'OPTIONS', headers, hitCount: 1 });
    expect(Object.fromEntries(rendered.response.headers.map((h) => [h.name, h.value]))).toMatchObject({
      'Access-Control-Allow-Origin': PAGE, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Methods': 'PUT',
      'Access-Control-Allow-Headers': 'content-type,x-token', 'Access-Control-Allow-Private-Network': 'true',
    });
  });

  it('origem fixa, sem credenciais (Expose-Headers *) e só uma das partes', () => {
    const [rule] = buildCorsFixRules({ ...base, allowedOrigin: `${PAGE}/`, allowCredentials: false, answerPreflight: false });
    const names = Object.fromEntries(rule.response.headers.map((h) => [h.name, h.value]));
    expect(names['Access-Control-Allow-Origin']).toBe(PAGE);
    expect(names['Access-Control-Expose-Headers']).toBe('*');
    expect(names['Access-Control-Allow-Credentials']).toBeUndefined();
    expect(buildCorsFixRules({ ...base, target: 'inválido' })).toEqual([]);
  });
});

describe('Bloquear rastreadores', () => {
  it('lista embutida curta, com os serviços pedidos', () => {
    const names = new Set(DEFAULT_TRACKER_DOMAINS.map((tracker) => tracker.name));
    for (const name of ['Google Analytics', 'Google Tag Manager', 'Meta Pixel', 'Hotjar', 'Microsoft Clarity', 'Segment', 'TikTok Pixel', 'LinkedIn Insight', 'Mixpanel', 'Amplitude']) {
      expect(names.has(name)).toBe(true);
    }
    expect(DEFAULT_TRACKER_DOMAINS.length).toBeLessThanOrEqual(25);
    expect(parseTrackerList(formatDefaultTrackerList()).entries).toHaveLength(DEFAULT_TRACKER_DOMAINS.length);
  });

  it('lê a lista editada: comentário, protocolo, *., repetido e inválido', () => {
    expect(parseTrackerList('https://Hotjar.com/\n# comentário\n*.clarity.ms # MS\nhotjar.com\nlocalhost:3000/pixel\nnão vale\n')).toEqual({
      entries: ['hotjar.com', 'clarity.ms', 'localhost:3000/pixel'], invalid: ['não vale'],
    });
  });

  it('curinga pega subdomínios e caminho; regras válidas nos dois motores', () => {
    expect(isUrlMatching('https://static.hotjar.com/c/hotjar.js', buildTrackerUrlPattern('hotjar.com'), 'wildcard')).toBe(true);
    expect(isUrlMatching('https://hotjar.com/', buildTrackerUrlPattern('hotjar.com'), 'wildcard')).toBe(true);
    expect(isUrlMatching('https://www.facebook.com/tr?id=1', buildTrackerUrlPattern('facebook.com/tr'), 'wildcard')).toBe(true);
    expect(isUrlMatching('https://www.facebook.com/perfil', buildTrackerUrlPattern('facebook.com/tr'), 'wildcard')).toBe(false);
    expect(getTrackerName('googletagmanager.com')).toBe('Google Tag Manager');
    expect(getTrackerName('meu.tracker.com')).toBe('meu.tracker.com');

    const failRules = buildTrackerBlockRules({ entries: ['hotjar.com'], behavior: 'fail', engine: 'cdp', scope: { type: 'global' } }, 'g');
    expect(failRules[0]).toMatchObject({ name: 'Bloquear Hotjar', mode: 'fail', failureReason: 'blocked', engine: 'cdp', groupId: 'g' });
    const emptyRules = buildTrackerBlockRules({ entries: ['clarity.ms'], behavior: 'empty', engine: 'page', scope: { type: 'domain', pattern: 'loja.com' } });
    expect(emptyRules[0]).toMatchObject({ mode: 'mock', response: { status: 204 }, engine: 'page', scope: { type: 'domain' } });
    for (const rule of [...failRules, ...emptyRules]) expect(getRuleValidationErrors(rule)).toEqual([]);
  });
});

describe('pseudo-localização e placeholder', () => {
  it('"Salvar" → "[Šåļṽåŕ~~~~]", espaços das pontas e texto sem letras preservados', () => {
    expect(pseudoLocalizeText('Salvar')).toBe('[Šåļṽåŕ~~~~]');
    expect(pseudoLocalizeText('  OK ')).toBe('  [ÖĶ~~] ');
    expect(pseudoLocalizeText('42 · %')).toBe('42 · %');
    expect(pseudoLocalizeText('')).toBe('');
    expect(pseudoLocalizeText('Olá 2x')).toBe('[Öļá 2ẋ~~~~]');
  });

  it('esticamento: curtos crescem mais', () => {
    expect([0, 1, 6, 10, 11, 20, 21, 40].map(getPseudoPaddingLength)).toEqual([0, 1, 4, 6, 5, 8, 7, 12]);
  });

  it('placeholder: SVG com as dimensões e reconhecível', () => {
    const url = buildPlaceholderImageUrl(320.4, 180);
    expect(url.startsWith('data:image/svg+xml')).toBe(true);
    expect(decodeURIComponent(url)).toContain('320×180');
    expect(isPlaceholderImageUrl(url)).toBe(true);
    expect(isPlaceholderImageUrl('https://site.com/a.png')).toBe(false);
    expect(decodeURIComponent(buildPlaceholderImageUrl(0, Number.NaN))).toContain('1×1');
  });
});

describe('Testes da página: estado por aba', () => {
  it('normaliza campo a campo e tira a aba sem teste ligado', () => {
    expect(normalizeTabPageTests({ pseudoLocale: true, imageMode: 'qualquer', setAt: 5 }))
      .toEqual({ pseudoLocale: true, isRtl: false, imageMode: 'normal', areFontsBlocked: false, setAt: 5 });
    expect(normalizeTabPageTests({ pseudoLocale: false })).toBeUndefined();
    expect(normalizeTabPageTests('x')).toBeUndefined();
    expect(Object.keys(normalizePageTestsByTab({ 1: { isRtl: true }, abc: { isRtl: true }, 2: {} }))).toEqual(['1']);
  });

  it('o que precisa de script na página × só bloqueio de rede', () => {
    expect(hasActivePageTests(DEFAULT_PAGE_TESTS_SETTINGS)).toBe(false);
    expect(hasPageDomTests({ ...DEFAULT_PAGE_TESTS_SETTINGS, imageMode: 'broken' })).toBe(false);
    expect(hasPageDomTests({ ...DEFAULT_PAGE_TESTS_SETTINGS, imageMode: 'placeholder' })).toBe(true);
    expect(buildPageDomTestsConfig({ ...DEFAULT_PAGE_TESTS_SETTINGS, areFontsBlocked: true }, 'WebHuttBr'))
      .toEqual({ pseudoLocale: false, isRtl: false, isImagePlaceholder: false, indicatorText: 'WebHuttBr' });
    expect(buildPageDomTestsConfig(undefined, 'WebHuttBr').indicatorText).toBe('');
    expect(getActivePageTestLabelKeys({ pseudoLocale: true, isRtl: true, imageMode: 'placeholder', areFontsBlocked: true }))
      .toEqual(['pageTests.shortPseudo', 'pageTests.shortRtl', 'pageTests.shortImagesPlaceholder', 'pageTests.shortFontsBlocked']);
  });

  it('bloqueios do DNR só nas abas com imagem quebrada ou fonte, dentro da faixa de ids', () => {
    const rules = buildPageTestsDnrRules({
      10: { ...DEFAULT_PAGE_TESTS_SETTINGS, imageMode: 'broken', areFontsBlocked: true, setAt: 1 },
      11: { ...DEFAULT_PAGE_TESTS_SETTINGS, pseudoLocale: true, setAt: 1 },
      12: { ...DEFAULT_PAGE_TESTS_SETTINGS, areFontsBlocked: true, setAt: 1 },
    }, 100, 101);
    expect(rules).toEqual([
      { id: 100, priority: 1, action: { type: 'block' }, condition: { tabIds: [10], resourceTypes: ['image', 'font'] } },
      { id: 101, priority: 1, action: { type: 'block' }, condition: { tabIds: [12], resourceTypes: ['font'] } },
    ]);
    expect(buildPageTestsDnrRules({ 1: { ...DEFAULT_PAGE_TESTS_SETTINGS, areFontsBlocked: true, setAt: 1 } }, 5, 4)).toEqual([]);
  });

  it('imagens atrasadas: regra CDP válida, presa à aba, só em URLs de imagem', () => {
    const rule = createEmptyRule({ ...buildImageDelayRuleFields({ id: 7, title: 'Loja' }, 2500), name: 'Imagens atrasadas' });
    expect(getRuleValidationErrors(rule)).toEqual([]);
    expect(rule).toMatchObject({ engine: 'cdp', scope: { type: 'tab', tabId: 7 }, delayMs: 2500, mode: 'modify' });
    const regex = new RegExp(IMAGE_URL_REGEX);
    expect(regex.test('https://cdn.x.com/a/foto.JPG'.toLowerCase())).toBe(true);
    expect(regex.test('https://cdn.x.com/a/foto.webp?w=200#x')).toBe(true);
    expect(regex.test('https://cdn.x.com/api/imagens?formato=png')).toBe(false);
    expect(regex.test('https://cdn.x.com/app.js')).toBe(false);
  });
});
