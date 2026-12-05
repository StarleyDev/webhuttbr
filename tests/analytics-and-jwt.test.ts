import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  decodeAnalyticsHits, getAnalyticsToolId, isAnalyticsHitFailed, isAnalyticsUrl, maskAnalyticsHit, type AnalyticsHit,
} from '../src/shared/analytics-hits';
import {
  buildExpiredJwt, buildJwtVariantRulePartial, buildJwtWithClaims, buildUnsignedJwt, decodeJwt, encodeBase64UrlText, findJwtsInExchange,
  formatJwtDuration, getJwtRoles, getJwtTimes, isJwtLocationReplaceable, maskJwtPayload, parseJwtClaimChanges,
} from '../src/shared/jwt';
import { REDACTED_VALUE } from '../src/shared/sensitive-data';
import type { CapturedExchange } from '../src/shared/types';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/analytics/${name}`, import.meta.url), 'utf8');
const param = (hit: AnalyticsHit, name: string) => hit.params.find((item) => item.name === name)?.value;
const id = (hit: AnalyticsHit, name: string) => hit.ids.find((item) => item.name === name)?.value;

const GA4_URL = 'https://region1.google-analytics.com/g/collect?v=2&tid=G-ABC123XYZ&gtm=45je4c20v9&_p=1764936000&cid=1234567890.1764935000'
  + '&ul=pt-br&sr=1920x1080&sid=1764936000&sct=3&seg=1&dl=https%3A%2F%2Floja.exemplo.com%2Fcheckout%3Fcpf%3D12345678909&dt=Checkout'
  + '&en=page_view&_ee=1&ep.content_group=checkout&up.plan=pro&upn.age=33&uid=user-42';

describe('analytics: reconhecer a ferramenta pela URL', () => {
  it('cada ferramenta pelo endereço oficial', () => {
    expect(getAnalyticsToolId(GA4_URL)).toBe('ga4');
    expect(getAnalyticsToolId('https://analytics.google.com/g/collect?v=2&tid=G-1')).toBe('ga4');
    expect(getAnalyticsToolId('https://metrics.loja.com.br/g/collect?v=2&tid=G-1')).toBe('ga4'); // GTM do lado do servidor
    expect(getAnalyticsToolId('https://www.google-analytics.com/mp/collect?measurement_id=G-1&api_secret=x')).toBe('ga4');
    expect(getAnalyticsToolId('https://www.google-analytics.com/collect?v=1&tid=UA-1-1&t=pageview')).toBe('universalAnalytics');
    expect(getAnalyticsToolId('https://www.google-analytics.com/j/collect?v=1')).toBe('universalAnalytics');
    expect(getAnalyticsToolId('https://www.google-analytics.com/batch')).toBe('universalAnalytics');
    expect(getAnalyticsToolId('https://www.googletagmanager.com/gtm.js?id=GTM-ABCD12')).toBe('gtm');
    expect(getAnalyticsToolId('https://www.googletagmanager.com/gtag/js?id=G-ABC')).toBe('gtm');
    expect(getAnalyticsToolId('https://www.facebook.com/tr/?id=1&ev=PageView')).toBe('metaPixel');
    expect(getAnalyticsToolId('https://www.facebook.com/tr?id=1&ev=PageView')).toBe('metaPixel');
    expect(getAnalyticsToolId('https://api.segment.io/v1/t')).toBe('segment');
    expect(getAnalyticsToolId('https://api.segment.io/v1/batch')).toBe('segment');
    expect(getAnalyticsToolId('https://analytics.tiktok.com/api/v2/pixel')).toBe('tiktok');
    expect(getAnalyticsToolId('https://px.ads.linkedin.com/collect?pid=123&fmt=gif')).toBe('linkedin');
    expect(getAnalyticsToolId('https://api-js.mixpanel.com/track/?verbose=1')).toBe('mixpanel');
    expect(getAnalyticsToolId('https://api2.amplitude.com/2/httpapi')).toBe('amplitude');
  });

  it('não confunde endereços parecidos', () => {
    expect(isAnalyticsUrl('https://api.loja.com/collect')).toBe(false);
    expect(isAnalyticsUrl('https://www.facebook.com/tracking')).toBe(false);
    expect(isAnalyticsUrl('https://www.linkedin.com/collect')).toBe(false);
    expect(isAnalyticsUrl('https://cdn.segment.com/analytics.js/v1/abc/analytics.min.js')).toBe(false);
    expect(isAnalyticsUrl('nao é url')).toBe(false);
    expect(decodeAnalyticsHits({ url: 'https://api.loja.com/x' })).toEqual([]);
  });
});

describe('analytics: GA4', () => {
  it('evento na URL: nome, parâmetros ep/epn, propriedades up/upn, página e ids', () => {
    const [hit] = decodeAnalyticsHits({ url: GA4_URL, method: 'POST' });
    expect(hit.tool).toBe('ga4');
    expect(hit.name).toBe('page_view');
    expect(hit.trackingId).toBe('G-ABC123XYZ');
    expect(hit.page).toBe('https://loja.exemplo.com/checkout?cpf=12345678909');
    expect(param(hit, 'content_group')).toBe('checkout');
    expect(hit.params.find((p) => p.key === 'up.plan')).toMatchObject({ name: 'plan', value: 'pro', group: 'user' });
    expect(hit.params.find((p) => p.key === 'upn.age')).toMatchObject({ value: '33', group: 'user' });
    expect(param(hit, 'page_title')).toBe('Checkout');
    expect(id(hit, 'client_id')).toBe('1234567890.1764935000');
    expect(id(hit, 'user_id')).toBe('user-42');
  });

  it('batch no body: um evento por linha, com os parâmetros comuns da URL', () => {
    const url = GA4_URL.replace('&en=page_view', '');
    const hits = decodeAnalyticsHits({ url, method: 'POST', body: fixture('ga4-batch.txt') });
    expect(hits.map((hit) => hit.name)).toEqual(['scroll', 'purchase']);
    expect(param(hits[0], 'percent_scrolled')).toBe('90');
    expect(param(hits[1], 'transaction_id')).toBe('T-1001');
    expect(param(hits[1], 'value')).toBe('129.9');
    expect(param(hits[1], 'currency')).toBe('BRL');
    expect(hits.every((hit) => hit.trackingId === 'G-ABC123XYZ' && id(hit, 'client_id') === '1234567890.1764935000')).toBe(true);
  });

  it('Measurement Protocol (JSON)', () => {
    const hits = decodeAnalyticsHits({
      url: 'https://www.google-analytics.com/mp/collect?measurement_id=G-MP1&api_secret=segredo',
      body: JSON.stringify({ client_id: 'c-1', user_id: 'u-1', events: [{ name: 'login', params: { method: 'google', page_location: 'https://a.com/' } }] }),
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ tool: 'ga4', name: 'login', trackingId: 'G-MP1', page: 'https://a.com/' });
    expect(param(hits[0], 'method')).toBe('google');
    expect(id(hits[0], 'client_id')).toBe('c-1');
  });
});

describe('analytics: Universal Analytics e GTM', () => {
  it('evento legado (t=event): categoria / ação', () => {
    const [hit] = decodeAnalyticsHits({
      url: 'https://www.google-analytics.com/collect?v=1&_v=j101&a=1&t=event&ec=Checkout&ea=Pagar&el=pix&ev=10&tid=UA-12345-1&cid=555.666&dp=%2Fcheckout',
    });
    expect(hit).toMatchObject({ tool: 'universalAnalytics', name: 'Checkout / Pagar', trackingId: 'UA-12345-1', page: '/checkout' });
    expect(param(hit, 'event_label')).toBe('pix');
    expect(id(hit, 'client_id')).toBe('555.666');
  });

  it('batch legado: um hit por linha', () => {
    const hits = decodeAnalyticsHits({
      url: 'https://www.google-analytics.com/batch', method: 'POST',
      body: 'v=1&tid=UA-1-1&cid=1&t=pageview&dp=%2Fa\nv=1&tid=UA-1-1&cid=1&t=event&ec=Video&ea=play',
    });
    expect(hits.map((hit) => hit.name)).toEqual(['pageview', 'Video / play']);
  });

  it('carga do contêiner do GTM e do gtag.js', () => {
    expect(decodeAnalyticsHits({ url: 'https://www.googletagmanager.com/gtm.js?id=GTM-ABCD12&l=dataLayer' })[0])
      .toMatchObject({ tool: 'gtm', name: 'gtm.js', trackingId: 'GTM-ABCD12' });
    expect(decodeAnalyticsHits({ url: 'https://www.googletagmanager.com/gtag/js?id=G-XYZ' })[0]).toMatchObject({ name: 'gtag.js', trackingId: 'G-XYZ' });
  });
});

describe('analytics: Meta Pixel, Segment, TikTok, LinkedIn, Mixpanel, Amplitude', () => {
  it('Meta Pixel no GET (imagem) e no POST (formulário): cd[] no evento, ud[] e fbp nos ids', () => {
    const [get] = decodeAnalyticsHits({ url: 'https://www.facebook.com/tr/?id=999&ev=AddToCart&dl=https%3A%2F%2Floja.com%2Fp&cd[value]=10&cd[currency]=BRL' });
    expect(get).toMatchObject({ tool: 'metaPixel', name: 'AddToCart', trackingId: '999', page: 'https://loja.com/p' });
    expect(param(get, 'value')).toBe('10');
    const [post] = decodeAnalyticsHits({ url: 'https://www.facebook.com/tr/', method: 'POST', body: fixture('meta-pixel-post.txt') });
    expect(post).toMatchObject({ name: 'Purchase', trackingId: '1234567890123456', page: 'https://loja.exemplo.com/checkout/sucesso' });
    expect(param(post, 'content_ids')).toBe('["SKU-1"]');
    expect(id(post, 'em')).toMatch(/^f1904cc1/);
    expect(id(post, 'fbp')).toBe('fb.1.1764935000000.1234567890');
    expect(param(post, 'referrer')).toBe('https://loja.exemplo.com/checkout');
  });

  it('Segment batch: track e identify, writeKey, página do contexto e ids', () => {
    const hits = decodeAnalyticsHits({ url: 'https://api.segment.io/v1/batch', method: 'POST', body: fixture('segment-batch.json') });
    expect(hits.map((hit) => hit.name)).toEqual(['Order Completed', 'identify']);
    expect(hits[0]).toMatchObject({ trackingId: 'abc123writekey', page: 'https://loja.exemplo.com/checkout/sucesso' });
    expect(param(hits[0], 'total')).toBe('27.5');
    expect(param(hits[0], 'page_title')).toBe('Pedido confirmado');
    expect(id(hits[0], 'anonymousId')).toBe('507f191e810c19729de860ea');
    expect(hits[1].params.find((p) => p.name === 'plan')).toMatchObject({ group: 'user' });
  });

  it('Segment curto (/v1/p): tipo pelo caminho', () => {
    const [hit] = decodeAnalyticsHits({ url: 'https://api.segment.io/v1/p', body: JSON.stringify({ name: 'Home', properties: { url: 'https://a.com/' }, anonymousId: 'x' }) });
    expect(hit).toMatchObject({ name: 'page: Home', page: 'https://a.com/' });
  });

  it('TikTok, LinkedIn, Mixpanel e Amplitude', () => {
    const [tiktok] = decodeAnalyticsHits({ url: 'https://analytics.tiktok.com/api/v2/pixel', body: fixture('tiktok-pixel.json') });
    expect(tiktok).toMatchObject({ tool: 'tiktok', name: 'CompletePayment', trackingId: 'CABCDEF1234567890' });
    expect(id(tiktok, 'anonymous_id')).toBe('anon-123');

    const [linkedin] = decodeAnalyticsHits({ url: 'https://px.ads.linkedin.com/collect?pid=123&conversionId=456&fmt=gif&url=https%3A%2F%2Fa.com%2F' });
    expect(linkedin).toMatchObject({ tool: 'linkedin', name: 'conversion 456', trackingId: '123', page: 'https://a.com/' });

    const data = fixture('mixpanel-track.json').trim();
    const [mixpanelForm] = decodeAnalyticsHits({ url: 'https://api-js.mixpanel.com/track/?verbose=1', body: `data=${encodeURIComponent(data)}` });
    expect(mixpanelForm).toMatchObject({ tool: 'mixpanel', name: 'Signed Up', trackingId: 'mp-token-123', page: 'https://app.exemplo.com/cadastro' });
    expect(param(mixpanelForm, 'plan')).toBe('free');
    expect(id(mixpanelForm, 'distinct_id')).toBe('ana-42');
    const [mixpanelBase64] = decodeAnalyticsHits({ url: `https://api-js.mixpanel.com/track/?data=${encodeURIComponent(btoa(data))}` });
    expect(mixpanelBase64.name).toBe('Signed Up');

    const amplitude = decodeAnalyticsHits({ url: 'https://api2.amplitude.com/2/httpapi', body: fixture('amplitude-httpapi.json') });
    expect(amplitude.map((hit) => hit.name)).toEqual(['[Amplitude] Page Viewed', 'Add To Cart']);
    expect(amplitude[0].page).toBe('https://loja.exemplo.com/produtos');
    expect(id(amplitude[0], 'user_id')).toBe('user-42');
  });

  it('body quebrado não derruba: lista vazia', () => {
    expect(decodeAnalyticsHits({ url: 'https://api.segment.io/v1/t', body: '{quebrado' })).toEqual([]);
    expect(decodeAnalyticsHits({ url: 'https://api2.amplitude.com/2/httpapi', body: 'x' })).toEqual([]);
  });
});

