/**
 * Proxy por domínio (estilo SwitchyOmega): perfis de proxy, regras de roteamento em ordem,
 * regra padrão e lista de exceções (bypass). Vira um script PAC que o service worker entrega ao
 * `chrome.proxy.settings`.
 *
 * Segurança do PAC: nada digitado pelo usuário vira código. Host e porta são validados aqui, e
 * padrões, exceções e destinos entram no PAC como DADOS (um JSON numa variável); o código do PAC
 * é um texto fixo (`PAC_FUNCTIONS`). `evaluateProxyRoute` repete em TypeScript a mesma lógica,
 * para o teste "Para onde vai esta URL?" do painel (as páginas da extensão não podem fazer eval);
 * os testes conferem que os dois dão o mesmo resultado.
 */
import { t } from './i18n';

export type ProxyScheme = 'http' | 'https' | 'socks4' | 'socks5';
export const PROXY_SCHEMES: readonly ProxyScheme[] = ['http', 'https', 'socks4', 'socks5'];

export interface ProxyProfile {
  id: string;
  name: string;
  scheme: ProxyScheme;
  /** Host do servidor de proxy (nome, IPv4 ou IPv6 entre colchetes), em minúsculas. */
  host: string;
  port: number;
}

/** Usuário e senha de um perfil HTTP/HTTPS (chave própria no storage, por id do perfil). */
export interface ProxyCredentials {
  username: string;
  password: string;
}
export type ProxyCredentialsByProfile = Record<string, ProxyCredentials>;

/** Regra de roteamento: o primeiro padrão que casa decide. `profileId` null = DIRETO. */
export interface ProxyRoute {
  id: string;
  /** Host com curinga (`*.empresa.com.br`, `api.*.com`) ou URL com curinga (`http://intranet/*`). */
  pattern: string;
  profileId: string | null;
}

/**
 * - `off`: a extensão não mexe no proxy (limpa o que tinha posto);
 * - `rules`: regras de roteamento, depois a regra padrão;
 * - `fixed`: tudo pelo perfil `fixedProfileId` (menos as exceções).
 */
export type ProxyMode = 'off' | 'rules' | 'fixed';

export interface ProxyConfig {
  mode: ProxyMode;
  fixedProfileId?: string;
  profiles: ProxyProfile[];
  routes: ProxyRoute[];
  /** Destino quando nenhuma regra casa (null = DIRETO). */
  defaultProfileId: string | null;
  /** Sempre direto: hosts com curinga ou `<local>` (nome sem ponto, como `intranet`). */
  bypass: string[];
}

export const DEFAULT_PROXY_BYPASS: readonly string[] = ['localhost', '127.0.0.1', '::1', '<local>'];

export const DEFAULT_PROXY_CONFIG: ProxyConfig = {
  mode: 'off', profiles: [], routes: [], defaultProfileId: null, bypass: [...DEFAULT_PROXY_BYPASS],
};

export const PROXY_PROFILES_MAX = 50;
export const PROXY_ROUTES_MAX = 500;
export const PROXY_BYPASS_MAX = 200;

// ───────────────────────────── validação ─────────────────────────────

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_BODY = /^[0-9a-f:.]+$/;

function isIpv6Literal(text: string): boolean {
  if (!IPV6_BODY.test(text) || !text.includes(':')) return false;
  try {
    return new URL(`http://[${text}]/`).hostname.length > 2;
  } catch {
    return false;
  }
}

/** Host do servidor de proxy: nome (`proxy.empresa.com`), IPv4 ou IPv6 (com ou sem colchetes). */
export function isValidProxyHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (!value || value.length > 253) return false;
  if (value.startsWith('[') && value.endsWith(']')) return isIpv6Literal(value.slice(1, -1));
  if (IPV4.test(value) || isIpv6Literal(value)) return true;
  // Só números e pontos sem ser IPv4 válido (ex.: 256.1.1.1): o navegador recusaria.
  if (/^[\d.]+$/.test(value)) return false;
  return value.split('.').every((label) => HOST_LABEL.test(label));
}

