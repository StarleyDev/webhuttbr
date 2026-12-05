/**
 * JWT no inspetor da Escuta: acha tokens nos headers (`Authorization: Bearer`), cookies e bodies,
 * decodifica header e payload, lê as datas (exp/iat/nbf), papéis e escopos, e monta variações
 * para teste (vencido, com outro claim, sem assinatura).
 *
 * A assinatura NÃO é verificada nem recriada: as variações levam a assinatura original (ou
 * nenhuma, no `alg: none`), então o servidor deve recusar. Servem para ver como o front trata
 * 401/403 e token vencido, ou para backend em modo dev que não confere a assinatura.
 */
import type { CapturedExchange, CapturedExchangeBodies, HeaderEntry, Rule, RuleScope } from './types';
import { getUrlWithoutQuery, isPageEngineResourceType } from './capture-to-rule';
import { REDACTED_VALUE, maskSensitiveText } from './sensitive-data';

export interface DecodedJwt {
  token: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  /** Terceira parte, como veio (base64url); vazia no `alg: none`. */
  signature: string;
}

export type JwtLocation =
  | { kind: 'requestHeader'; name: string }
  | { kind: 'cookie'; name: string }
  | { kind: 'responseHeader'; name: string }
  | { kind: 'requestBody' }
  | { kind: 'responseBody' };

export interface FoundJwt {
  location: JwtLocation;
  decoded: DecodedJwt;
  /** Valor inteiro onde o token estava (`Bearer eyJ…`), para a regra trocar só o token. */
  originalValue: string;
}

/** Três partes base64url, o header começando em `eyJ` (`{"`). */
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g;

function decodeBase64UrlText(part: string): string {
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export function encodeBase64UrlText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Decodifica o token; undefined se não for um JWT com header e payload JSON. */
export function decodeJwt(token: string): DecodedJwt | undefined {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return undefined;
  try {
    const header = parseJsonObject(decodeBase64UrlText(parts[0]));
    const payload = parseJsonObject(decodeBase64UrlText(parts[1]));
    if (!header || !payload) return undefined;
    return { token: token.trim(), header, payload, signature: parts[2] };
  } catch {
    return undefined;
  }
}

/** Tokens JWT num texto qualquer (sem repetir). */
export function findJwtsInText(text: string): DecodedJwt[] {
  const found = new Map<string, DecodedJwt>();
  for (const match of text.matchAll(JWT_PATTERN)) {
    const decoded = found.has(match[0]) ? undefined : decodeJwt(match[0]);
    if (decoded) found.set(match[0], decoded);
  }
  return [...found.values()];
}

function parseCookieHeader(value: string): HeaderEntry[] {
  return value.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    return index < 0 ? { name: part, value: '' } : { name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() };
  });
}

/** Limite de texto lido dos bodies (resposta de login traz o token no começo; body enorme não). */
const BODY_SCAN_LIMIT = 256 * 1024;

/**
 * JWTs da requisição gravada: headers da ida (Authorization e outros), cookies enviados, headers da
 * volta (exceto Set-Cookie, que vira cookie), e os bodies da ida e da volta.
 */
