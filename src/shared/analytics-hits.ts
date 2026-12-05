/**
 * Inspetor de analytics da Escuta: reconhece os disparos das ferramentas de analytics pela URL
 * e decodifica o evento (nome, parâmetros, página e ids) da query e do body. Só lê o tráfego já
 * gravado: nada roda por requisição na página.
 *
 * Formatos (docs oficiais):
 * - GA4 (gtag/GTM): `/g/collect` com `en` (evento), `ep.*`/`epn.*` (parâmetros texto/número),
 *   `up.*`/`upn.*` (propriedades do usuário); vários eventos no body, um por linha, com os
 *   parâmetros comuns na URL. Measurement Protocol: `/mp/collect` com JSON `{ client_id, events }`.
 * - Universal Analytics (legado): `/collect`, `/r/collect`, `/j/collect` e `/batch` com `v=1`, `t`
 *   (tipo), `ec`/`ea`/`el`/`ev` (evento), `tid` `UA-…`.
 * - Google Tag Manager: carga do contêiner `gtm.js?id=GTM-…` e da tag `gtag/js?id=G-…`.
 * - Meta Pixel: `facebook.com/tr` com `id`, `ev`, `cd[…]` (dados do evento), `ud[…]` (dados do usuário, em hash).
 * - Segment: `api.segment.io/v1/{t,p,i,g,a,s,batch}` (ou o nome inteiro) com JSON.
 * - TikTok: `analytics.tiktok.com/api/v2/pixel[/act|/batch]` com JSON.
 * - LinkedIn Insight: `px.ads.linkedin.com/collect` (`pid`, `conversionId`).
 * - Mixpanel: `/track`, `/engage`, `/groups` com `data` (JSON, às vezes base64) na query ou no body.
 * - Amplitude: `/2/httpapi` e `/batch` com JSON `{ events }`; legado com `e=` no formulário.
 */
import { REDACTED_VALUE, maskSensitiveText, maskSensitiveUrl } from './sensitive-data';

export type AnalyticsToolId =
  | 'ga4' | 'universalAnalytics' | 'gtm' | 'metaPixel' | 'segment' | 'tiktok' | 'linkedin' | 'mixpanel' | 'amplitude';

export const ANALYTICS_TOOL_NAMES: Record<AnalyticsToolId, string> = {
  ga4: 'GA4',
  universalAnalytics: 'Universal Analytics',
  gtm: 'Google Tag Manager',
  metaPixel: 'Meta Pixel',
  segment: 'Segment',
  tiktok: 'TikTok Pixel',
  linkedin: 'LinkedIn Insight',
  mixpanel: 'Mixpanel',
  amplitude: 'Amplitude',
};

/** Grupo do parâmetro: do evento, do usuário (propriedades) ou do contexto (página, tela, idioma…). */
export type AnalyticsParamGroup = 'event' | 'user' | 'context';

export interface AnalyticsParam {
  /** Nome legível (`page_title`), com a chave crua do protocolo quando difere (`dt`). */
  name: string;
  key: string;
  value: string;
  group: AnalyticsParamGroup;
}

/** Um evento decodificado (um disparo pode trazer vários: batch do GA4, do Segment…). */
export interface AnalyticsHit {
  tool: AnalyticsToolId;
  name: string;
  /** Id da propriedade/pixel/contêiner (G-…, UA-…, GTM-…, id do pixel). Não é dado pessoal. */
  trackingId?: string;
  page?: string;
  params: AnalyticsParam[];
  /** Ids do visitante (client_id, user_id, anonymousId…): dado pessoal, mascarado com a Máscara LGPD. */
  ids: AnalyticsParam[];
}

export interface AnalyticsRequest {
  url: string;
  method?: string;
  body?: string;
}

interface ToolMatcher {
  tool: AnalyticsToolId;
  matches: (url: URL) => boolean;
}

const isHost = (url: URL, ...hosts: string[]) => hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));