describe('analytics: falha e Máscara LGPD', () => {
  it('falha = sem resposta ou status fora de 2xx', () => {
    expect(isAnalyticsHitFailed({ response: { status: 204 } })).toBe(false);
    expect(isAnalyticsHitFailed({ response: { status: 400 } })).toBe(true);
    expect(isAnalyticsHitFailed({ error: 'net::ERR_BLOCKED_BY_CLIENT' })).toBe(true);
  });

  it('ids e campos pessoais viram ••••••; CPF na página é mascarado', () => {
    const [hit] = decodeAnalyticsHits({ url: GA4_URL });
    const masked = maskAnalyticsHit(hit);
    expect(masked.ids.every((item) => item.value === REDACTED_VALUE)).toBe(true);
    expect(masked.page).not.toContain('12345678909');
    const [segment] = decodeAnalyticsHits({ url: 'https://api.segment.io/v1/batch', body: fixture('segment-batch.json') });
    expect(param(maskAnalyticsHit(segment), 'email')).toBe(REDACTED_VALUE);
    expect(param(maskAnalyticsHit(segment), 'total')).toBe('27.5');
  });
});

// ───────────────────────────── JWT ─────────────────────────────

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const makeJwt = (payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }) =>
  `${encodeBase64UrlText(JSON.stringify(header))}.${encodeBase64UrlText(JSON.stringify(payload))}.c2lnbmF0dXJhLW9yaWdpbmFs`;