export function isValidProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Host normalizado: minúsculas, IPv6 sempre entre colchetes. */
export function normalizeProxyHost(host: string): string {
  const value = host.trim().toLowerCase();
  if (!value.startsWith('[') && isIpv6Literal(value)) return `[${value}]`;
  return value;
}

/** Padrão de host com curinga: letras, números, `.`, `-`, `:` (IPv6), `*` e `?`. */
const HOST_PATTERN = /^[a-z0-9.*?:_\-[\]]+$/;
/** Padrão de URL com curinga: esquema + resto sem espaço, aspas nem barra invertida. */
const URL_PATTERN = /^[a-z*?][a-z0-9+.*?-]*:\/\/[^\s"'\\<>`]+$/i;

export function isUrlRoutePattern(pattern: string): boolean {
  return pattern.includes('://');
}

export function isValidRoutePattern(pattern: string): boolean {
  const value = pattern.trim();
  if (!value || value.length > 2048) return false;
  return isUrlRoutePattern(value) ? URL_PATTERN.test(value) : HOST_PATTERN.test(value.toLowerCase());
}

export function isValidBypassEntry(entry: string): boolean {
  const value = entry.trim();
  return value === '<local>' || (value.length <= 255 && HOST_PATTERN.test(value.toLowerCase()));
}

export function isProxySchemeWithCredentials(scheme: ProxyScheme): boolean {
  return scheme === 'http' || scheme === 'https';
}

/** Erros de um perfil (vazio = válido). */
export function getProxyProfileErrors(profile: ProxyProfile): string[] {
  const errors: string[] = [];
  const label = profile.name.trim() || profile.host || '?';
  if (!profile.name.trim()) errors.push(t('proxy.errorProfileName'));
  if (!PROXY_SCHEMES.includes(profile.scheme)) errors.push(t('proxy.errorProfileScheme', { name: label }));
  if (!isValidProxyHost(profile.host)) errors.push(t('proxy.errorProfileHost', { name: label }));
  if (!isValidProxyPort(profile.port)) errors.push(t('proxy.errorProfilePort', { name: label }));
  return errors;
}

/** Erros da configuração inteira (vazio = pode salvar). */
export function getProxyConfigErrors(config: ProxyConfig): string[] {
  const errors: string[] = [];
  const profileIds = new Set(config.profiles.map((profile) => profile.id));
  if (config.profiles.length > PROXY_PROFILES_MAX) errors.push(t('proxy.errorTooMany', { max: PROXY_PROFILES_MAX }));
  if (config.routes.length > PROXY_ROUTES_MAX) errors.push(t('proxy.errorTooMany', { max: PROXY_ROUTES_MAX }));
  if (config.bypass.length > PROXY_BYPASS_MAX) errors.push(t('proxy.errorTooMany', { max: PROXY_BYPASS_MAX }));
  for (const profile of config.profiles) errors.push(...getProxyProfileErrors(profile));
  config.routes.forEach((route, index) => {
    if (!isValidRoutePattern(route.pattern)) errors.push(t('proxy.errorRoutePattern', { index: index + 1 }));
    if (route.profileId !== null && !profileIds.has(route.profileId)) errors.push(t('proxy.errorRouteProfile', { index: index + 1 }));
  });
  for (const entry of config.bypass) {
    if (!isValidBypassEntry(entry)) errors.push(t('proxy.errorBypass', { entry }));
  }
  if (config.defaultProfileId !== null && !profileIds.has(config.defaultProfileId)) errors.push(t('proxy.errorDefaultProfile'));
  if (config.mode === 'fixed' && (!config.fixedProfileId || !profileIds.has(config.fixedProfileId))) errors.push(t('proxy.errorFixedProfile'));
  return errors;
}

// ───────────────────────────── PAC ─────────────────────────────

/** Destino no formato do PAC: `PROXY h:p`, `HTTPS h:p`, `SOCKS h:p` (v4), `SOCKS5 h:p` ou `DIRECT`. */
export function getPacTarget(profile: ProxyProfile | undefined): string {
  if (!profile || !isValidProxyHost(profile.host) || !isValidProxyPort(profile.port)) return 'DIRECT';
  const keyword = { http: 'PROXY', https: 'HTTPS', socks4: 'SOCKS', socks5: 'SOCKS5' }[profile.scheme];
  return `${keyword} ${normalizeProxyHost(profile.host)}:${profile.port}`;
}

export interface PacRoute {
  pattern: string;
  /** true = compara com a URL; false = com o host. */
  url: boolean;
  target: string;
  /** Índice na lista de regras (para dizer qual casou). */
  index: number;
}

/** Os dados que o PAC recebe (JSON). */
export interface PacData {
  bypass: string[];
  routes: PacRoute[];
  fallback: string;
}

/** Monta os dados do PAC a partir da configuração (só o que é válido entra). */
export function buildPacData(config: ProxyConfig): PacData {
  const profilesById = new Map(config.profiles.map((profile) => [profile.id, profile]));
  const bypass = config.bypass.map((entry) => entry.trim()).filter(isValidBypassEntry)
    .map((entry) => (entry === '<local>' ? entry : entry.toLowerCase()));
  if (config.mode === 'fixed') {
    return { bypass, routes: [], fallback: getPacTarget(profilesById.get(config.fixedProfileId ?? '')) };
  }
  const routes: PacRoute[] = [];
  config.routes.forEach((route, index) => {
    const pattern = route.pattern.trim();
    if (!isValidRoutePattern(pattern)) return;
    const isUrl = isUrlRoutePattern(pattern);
    const target = route.profileId === null ? 'DIRECT' : getPacTarget(profilesById.get(route.profileId));
    routes.push({ pattern: isUrl ? pattern : pattern.toLowerCase(), url: isUrl, target, index });
  });
  return {
    bypass, routes,
    fallback: config.defaultProfileId === null ? 'DIRECT' : getPacTarget(profilesById.get(config.defaultProfileId)),
  };
}

/**
 * Código fixo do PAC (ES5: é o dialeto garantido nos resolvedores de PAC). Usa só `shExpMatch`,
 * `dnsDomainIs` e `isPlainHostName`, que não consultam DNS.
 * `*.empresa.com` casa com `empresa.com` e com qualquer subdomínio (como no SwitchyOmega).
 */
const PAC_FUNCTIONS = `
function webhuttbrMatchHost(pattern, host) {
  if (pattern.indexOf('*.') === 0) {
    var domain = pattern.substring(2);
    if (domain.indexOf('*') < 0 && domain.indexOf('?') < 0) return host === domain || dnsDomainIs(host, '.' + domain);
  }
  return shExpMatch(host, pattern);
}
function FindProxyForURL(url, host) {
  var data = WEBHUTTBR_PAC_DATA;
  var lowerHost = String(host).toLowerCase();
  if (lowerHost.charAt(0) === '[') lowerHost = lowerHost.substring(1, lowerHost.length - 1);
  var i, entry;
  for (i = 0; i < data.bypass.length; i++) {
    entry = data.bypass[i];
    if (entry === '<local>' ? isPlainHostName(lowerHost) : webhuttbrMatchHost(entry, lowerHost)) return 'DIRECT';
  }
  for (i = 0; i < data.routes.length; i++) {
    entry = data.routes[i];
    if (entry.url ? shExpMatch(url, entry.pattern) : webhuttbrMatchHost(entry.pattern, lowerHost)) return entry.target;
  }
  return data.fallback;
}
`;

/**
 * JSON seguro dentro de um script: além do que o JSON.stringify já escapa (aspas, barra invertida,
 * controles), escapa `<`, `>`, `&` e tudo fora do ASCII (inclusive U+2028/U+2029): o Chrome só
 * aceita PAC em ASCII.
 */
export function serializePacData(data: PacData): string {
  return JSON.stringify(data).replace(/[<>&]|[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** O script PAC completo. */
export function buildPacScript(config: ProxyConfig): string {
  // Só ASCII: o Chrome recusa PAC com outros caracteres.
  return `// WebHuttBr - per-domain proxy (generated; do not edit)\nvar WEBHUTTBR_PAC_DATA = ${serializePacData(buildPacData(config))};\n${PAC_FUNCTIONS}`;
}

// ───────────────────────────── avaliação em TypeScript ─────────────────────────────

/** `shExpMatch` do PAC: `*` = qualquer sequência, `?` = um caractere, o resto literal. */
export function matchShellExpression(text: string, pattern: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`).test(text);
}

function matchRouteHost(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) {
    const domain = pattern.slice(2);
    if (!domain.includes('*') && !domain.includes('?')) return host === domain || host.endsWith(`.${domain}`);
  }
  return matchShellExpression(host, pattern);
}

/**
 * A URL que o Chrome passa ao PAC: em https/wss o caminho e a query são cortados (privacidade),
 * sobra `esquema://host:porta/`.
 */
export function getUrlSeenByPac(url: URL): string {
  if (url.protocol === 'https:' || url.protocol === 'wss:') return `${url.protocol}//${url.host}/`;
  return url.href;
}

export type ProxyRouteReason = 'off' | 'invalid-url' | 'bypass' | 'route' | 'default' | 'fixed';

export interface ProxyRouteResult {
  /** Texto do PAC: `DIRECT`, `PROXY h:p`… */
  target: string;
  reason: ProxyRouteReason;
  /** Índice (base 0) da regra de roteamento que casou. */
  routeIndex?: number;
  /** Exceção que casou. */
  bypassEntry?: string;
}

/** Para onde a URL vai com esta configuração (mesma lógica do PAC). */
export function evaluateProxyRoute(config: ProxyConfig, urlText: string): ProxyRouteResult {
  if (config.mode === 'off') return { target: 'DIRECT', reason: 'off' };
  let url: URL;
  try {
    url = new URL(urlText.trim());
  } catch {
    return { target: 'DIRECT', reason: 'invalid-url' };
  }
  const data = buildPacData(config);
  const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  for (const entry of data.bypass) {
    const isMatch = entry === '<local>' ? !host.includes('.') : matchRouteHost(entry, host);
    if (isMatch) return { target: 'DIRECT', reason: 'bypass', bypassEntry: entry };
  }
  const seenUrl = getUrlSeenByPac(url);
  for (const route of data.routes) {
    const isMatch = route.url ? matchShellExpression(seenUrl, route.pattern) : matchRouteHost(route.pattern, host);
    if (isMatch) return { target: route.target, reason: 'route', routeIndex: route.index };
  }
  return { target: data.fallback, reason: config.mode === 'fixed' ? 'fixed' : 'default' };
}

/** O perfil usado no modo atual (para o indicador do popup e da barra de status). */
export function describeActiveProxy(config: ProxyConfig): string | undefined {
  if (config.mode === 'off') return undefined;
  if (config.mode === 'fixed') return config.profiles.find((profile) => profile.id === config.fixedProfileId)?.name ?? '?';
  return t('proxy.modeRulesShort');
}

// ───────────────────────────── importação ─────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown, maxLength = 2048): string | undefined {
  return typeof value === 'string' && value.length <= maxLength ? value : undefined;
}

function readId(value: unknown): string | undefined {
  const id = readString(value, 100);
  return id && /^[\w-]+$/.test(id) ? id : undefined;
}

/** Perfil lido de JSON, campo a campo; inválido = undefined. */
export function convertToProxyProfile(value: unknown): ProxyProfile | undefined {
  if (!isRecord(value)) return undefined;
  const id = readId(value.id);
  const name = readString(value.name, 100)?.trim();
  const scheme = PROXY_SCHEMES.find((item) => item === value.scheme);
  const host = readString(value.host, 255);
  const port = typeof value.port === 'number' ? value.port : Number(value.port);
  if (!id || !name || !scheme || !host || !isValidProxyHost(host) || !isValidProxyPort(port)) return undefined;
  return { id, name, scheme, host: normalizeProxyHost(host), port };
}

export function convertToProxyRoute(value: unknown, profileIds: Set<string>): ProxyRoute | undefined {
  if (!isRecord(value)) return undefined;
  const id = readId(value.id) ?? crypto.randomUUID();
  const pattern = readString(value.pattern)?.trim();
  const profileId = value.profileId === null ? null : readId(value.profileId);
  if (!pattern || !isValidRoutePattern(pattern) || profileId === undefined || (profileId !== null && !profileIds.has(profileId))) return undefined;
  return { id, pattern, profileId };
}

export function convertToProxyCredentials(value: unknown): ProxyCredentials | undefined {
  if (!isRecord(value)) return undefined;
  const username = readString(value.username, 500);
  const password = readString(value.password, 500);
  if (username === undefined || password === undefined || (!username && !password)) return undefined;
  return { username, password };
}

export interface ProxyConfigImport {
  config: ProxyConfig;
  credentials: ProxyCredentialsByProfile;
  /** Itens recusados (perfis, regras, exceções ou credenciais inválidos). */
  skippedCount: number;
}

/**
 * Configuração lida de JSON (exportação do painel). O modo volta `off`: proxy importado só liga
 * quando a pessoa escolhe. Credenciais só dos perfis HTTP/HTTPS importados.
 */
export function convertToProxyConfigImport(value: unknown): ProxyConfigImport | undefined {
  if (!isRecord(value) || !isRecord(value.config)) return undefined;
  const source = value.config;
  let skippedCount = 0;
  const profiles: ProxyProfile[] = [];
  for (const item of Array.isArray(source.profiles) ? source.profiles.slice(0, PROXY_PROFILES_MAX) : []) {
    const profile = convertToProxyProfile(item);
    if (profile && !profiles.some((other) => other.id === profile.id)) profiles.push(profile);
    else skippedCount++;
  }
  const profileIds = new Set(profiles.map((profile) => profile.id));
  const routes: ProxyRoute[] = [];
  for (const item of Array.isArray(source.routes) ? source.routes.slice(0, PROXY_ROUTES_MAX) : []) {
    const route = convertToProxyRoute(item, profileIds);
    if (route) routes.push(route);
    else skippedCount++;
  }
  const bypass: string[] = [];
  for (const item of Array.isArray(source.bypass) ? source.bypass.slice(0, PROXY_BYPASS_MAX) : DEFAULT_PROXY_BYPASS) {
    if (typeof item === 'string' && isValidBypassEntry(item)) bypass.push(item.trim());
    else skippedCount++;
  }
  const defaultProfileId = typeof source.defaultProfileId === 'string' && profileIds.has(source.defaultProfileId) ? source.defaultProfileId : null;
  const credentials: ProxyCredentialsByProfile = {};
  if (isRecord(value.credentials)) {
    for (const [profileId, item] of Object.entries(value.credentials)) {
      const profile = profiles.find((p) => p.id === profileId);
      const parsed = convertToProxyCredentials(item);
      if (profile && parsed && isProxySchemeWithCredentials(profile.scheme)) credentials[profileId] = parsed;
      else skippedCount++;
    }
  }
  return { config: { mode: 'off', profiles, routes, defaultProfileId, bypass }, credentials, skippedCount };
}

/** Configuração salva lida do storage (dados antigos ou corrompidos viram o padrão). */
export function sanitizeStoredProxyConfig(value: unknown): ProxyConfig {
  const parsed = convertToProxyConfigImport({ config: value });
  if (!parsed || !isRecord(value)) return { ...DEFAULT_PROXY_CONFIG, bypass: [...DEFAULT_PROXY_BYPASS] };
  const mode: ProxyMode = value.mode === 'rules' || value.mode === 'fixed' ? value.mode : 'off';
  const fixedProfileId = typeof value.fixedProfileId === 'string' && parsed.config.profiles.some((p) => p.id === value.fixedProfileId)
    ? value.fixedProfileId : undefined;
  return { ...parsed.config, mode: mode === 'fixed' && !fixedProfileId ? 'off' : mode, ...(fixedProfileId ? { fixedProfileId } : {}) };
}