/** Ordem importa: GA4 antes do Universal Analytics (os dois em google-analytics.com). */
const TOOL_MATCHERS: ToolMatcher[] = [
  // GA4 também aparece em domínio próprio (GTM do lado do servidor): basta o caminho /g/collect.
  { tool: 'ga4', matches: (url) => /\/g\/collect$/.test(url.pathname)
    || (isHost(url, 'google-analytics.com', 'analytics.google.com') && /\/mp\/collect$/.test(url.pathname)) },
  { tool: 'universalAnalytics', matches: (url) => isHost(url, 'google-analytics.com')
    && /^\/(?:r\/|j\/)?collect$|^\/batch$/.test(url.pathname) },
  { tool: 'gtm', matches: (url) => isHost(url, 'googletagmanager.com') && /^\/(?:gtm\.js|gtag\/js)$/.test(url.pathname) },
  { tool: 'metaPixel', matches: (url) => isHost(url, 'facebook.com', 'facebook.net') && /^\/tr\/?$/.test(url.pathname) },
  { tool: 'segment', matches: (url) => isHost(url, 'segment.io', 'segment.com') && /^\/v1\/[a-z]+$/.test(url.pathname) },
  { tool: 'tiktok', matches: (url) => isHost(url, 'tiktok.com') && /^\/api\/v2\/pixel(?:\/act|\/batch|\/track)?\/?$/.test(url.pathname) },
  { tool: 'linkedin', matches: (url) => isHost(url, 'linkedin.com') && /^\/(?:collect|attribution_trigger)\/?$/.test(url.pathname) && url.hostname.startsWith('px.') },
  { tool: 'mixpanel', matches: (url) => isHost(url, 'mixpanel.com') && /^\/(?:track|engage|groups|import)\/?$/.test(url.pathname) },
  { tool: 'amplitude', matches: (url) => isHost(url, 'amplitude.com') && /^\/(?:2\/httpapi|batch)?\/?$/.test(url.pathname) && url.hostname.startsWith('api') },
];

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** Ferramenta de analytics da URL; undefined = não é disparo de analytics conhecido. */
export function getAnalyticsToolId(url: string): AnalyticsToolId | undefined {
  // Atalho barato: a lista da Escuta chama isto para cada requisição.
  if (!/collect|googletagmanager|facebook|segment|tiktok|linkedin|mixpanel|amplitude|google-analytics|batch/i.test(url)) return undefined;
  const parsed = parseUrl(url);
  return parsed ? TOOL_MATCHERS.find((matcher) => matcher.matches(parsed))?.tool : undefined;
}

export function isAnalyticsUrl(url: string): boolean {
  return getAnalyticsToolId(url) !== undefined;
}

// ───────────────────────────── utilitários ─────────────────────────────

function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function getText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : undefined;
}

/** Objeto → parâmetros (`properties.price`), um nível: objetos aninhados viram JSON. */
function convertObjectToParams(object: unknown, group: AnalyticsParamGroup, prefix = ''): AnalyticsParam[] {
  if (!isRecord(object)) return [];
  return Object.entries(object).map(([key, value]) => ({ name: `${prefix}${key}`, key: `${prefix}${key}`, value: stringifyValue(value), group }));
}

function toIdParams(entries: Array<[string, unknown]>): AnalyticsParam[] {
  return entries.flatMap(([name, value]) => {
    const text = getText(value);
    return text ? [{ name, key: name, value: text, group: 'user' as const }] : [];
  });
}