const PAYLOAD = {
  sub: '42', email: 'ana@exemplo.com', name: 'Ana Souza', cpf: '123.456.789-09', role: 'user', scope: 'read:orders write:cart',
  realm_access: { roles: ['cliente', 'beta'] }, iat: NOW / 1000 - 600, nbf: NOW / 1000 - 600, exp: NOW / 1000 + 3000,
};
const TOKEN = makeJwt(PAYLOAD);

function makeExchange(partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'x1', tabId: 7, source: 'page', resourceType: 'fetch', startedAt: NOW,
    request: { url: 'https://api.exemplo.com/orders?page=2', method: 'GET', headers: [], hasBody: false },
    response: { status: 200, statusText: 'OK', headers: [], mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false },
    ...partial,
  };
}

describe('JWT: decodificar e achar', () => {
  it('decodifica header, payload e assinatura (acentos em UTF-8)', () => {
    const decoded = decodeJwt(makeJwt({ name: 'João Ação' }));
    expect(decoded?.header.alg).toBe('HS256');
    expect(decoded?.payload.name).toBe('João Ação');
    expect(decoded?.signature).toBe('c2lnbmF0dXJhLW9yaWdpbmFs');
    expect(decodeJwt('abc.def')).toBeUndefined();
    expect(decodeJwt('eyJhbGciOi.eyJzdWIi.x')).toBeUndefined();
  });

  it('acha no Authorization, em cookie, em header da volta e nos bodies', () => {
    const exchange = makeExchange({
      request: {
        url: 'https://api.exemplo.com/orders', method: 'POST', hasBody: true,
        headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }, { name: 'Cookie', value: `tema=escuro; access_token=${TOKEN}` }],
      },
      response: {
        status: 200, statusText: 'OK', headers: [{ name: 'X-Refresh-Token', value: TOKEN }], mimeType: 'application/json',
        hasBody: true, isBinary: false, bodyTruncated: false,
      },
    });
    const found = findJwtsInExchange(exchange, { id: 'x1', requestBody: `{"token":"${TOKEN}"}`, responseBody: `{"access_token":"${TOKEN}"}` });
    expect(found.map((item) => item.location)).toEqual([
      { kind: 'requestHeader', name: 'Authorization' },
      { kind: 'cookie', name: 'access_token' },
      { kind: 'responseHeader', name: 'X-Refresh-Token' },
      { kind: 'requestBody' },
      { kind: 'responseBody' },
    ]);
    expect(found[0].originalValue).toBe(`Bearer ${TOKEN}`);
    expect(found.filter((item) => isJwtLocationReplaceable(item.location))).toHaveLength(2);
  });

  it('sem JWT: lista vazia', () => {
    expect(findJwtsInExchange(makeExchange({ request: { url: 'https://a.com', method: 'GET', hasBody: false, headers: [{ name: 'Authorization', value: 'Basic YTpi' }] } }))).toEqual([]);
  });
});