export function findJwtsInExchange(exchange: CapturedExchange, bodies?: CapturedExchangeBodies): FoundJwt[] {
  const result: FoundJwt[] = [];
  const seen = new Set<string>();
  const add = (location: JwtLocation, decoded: DecodedJwt, originalValue: string) => {
    const key = `${location.kind}|${'name' in location ? location.name.toLowerCase() : ''}|${decoded.token}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ location, decoded, originalValue });
  };
  for (const header of exchange.request.headers) {
    if (header.name.toLowerCase() === 'cookie') {
      for (const cookie of parseCookieHeader(header.value)) {
        for (const decoded of findJwtsInText(cookie.value)) add({ kind: 'cookie', name: cookie.name }, decoded, cookie.value);
      }
      continue;
    }
    for (const decoded of findJwtsInText(header.value)) add({ kind: 'requestHeader', name: header.name }, decoded, header.value);
  }
  for (const header of exchange.response?.headers ?? []) {
    for (const decoded of findJwtsInText(header.value)) add({ kind: 'responseHeader', name: header.name }, decoded, header.value);
  }
  if (bodies?.requestBody) {
    for (const decoded of findJwtsInText(bodies.requestBody.slice(0, BODY_SCAN_LIMIT))) add({ kind: 'requestBody' }, decoded, decoded.token);
  }
  if (bodies?.responseBody) {
    for (const decoded of findJwtsInText(bodies.responseBody.slice(0, BODY_SCAN_LIMIT))) add({ kind: 'responseBody' }, decoded, decoded.token);
  }
  return result;
}

// ───────────────────────────── datas, papéis ─────────────────────────────

export interface JwtTimeClaim {
  claim: 'exp' | 'iat' | 'nbf';
  /** Em milissegundos (o claim vem em segundos). */
  at: number;
  /** at - agora: positivo = no futuro. */
  deltaMs: number;
}

export interface JwtTimes {
  claims: JwtTimeClaim[];
  isExpired: boolean;
  isNotYetValid: boolean;
}

export function getJwtTimes(payload: Record<string, unknown>, nowMs: number): JwtTimes {
  const claims: JwtTimeClaim[] = [];
  for (const claim of ['exp', 'iat', 'nbf'] as const) {
    const value = payload[claim];
    if (typeof value === 'number' && Number.isFinite(value)) claims.push({ claim, at: value * 1000, deltaMs: value * 1000 - nowMs });
  }
  const exp = claims.find((claim) => claim.claim === 'exp');
  const nbf = claims.find((claim) => claim.claim === 'nbf');
  return { claims, isExpired: !!exp && exp.deltaMs <= 0, isNotYetValid: !!nbf && nbf.deltaMs > 0 };
}

/** Duração legível e curta: 45 s, 12 min, 3 h 5 min, 2 d 4 h. */
export function formatJwtDuration(ms: number): string {
  const seconds = Math.round(Math.abs(ms) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

function toStringList(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

/**
 * Papéis e escopos nos claims mais comuns: `role(s)`, `scope`/`scp`, `permissions`, `groups`,
 * `authorities` (Spring), `realm_access.roles` e `resource_access.*.roles` (Keycloak), `cognito:groups`.
 */
export function getJwtRoles(payload: Record<string, unknown>): Array<{ claim: string; values: string[] }> {
  const result: Array<{ claim: string; values: string[] }> = [];
  const add = (claim: string, value: unknown) => {
    const values = toStringList(value);
    if (values.length) result.push({ claim, values });
  };
  for (const claim of ['role', 'roles', 'scope', 'scp', 'scopes', 'permissions', 'groups', 'authorities', 'cognito:groups', 'perfil', 'perfis']) {
    add(claim, payload[claim]);
  }
  const realm = payload.realm_access as Record<string, unknown> | undefined;
  if (realm && typeof realm === 'object') add('realm_access.roles', realm.roles);
  const resources = payload.resource_access as Record<string, Record<string, unknown>> | undefined;
  if (resources && typeof resources === 'object') {
    for (const [client, access] of Object.entries(resources)) {
      if (access && typeof access === 'object') add(`resource_access.${client}.roles`, access.roles);
    }
  }
  return result;
}

// ───────────────────────────── variações ─────────────────────────────

export type JwtVariantKind = 'expired' | 'claims' | 'unsigned';

function encodeJwt(header: Record<string, unknown>, payload: Record<string, unknown>, signature: string): string {
  return `${encodeBase64UrlText(JSON.stringify(header))}.${encodeBase64UrlText(JSON.stringify(payload))}.${signature}`;
}

/** Mesmo token vencido há 1 hora (iat e nbf recuados junto, para continuarem coerentes). Assinatura original. */
export function buildExpiredJwt(decoded: DecodedJwt, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const payload: Record<string, unknown> = { ...decoded.payload, exp: now - 3600 };
  if (typeof payload.iat === 'number') payload.iat = now - 7200;
  if (typeof payload.nbf === 'number') payload.nbf = now - 7200;
  return encodeJwt(decoded.header, payload, decoded.signature);
}

/** Token com claims trocados/acrescentados (null apaga o claim). Assinatura original. */
export function buildJwtWithClaims(decoded: DecodedJwt, changes: Record<string, unknown>): string {
  const payload: Record<string, unknown> = { ...decoded.payload };
  for (const [claim, value] of Object.entries(changes)) {
    if (value === null) delete payload[claim];
    else payload[claim] = value;
  }
  return encodeJwt(decoded.header, payload, decoded.signature);
}

/** Token sem assinatura (`alg: none`, terceira parte vazia), com o mesmo payload. */
export function buildUnsignedJwt(decoded: DecodedJwt): string {
  return encodeJwt({ ...decoded.header, alg: 'none' }, decoded.payload, '');
}

/**
 * Texto do "outro papel/claim" → objeto de claims. Aceita JSON (`{"role":"admin"}`) ou
 * `claim=valor` por linha/vírgula (valor JSON quando der: `admin=true`, `roles=["a","b"]`).
 */
export function parseJwtClaimChanges(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) return parseJsonObject(trimmed);
  const changes: Record<string, unknown> = {};
  for (const part of trimmed.split(/\n|,(?![^[]*\])/)) {
    const index = part.indexOf('=');
    if (index <= 0) return undefined;
    const claim = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    try {
      changes[claim] = JSON.parse(rawValue);
    } catch {
      changes[claim] = rawValue;
    }
  }
  return Object.keys(changes).length ? changes : undefined;
}

/** O token pode ir numa regra: header da ida ou cookie enviado (os outros lugares só dá para copiar). */
export function isJwtLocationReplaceable(location: JwtLocation): boolean {
  return location.kind === 'requestHeader' || location.kind === 'cookie';
}

/**
 * Regra (ainda não salva, abre no editor) que troca o token da requisição pela variação:
 * alteração de requisição no modo `modify`, mesma URL (sem query) e método.
 */
export function buildJwtVariantRulePartial(
  exchange: CapturedExchange,
  found: FoundJwt,
  variantToken: string,
  options: { scope: RuleScope; ruleName: string },
): Partial<Rule> | undefined {
  if (!isJwtLocationReplaceable(found.location) || !('name' in found.location)) return undefined;
  const newValue = found.originalValue.split(found.decoded.token).join(variantToken);
  const isCookie = found.location.kind === 'cookie';
  return {
    name: options.ruleName,
    scope: options.scope,
    engine: exchange.source === 'cdp' && !isPageEngineResourceType(exchange.resourceType) ? 'cdp' : exchange.source,
    match: { url: getUrlWithoutQuery(exchange.request.url), matchType: 'contains', methods: [exchange.request.method] },
    mode: 'modify',
    request: {
      redirectUrl: '',
      headers: isCookie ? [] : [{ op: 'set', name: found.location.name, value: newValue }],
      queryParams: [],
      body: { type: 'none' },
      ...(isCookie ? { cookies: [{ op: 'set' as const, name: found.location.name, value: newValue }] } : {}),
    },
    response: { headers: [], body: { type: 'none' } },
  };
}

// ───────────────────────────── Máscara LGPD ─────────────────────────────

/** Claims que identificam a pessoa (id, e-mail, nome, documento, telefone). */
const PERSONAL_CLAIM_PATTERN = /^(?:sub|oid|uid|user_?id|email|e-mail|name|nome|given_name|family_name|nickname|preferred_username|unique_name|upn|cpf|cnpj|phone_number|phone|telefone|address|birthdate|sid)$/i;

/**
 * Payload como a tela mostra/copia com a Máscara LGPD ligada: claims pessoais viram ••••••, textos
 * passam pela máscara (CPF, tokens), papéis, escopos e datas ficam (são o que se quer ver).
 */
export function maskJwtPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const maskValue = (value: unknown): unknown => {
    if (typeof value === 'string') return maskSensitiveText(value);
    if (Array.isArray(value)) return value.map(maskValue);
    if (value && typeof value === 'object') return maskJwtPayload(value as Record<string, unknown>);
    return value;
  };
  return Object.fromEntries(Object.entries(payload).map(([claim, value]) =>
    [claim, PERSONAL_CLAIM_PATTERN.test(claim) && value !== null && value !== undefined ? REDACTED_VALUE : maskValue(value)]));
}