/** Body de formulário (`a=1&b=2`) ou de linhas do GA4; texto que não parece formulário → vazio. */
function parseFormBody(body: string | undefined): URLSearchParams | undefined {
  if (!body || !/^[^{[\s][^\s]*=/.test(body.trim())) return undefined;
  try {
    return new URLSearchParams(body.trim());
  } catch {
    return undefined;
  }
}

/** base64 (comum ou de URL) → texto; undefined se não for. */
function decodeBase64Text(text: string): string | undefined {
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

// ───────────────────────────── GA4 ─────────────────────────────

/** Chaves do protocolo do GA4/UA com nome legível (as que não estão aqui aparecem como vieram). */
const GOOGLE_PARAM_NAMES: Record<string, string> = {
  v: 'protocol_version', tid: 'measurement_id', gtm: 'gtm_hash', dl: 'page_location', dr: 'page_referrer', dt: 'page_title',
  dp: 'page_path', dh: 'page_hostname', ul: 'language', sr: 'screen_resolution', vp: 'viewport_size', de: 'document_encoding',
  cid: 'client_id', uid: 'user_id', sid: 'session_id', sct: 'session_count', seg: 'session_engaged', _et: 'engagement_time_msec',
  _ss: 'session_start', _fv: 'first_visit', _nsi: 'new_session_id', _s: 'hit_sequence', _p: 'page_load_id', cu: 'currency',
  en: 'event_name', t: 'hit_type', ec: 'event_category', ea: 'event_action', el: 'event_label', ev: 'event_value',
  _dbg: 'debug_mode', dbg: 'debug_mode', ir: 'is_reporting', npa: 'non_personalized_ads', gcs: 'consent_state', gcd: 'consent_default',
  _ee: 'enhanced_measurement', frm: 'is_frame', tfd: 'time_to_first_dispatch', je: 'java_enabled', sd: 'screen_colors',
};
/** Ids do visitante no GA4/UA (dado pessoal). */
const GOOGLE_ID_KEYS = new Set(['cid', 'uid', '_gid', 'sid']);
/** Contexto da página (não vai na lista de parâmetros do evento). */
const GOOGLE_CONTEXT_KEYS = new Set(['v', 'tid', 'gtm', 'dl', 'dr', 'dt', 'dp', 'dh', 'ul', 'sr', 'vp', 'de', 'sd', 'je', '_p', '_s', 'sct', 'seg', 'gcs', 'gcd', 'npa', 'frm', 'tfd', '_dbg', 'dbg', 'ir', '_ee', '_nsi']);

function convertGoogleParams(params: URLSearchParams, skipKeys: Set<string>): { params: AnalyticsParam[]; ids: AnalyticsParam[] } {
  const result: AnalyticsParam[] = [];
  const ids: AnalyticsParam[] = [];
  params.forEach((value, key) => {
    if (skipKeys.has(key)) return;
    const prefixed = /^(epn?|upn?)\.(.+)$/.exec(key);
    if (prefixed) {
      result.push({ name: prefixed[2], key, value, group: prefixed[1].startsWith('u') ? 'user' : 'event' });
      return;
    }
    const name = GOOGLE_PARAM_NAMES[key] ?? key;
    if (GOOGLE_ID_KEYS.has(key)) ids.push({ name, key, value, group: 'user' });
    else result.push({ name, key, value, group: GOOGLE_CONTEXT_KEYS.has(key) ? 'context' : 'event' });
  });
  return { params: result, ids };
}

function getGooglePage(params: URLSearchParams): string | undefined {
  return params.get('dl') || params.get('dp') || undefined;
}

/** Linhas do body do GA4 (cada uma é um evento) junto dos parâmetros comuns da URL. */
function decodeGa4Collect(url: URL, body: string | undefined): AnalyticsHit[] {
  const shared = url.searchParams;
  const lines = (body ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => /(?:^|&)en=/.test(line));
  const eventParamsList = lines.length ? lines.map((line) => new URLSearchParams(line)) : [new URLSearchParams()];
  return eventParamsList.map((eventParams) => {
    const merged = new URLSearchParams(shared);
    eventParams.forEach((value, key) => merged.set(key, value));
    const { params, ids } = convertGoogleParams(merged, new Set(['en']));
    return {
      tool: 'ga4', name: merged.get('en') || 'page_view', trackingId: merged.get('tid') ?? undefined, page: getGooglePage(merged), params, ids,
    };
  });
}

/** Measurement Protocol do GA4: JSON com `client_id`, `user_id` e `events[]`. */
function decodeGa4MeasurementProtocol(url: URL, body: string | undefined): AnalyticsHit[] {
  const data = parseJson(body);
  if (!isRecord(data) || !Array.isArray(data.events)) return [];
  const ids = toIdParams([['client_id', data.client_id], ['user_id', data.user_id]]);
  const userProperties = convertObjectToParams(data.user_properties, 'user');
  return data.events.filter(isRecord).map((event) => {
    const params = convertObjectToParams(event.params, 'event');
    const page = params.find((param) => param.key === 'page_location')?.value;
    return {
      tool: 'ga4', name: getText(event.name) ?? '?', trackingId: url.searchParams.get('measurement_id') ?? undefined, page,
      params: [...params, ...userProperties], ids,
    };
  });
}

// ───────────────────────────── Universal Analytics ─────────────────────────────

function decodeUniversalAnalyticsHit(params: URLSearchParams): AnalyticsHit {
  const type = params.get('t') || 'pageview';
  const name = type === 'event'
    ? [params.get('ec'), params.get('ea')].filter(Boolean).join(' / ') || 'event'
    : type;
  const decoded = convertGoogleParams(params, new Set(['t']));
  return { tool: 'universalAnalytics', name, trackingId: params.get('tid') ?? undefined, page: getGooglePage(params), ...decoded };
}

function decodeUniversalAnalytics(url: URL, body: string | undefined): AnalyticsHit[] {
  // POST /collect leva o hit no body; /batch leva vários, um por linha.
  const lines = (body ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => /(?:^|&)v=1(?:&|$)/.test(line) || /(?:^|&)t=/.test(line));
  if (lines.length) return lines.map((line) => decodeUniversalAnalyticsHit(new URLSearchParams(line)));
  return [decodeUniversalAnalyticsHit(url.searchParams)];
}

// ───────────────────────────── Google Tag Manager ─────────────────────────────

function decodeGtm(url: URL): AnalyticsHit[] {
  const isGtag = url.pathname.startsWith('/gtag');
  const params: AnalyticsParam[] = [];
  url.searchParams.forEach((value, key) => {
    if (key !== 'id') params.push({ name: key === 'l' ? 'data_layer' : key, key, value, group: 'context' });
  });
  return [{
    tool: 'gtm', name: isGtag ? 'gtag.js' : 'gtm.js', trackingId: url.searchParams.get('id') ?? undefined, params, ids: [],
  }];
}

// ───────────────────────────── Meta Pixel ─────────────────────────────

const META_PARAM_NAMES: Record<string, string> = {
  dl: 'page_location', rl: 'referrer', if: 'in_iframe', ts: 'timestamp', sw: 'screen_width', sh: 'screen_height', v: 'version',
  r: 'release', ec: 'event_count', o: 'options', it: 'init_time', coo: 'cookies_off', rqm: 'request_method', eid: 'event_id',
};
const META_CONTEXT_KEYS = new Set(['dl', 'rl', 'if', 'ts', 'sw', 'sh', 'v', 'r', 'ec', 'o', 'it', 'coo', 'rqm', 'a', 'cdl', 'pmd[title]', 'plt', 'ler', 'expv2[0]']);
const META_ID_KEYS = new Set(['fbp', 'fbc', 'external_id']);

function decodeMetaPixel(url: URL, body: string | undefined): AnalyticsHit[] {
  const params = new URLSearchParams(url.searchParams);
  parseFormBody(body)?.forEach((value, key) => params.set(key, value));
  const result: AnalyticsParam[] = [];
  const ids: AnalyticsParam[] = [];
  params.forEach((value, key) => {
    if (key === 'id' || key === 'ev') return;
    const customData = /^cd\[(.+)\]$/.exec(key);
    const userData = /^ud\[(.+)\]$/.exec(key);
    if (customData) result.push({ name: customData[1], key, value, group: 'event' });
    // ud[em], ud[ph]…: e-mail, telefone e afins (o pixel manda em hash SHA-256, mas continua sendo dado pessoal).
    else if (userData) ids.push({ name: userData[1], key, value, group: 'user' });
    else if (META_ID_KEYS.has(key)) ids.push({ name: key, key, value, group: 'user' });
    else result.push({ name: META_PARAM_NAMES[key] ?? key, key, value, group: META_CONTEXT_KEYS.has(key) ? 'context' : 'event' });
  });
  return [{ tool: 'metaPixel', name: params.get('ev') || 'PageView', trackingId: params.get('id') ?? undefined, page: params.get('dl') ?? undefined, params: result, ids }];
}

// ───────────────────────────── Segment ─────────────────────────────

const SEGMENT_TYPES: Record<string, string> = {
  t: 'track', p: 'page', i: 'identify', g: 'group', a: 'alias', s: 'screen', track: 'track', page: 'page', identify: 'identify',
  group: 'group', alias: 'alias', screen: 'screen',
};

function decodeSegmentMessage(message: Record<string, unknown>, fallbackType: string | undefined): AnalyticsHit {
  const type = getText(message.type) ?? fallbackType ?? 'track';
  const context = isRecord(message.context) ? message.context : {};
  const page = isRecord(context.page) ? context.page : {};
  const name = type === 'track' ? getText(message.event) ?? 'track'
    : type === 'page' || type === 'screen' ? `${type}${getText(message.name) ? `: ${getText(message.name)}` : ''}`
      : type;
  const properties = convertObjectToParams(message.properties, 'event');
  const traits = convertObjectToParams(message.traits, 'user');
  const contextParams: AnalyticsParam[] = [];
  for (const key of ['title', 'path', 'referrer']) {
    const value = getText(page[key]);
    if (value) contextParams.push({ name: `page_${key}`, key: `context.page.${key}`, value, group: 'context' });
  }
  return {
    tool: 'segment', name, trackingId: getText(message.writeKey),
    page: getText(page.url) ?? getText((message.properties as Record<string, unknown> | undefined)?.url),
    params: [...properties, ...traits, ...contextParams],
    ids: toIdParams([['userId', message.userId], ['anonymousId', message.anonymousId], ['groupId', message.groupId], ['previousId', message.previousId]]),
  };
}

function decodeSegment(url: URL, body: string | undefined): AnalyticsHit[] {
  const data = parseJson(body);
  if (!isRecord(data)) return [];
  const pathType = url.pathname.split('/').pop() ?? '';
  if (Array.isArray(data.batch)) {
    return data.batch.filter(isRecord).map((message) => decodeSegmentMessage({ writeKey: data.writeKey, ...message }, undefined));
  }
  return [decodeSegmentMessage(data, SEGMENT_TYPES[pathType])];
}

// ───────────────────────────── TikTok ─────────────────────────────

function decodeTikTokEvent(event: Record<string, unknown>, shared: Record<string, unknown>): AnalyticsHit {
  const context = isRecord(event.context) ? event.context : isRecord(shared.context) ? shared.context : {};
  const page = isRecord(context.page) ? context.page : {};
  const pixel = isRecord(context.pixel) ? context.pixel : {};
  const user = isRecord(context.user) ? context.user : {};
  return {
    tool: 'tiktok', name: getText(event.event) ?? 'Pageview', trackingId: getText(pixel.code) ?? getText(event.pixel_code),
    page: getText(page.url), params: convertObjectToParams(event.properties, 'event'),
    ids: toIdParams([['anonymous_id', user.anonymous_id], ['external_id', user.external_id], ['email', user.email], ['phone_number', user.phone_number], ['ttp', user.ttp]]),
  };
}

function decodeTikTok(body: string | undefined): AnalyticsHit[] {
  const data = parseJson(body);
  if (!isRecord(data)) return [];
  if (Array.isArray(data.batch)) return data.batch.filter(isRecord).map((event) => decodeTikTokEvent(event, data));
  return [decodeTikTokEvent(data, data)];
}

// ───────────────────────────── LinkedIn ─────────────────────────────

function decodeLinkedIn(url: URL): AnalyticsHit[] {
  const params = url.searchParams;
  const conversionId = params.get('conversionId');
  const result: AnalyticsParam[] = [];
  params.forEach((value, key) => {
    if (!['pid', 'url', 'conversionId'].includes(key)) result.push({ name: key, key, value, group: 'context' });
  });
  return [{
    tool: 'linkedin', name: conversionId ? `conversion ${conversionId}` : 'page_view', trackingId: params.get('pid') ?? undefined,
    page: params.get('url') ?? undefined, params: result, ids: [],
  }];
}

// ───────────────────────────── Mixpanel ─────────────────────────────

/** `data` do Mixpanel: JSON direto, codificado na URL ou em base64; objeto ou lista. */
function readMixpanelData(text: string | undefined): Record<string, unknown>[] {
  if (!text) return [];
  const data = parseJson(text) ?? parseJson(decodeBase64Text(text));
  if (Array.isArray(data)) return data.filter(isRecord);
  return isRecord(data) ? [data] : [];
}

function decodeMixpanel(url: URL, body: string | undefined): AnalyticsHit[] {
  const isPeople = url.pathname.startsWith('/engage') || url.pathname.startsWith('/groups');
  const records = [
    ...readMixpanelData(url.searchParams.get('data') ?? undefined),
    ...readMixpanelData(parseFormBody(body)?.get('data') ?? undefined),
    ...(body?.trim().startsWith('[') || body?.trim().startsWith('{') ? readMixpanelData(body.trim()) : []),
  ];
  return records.map((record) => {
    const properties = isRecord(record.properties) ? record.properties : {};
    const operation = Object.keys(record).find((key) => key.startsWith('$set') || key.startsWith('$add') || key.startsWith('$union'));
    const params = isPeople
      ? convertObjectToParams(operation ? record[operation] : {}, 'user')
      : convertObjectToParams(Object.fromEntries(Object.entries(properties).filter(([key]) => !['token', 'distinct_id', '$device_id', '$user_id', '$current_url'].includes(key))), 'event');
    return {
      tool: 'mixpanel', name: isPeople ? `people ${operation ?? 'update'}` : getText(record.event) ?? 'track',
      trackingId: getText(properties.token) ?? getText(record.$token), page: getText(properties.$current_url), params,
      ids: toIdParams([['distinct_id', properties.distinct_id ?? record.$distinct_id], ['$device_id', properties.$device_id], ['$user_id', properties.$user_id]]),
    };
  });
}

// ───────────────────────────── Amplitude ─────────────────────────────

function decodeAmplitude(body: string | undefined): AnalyticsHit[] {
  const data = parseJson(body);
  let apiKey: string | undefined;
  let events: unknown[] = [];
  if (isRecord(data) && Array.isArray(data.events)) {
    apiKey = getText(data.api_key);
    events = data.events;
  } else {
    // Legado: formulário com `e` (lista JSON) e `client` (chave).
    const form = parseFormBody(body);
    const legacy = parseJson(form?.get('e') ?? undefined);
    apiKey = form?.get('client') ?? undefined;
    events = Array.isArray(legacy) ? legacy : [];
  }
  return events.filter(isRecord).map((event) => {
    const eventProperties = isRecord(event.event_properties) ? event.event_properties : {};
    return {
      tool: 'amplitude', name: getText(event.event_type) ?? '?', trackingId: apiKey,
      page: getText(eventProperties['[Amplitude] Page URL']) ?? getText(eventProperties.page_url),
      params: [...convertObjectToParams(eventProperties, 'event'), ...convertObjectToParams(event.user_properties, 'user')],
      ids: toIdParams([['user_id', event.user_id], ['device_id', event.device_id], ['session_id', event.session_id]]),
    };
  });
}

// ───────────────────────────── entrada ─────────────────────────────

/** Decodifica os eventos de um disparo de analytics; lista vazia se não for de uma ferramenta conhecida. */
export function decodeAnalyticsHits(request: AnalyticsRequest): AnalyticsHit[] {
  const tool = getAnalyticsToolId(request.url);
  const url = tool && parseUrl(request.url);
  if (!tool || !url) return [];
  try {
    switch (tool) {
      case 'ga4': return url.pathname.endsWith('/mp/collect') ? decodeGa4MeasurementProtocol(url, request.body) : decodeGa4Collect(url, request.body);
      case 'universalAnalytics': return decodeUniversalAnalytics(url, request.body);
      case 'gtm': return decodeGtm(url);
      case 'metaPixel': return decodeMetaPixel(url, request.body);
      case 'segment': return decodeSegment(url, request.body);
      case 'tiktok': return decodeTikTok(request.body);
      case 'linkedin': return decodeLinkedIn(url);
      case 'mixpanel': return decodeMixpanel(url, request.body);
      case 'amplitude': return decodeAmplitude(request.body);
    }
  } catch {
    return [];
  }
}

/** Disparo que falhou: sem resposta (erro de rede, bloqueador) ou status fora de 2xx. */
export function isAnalyticsHitFailed(exchange: { error?: string; response?: { status: number } }): boolean {
  if (exchange.error || !exchange.response) return true;
  return exchange.response.status < 200 || exchange.response.status >= 300;
}

/** Parâmetros que costumam levar dado pessoal mesmo fora da lista de ids (e-mail, telefone, CPF…). */
const PERSONAL_PARAM_PATTERN = /e-?mail|phone|telefone|celular|cpf|cnpj|^(?:user_?id|uid|name|nome|first_?name|last_?name|birth|address|endereco)$/i;

/**
 * Evento como a tela mostra com a Máscara LGPD ligada: ids do visitante e campos pessoais trocados
 * por ••••••, o resto passa pela máscara de texto (CPF, tokens) e a página pela de URL.
 */
export function maskAnalyticsHit(hit: AnalyticsHit): AnalyticsHit {
  return {
    ...hit,
    page: hit.page === undefined ? undefined : maskSensitiveUrl(hit.page),
    ids: hit.ids.map((id) => ({ ...id, value: REDACTED_VALUE })),
    params: hit.params.map((param) => ({
      ...param,
      value: PERSONAL_PARAM_PATTERN.test(param.name) ? REDACTED_VALUE : maskSensitiveText(param.value),
    })),
  };
}