describe('JWT: datas, papéis e duração', () => {
  it('exp/iat/nbf em ms, vencido ou não', () => {
    const times = getJwtTimes(PAYLOAD, NOW);
    expect(times.claims.map((claim) => claim.claim)).toEqual(['exp', 'iat', 'nbf']);
    expect(times.claims[0].deltaMs).toBe(3000 * 1000);
    expect(times.isExpired).toBe(false);
    expect(getJwtTimes({ exp: NOW / 1000 - 1 }, NOW).isExpired).toBe(true);
    expect(getJwtTimes({ nbf: NOW / 1000 + 60 }, NOW).isNotYetValid).toBe(true);
  });

  it('papéis e escopos dos claims comuns', () => {
    expect(getJwtRoles(PAYLOAD)).toEqual([
      { claim: 'role', values: ['user'] },
      { claim: 'scope', values: ['read:orders', 'write:cart'] },
      { claim: 'realm_access.roles', values: ['cliente', 'beta'] },
    ]);
  });

  it('duração curta', () => {
    expect(formatJwtDuration(45_000)).toBe('45 s');
    expect(formatJwtDuration(-50 * 60_000)).toBe('50 min');
    expect(formatJwtDuration(3 * 3600_000 + 5 * 60_000)).toBe('3 h 5 min');
    expect(formatJwtDuration(50 * 3600_000)).toBe('2 d 2 h');
  });
});

describe('JWT: variações e regra', () => {
  const decoded = decodeJwt(TOKEN)!;

  it('vencido: exp 1 h atrás, iat/nbf recuados, assinatura original', () => {
    const expired = decodeJwt(buildExpiredJwt(decoded, NOW))!;
    expect(expired.payload.exp).toBe(NOW / 1000 - 3600);
    expect(expired.payload.iat).toBe(NOW / 1000 - 7200);
    expect(getJwtTimes(expired.payload, NOW).isExpired).toBe(true);
    expect(expired.signature).toBe(decoded.signature);
    expect(expired.payload.email).toBe('ana@exemplo.com');
  });

  it('outro papel: troca, acrescenta e apaga (null) claims', () => {
    const changed = decodeJwt(buildJwtWithClaims(decoded, { role: 'admin', tenant: 'b', cpf: null }))!;
    expect(changed.payload).toMatchObject({ role: 'admin', tenant: 'b', sub: '42' });
    expect('cpf' in changed.payload).toBe(false);
  });

  it('sem assinatura: alg none e terceira parte vazia', () => {
    const unsigned = buildUnsignedJwt(decoded);
    expect(unsigned.endsWith('.')).toBe(true);
    expect(decodeJwt(unsigned)?.header).toEqual({ alg: 'none', typ: 'JWT' });
  });

  it('texto do "outro claim": JSON ou claim=valor', () => {
    expect(parseJwtClaimChanges('{"role":"admin"}')).toEqual({ role: 'admin' });
    expect(parseJwtClaimChanges('role=admin, admin=true')).toEqual({ role: 'admin', admin: true });
    expect(parseJwtClaimChanges('roles=["a","b"]')).toEqual({ roles: ['a', 'b'] });
    expect(parseJwtClaimChanges('sem igual')).toBeUndefined();
    expect(parseJwtClaimChanges('')).toBeUndefined();
  });

  it('regra que troca o Authorization (modify, mesma URL sem query e método)', () => {
    const exchange = makeExchange({ request: { url: 'https://api.exemplo.com/orders?page=2', method: 'GET', hasBody: false, headers: [{ name: 'authorization', value: `Bearer ${TOKEN}` }] } });
    const [found] = findJwtsInExchange(exchange);
    const variant = buildExpiredJwt(found.decoded, NOW);
    const partial = buildJwtVariantRulePartial(exchange, found, variant, { scope: { type: 'global' }, ruleName: 'JWT vencido' })!;
    expect(partial).toMatchObject({
      name: 'JWT vencido', mode: 'modify', engine: 'page',
      match: { url: 'https://api.exemplo.com/orders', matchType: 'contains', methods: ['GET'] },
      response: { headers: [], body: { type: 'none' } },
    });
    expect(partial.request?.headers).toEqual([{ op: 'set', name: 'authorization', value: `Bearer ${variant}` }]);
    expect(partial.request?.cookies).toBeUndefined();
  });

  it('regra que troca o cookie; body não vira regra', () => {
    const exchange = makeExchange({ source: 'cdp', resourceType: 'xhr', request: { url: 'https://api.exemplo.com/me', method: 'GET', hasBody: false, headers: [{ name: 'Cookie', value: `jwt=${TOKEN}` }] } });
    const [found] = findJwtsInExchange(exchange);
    const partial = buildJwtVariantRulePartial(exchange, found, 'novo', { scope: { type: 'global' }, ruleName: 'x' })!;
    expect(partial.engine).toBe('cdp');
    expect(partial.request?.cookies).toEqual([{ op: 'set', name: 'jwt', value: 'novo' }]);
    expect(partial.request?.headers).toEqual([]);
    const bodyExchange = makeExchange();
    const [inBody] = findJwtsInExchange(bodyExchange, { id: 'x1', responseBody: TOKEN });
    expect(buildJwtVariantRulePartial(bodyExchange, inBody, 'novo', { scope: { type: 'global' }, ruleName: 'x' })).toBeUndefined();
  });

  it('Máscara LGPD no payload: claims pessoais somem, papéis e datas ficam', () => {
    const masked = maskJwtPayload(PAYLOAD);
    expect(masked).toMatchObject({ sub: REDACTED_VALUE, email: REDACTED_VALUE, name: REDACTED_VALUE, cpf: REDACTED_VALUE, role: 'user', exp: PAYLOAD.exp });
    expect(masked.realm_access).toEqual({ roles: ['cliente', 'beta'] });
  });
});
