/**
 * Feature flags: reconhece a resposta que o SDK do site busca (LaunchDarkly, Unleash, ConfigCat ou
 * um "JSON próprio" cadastrado), lê as flags e gera regras comuns de JSON Patch para forçar valores.
 * Nada de mecanismo paralelo: as regras ficam no grupo "Feature flags" e os dois motores aplicam
 * como qualquer outra (a de streaming do LaunchDarkly é uma regra de SSE, só no motor página).
 *
 * Formatos (conferidos nos SDKs oficiais):
 * - LaunchDarkly (cliente): GET `/sdk/evalx/{envId}/contexts/{contexto}` ou REPORT `/sdk/evalx/{envId}/context`
 *   → `{ "flag": { "value": true, "variation": 0, "version": 3, … } }`. Streaming SSE `/eval/{envId}/…`:
 *   `put` traz o mesmo mapa; `patch` traz `{ "key": "flag", "value": …, "version": … }`.
 * - Unleash Frontend API (`/api/frontend`, proxy, Edge): `{ "toggles": [{ "name", "enabled", "variant", … }] }`,
 *   só com as flags ligadas para o contexto (desligada = ausente).
 * - Unleash Client API (`/api/client/features`): `{ "version": 2, "features": [{ "name", "enabled", "strategies", … }] }`.
 * - ConfigCat: `/configuration-files/{sdkKey}/config_v6.json` → `{ "f": { "flag": { "t": 0, "v": { "b": true }, "r": […], "p": […] } } }`
 *   (v5: `"v": true`). Regras de segmentação (`r`) e percentuais (`p`) vêm antes do `v`: forçar apaga as duas.
 */
import { type JsonPatchPathSegment, parseJsonPatchPath, parsePatchValue } from './body-transform';
import { createEmptyRule } from './storage';
import type { JsonPatchOperation, Rule, RuleEngine } from './types';

export type FeatureFlagProvider = 'launchDarkly' | 'unleashFrontend' | 'unleashClient' | 'configCat' | 'customJson';

/** Endpoint de flags reconhecido numa URL. */
export interface FeatureFlagSource {
  /** Estável entre chamadas: provedor + ambiente/endpoint (acha a regra e agrupa na tela). */
  id: string;
  provider: FeatureFlagProvider;
  /** Texto curto para a tela (host, ambiente). */
  label: string;
  /** Regex da URL das respostas com as flags (vai no `match.url` da regra). */
  urlPattern: string;
  /** Só LaunchDarkly: regex do streaming SSE (`/eval/{envId}`). */
  streamUrlPattern?: string;
  /** Só ConfigCat: versão do arquivo (`config_v6.json` = 6). */
  configVersion?: number;
  /** Só JSON próprio: caminho do objeto `{ flag: valor }` na resposta. */
  flagsPath?: string;
}

/** "JSON próprio" cadastrado pelo usuário: a URL (trecho) e onde ficam as flags na resposta. */
export interface CustomFeatureFlagSource {
  id: string;
  urlContains: string;
  /** Caminho do objeto de flags (`data.features`); vazio = a raiz. */
  flagsPath: string;
}

/** Flag lida da resposta. */
export interface FeatureFlagReading {
  key: string;
  value: unknown;
  /** Só ConfigCat: tipo do valor (0 booleano, 1 texto, 2 inteiro, 3 decimal). */
  settingType?: number;
}

export const FEATURE_FLAGS_GROUP_ID = 'webhutt-feature-flags';

export const FEATURE_FLAG_PROVIDER_NAMES: Record<FeatureFlagProvider, string> = {
  launchDarkly: 'LaunchDarkly', unleashFrontend: 'Unleash (Frontend API)', unleashClient: 'Unleash (Client API)',
  configCat: 'ConfigCat', customJson: 'JSON',
};

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

// ───────────────────────────── detecção pela URL ─────────────────────────────

/** Reconhece o endpoint de flags pela URL. Os "JSON próprio" cadastrados valem antes dos SDKs. */
export function detectFeatureFlagSource(url: string, customSources: CustomFeatureFlagSource[] = []): FeatureFlagSource | undefined {
  const custom = customSources.find((source) => source.urlContains.trim() && url.includes(source.urlContains.trim()));
  if (custom) {
    return {
      id: `customJson:${custom.id}`, provider: 'customJson', label: custom.urlContains.trim(),
      urlPattern: escapeRegex(custom.urlContains.trim()), flagsPath: custom.flagsPath.trim(),
    };
  }
  const parsed = parseUrl(url);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined;
  const path = parsed.pathname;
  // Busca: `/sdk/evalx/{envId}/contexts/…`. Streaming: `/eval/{envId}/…` (só no host do LaunchDarkly: o caminho é genérico demais).
  const launchDarkly = /\/sdk\/evalx\/([^/]+)\/(?:contexts?|users?)(?:\/|$)/.exec(path)
    ?? (/(?:^|\.)launchdarkly\.(?:com|us)$/.test(parsed.hostname) ? /^\/eval\/([^/]+)(?:\/|$)/.exec(path) : null);
  if (launchDarkly) {
    const environmentId = decodeURIComponent(launchDarkly[1]);
    return {
      id: `launchDarkly:${environmentId}`, provider: 'launchDarkly', label: `${parsed.hostname} · ${environmentId}`,
      urlPattern: `/sdk/evalx/${escapeRegex(environmentId)}/(?:contexts?|users?)(?:[/?#]|$)`,
      streamUrlPattern: `/eval/${escapeRegex(environmentId)}(?:[/?#]|$)`,
    };
  }
  const configCat = /\/configuration-files\/(.+)\/config_v(\d+)\.json$/.exec(path);
  if (configCat) {
    const sdkKey = decodeURIComponent(configCat[1]);
    return {
      id: `configCat:${sdkKey}`, provider: 'configCat', label: `${parsed.hostname} · ${sdkKey.split('/')[0]}`,
      urlPattern: `/configuration-files/${escapeRegex(configCat[1])}/config_v${configCat[2]}\\.json(?:[?#]|$)`,
      configVersion: Number(configCat[2]),
    };
  }
  const endpoint = `${parsed.origin}${path.replace(/\/$/, '')}`;
  const endpointPattern = `^${escapeRegex(endpoint)}/?(?:[?#].*)?$`;
  if (/\/(?:api\/)?client\/features$/.test(endpoint)) {
    return { id: `unleashClient:${endpoint}`, provider: 'unleashClient', label: `${parsed.host}${path}`, urlPattern: endpointPattern };
  }
  if (/\/api\/frontend$|\/(?:api\/)?proxy$/.test(endpoint)) {
    return { id: `unleashFrontend:${endpoint}`, provider: 'unleashFrontend', label: `${parsed.host}${path}`, urlPattern: endpointPattern };
  }
  return undefined;
}

/** A URL é do streaming do LaunchDarkly (e não da busca)? */
export function isFeatureFlagStreamUrl(source: FeatureFlagSource, url: string): boolean {
  return !!source.streamUrlPattern && new RegExp(source.streamUrlPattern).test(url) && !new RegExp(source.urlPattern).test(url);
}

// ───────────────────────────── leitura das flags ─────────────────────────────

function getValueAtPath(json: unknown, path: string): unknown {
  let current = json;
  for (const segment of parseJsonPatchPath(path)) {
    if (typeof segment !== 'string' || !isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Valor do ConfigCat v6 (`{ b | s | i | d }`); na v5 o `v` já é o valor. */
function readConfigCatValue(value: unknown, version: number | undefined): unknown {
  if ((version ?? 6) < 6 || !isRecord(value)) return value;
  return value.b ?? value.s ?? value.i ?? value.d;
}

/** Flags do corpo da resposta (JSON). undefined = não tem o formato esperado do provedor. */
export function readFeatureFlags(source: FeatureFlagSource, bodyText: string): FeatureFlagReading[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  switch (source.provider) {
    case 'launchDarkly':
      if (!isRecord(json)) return undefined;
      // Mapa flag → { value, variation, version… }; a mensagem `patch` do streaming tem `key` e não serve aqui.
      if (Object.values(json).some((flag) => !isRecord(flag) || !('value' in flag))) return undefined;
      return Object.entries(json).map(([key, flag]) => ({ key, value: (flag as Record<string, unknown>).value }));
    case 'unleashFrontend':
    case 'unleashClient': {
      const list = isRecord(json) ? json[source.provider === 'unleashFrontend' ? 'toggles' : 'features'] : undefined;
      if (!Array.isArray(list)) return undefined;
      return list.filter((toggle): toggle is Record<string, unknown> => isRecord(toggle) && typeof toggle.name === 'string')
        .map((toggle) => ({ key: toggle.name as string, value: toggle.enabled === true }));
    }
    case 'configCat': {
      const flags = isRecord(json) ? json.f : undefined;
      if (!isRecord(flags)) return undefined;
      return Object.entries(flags).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])).map(([key, setting]) => ({
        key, value: readConfigCatValue(setting.v, source.configVersion),
        ...(typeof setting.t === 'number' ? { settingType: setting.t } : {}),
      }));
    }
    case 'customJson': {
      const flags = source.flagsPath ? getValueAtPath(json, source.flagsPath) : json;
      if (!isRecord(flags)) return undefined;
      return Object.entries(flags).map(([key, value]) => ({ key, value }));
    }
  }
}

/** Mensagens do streaming do LaunchDarkly: as flags do último `put`. */
export function readFeatureFlagsFromStream(source: FeatureFlagSource, messages: { data: string; event?: string; direction?: string }[]): FeatureFlagReading[] | undefined {
  const puts = messages.filter((message) => message.event === 'put' && message.direction !== 'out');
  const last = puts[puts.length - 1];
  return last ? readFeatureFlags(source, last.data) : undefined;
}

// ───────────────────────────── operações de JSON Patch ─────────────────────────────

function quote(key: string): string {
  return JSON.stringify(key);
}

function getFlagsBaseSegments(source: FeatureFlagSource): JsonPatchPathSegment[] {
  switch (source.provider) {
    case 'launchDarkly': return [];
    case 'unleashFrontend': return ['toggles'];
    case 'unleashClient': return ['features'];
    case 'configCat': return ['f'];
    case 'customJson': return source.flagsPath ? parseJsonPatchPath(source.flagsPath) : [];
  }
}

/** Caminho da flag (sem o campo do valor): `["minha-flag"]`, `toggles[name="minha-flag"]`, `f["minha-flag"]`. */
function getFlagPath(source: FeatureFlagSource, key: string): string {
  switch (source.provider) {
    case 'launchDarkly': return `[${quote(key)}]`;
    case 'unleashFrontend': return `toggles[name=${quote(key)}]`;
    case 'unleashClient': return `features[name=${quote(key)}]`;
    case 'configCat': return `f[${quote(key)}]`;
    case 'customJson': return `${source.flagsPath ? `${source.flagsPath}` : ''}[${quote(key)}]`;
  }
}

/** Campo do valor dentro da flag (vazio no JSON próprio, em que a flag já é o valor). */
function getValueField(source: FeatureFlagSource): string {
  switch (source.provider) {
    case 'launchDarkly': return 'value';
    case 'unleashFrontend':
    case 'unleashClient': return 'enabled';
    case 'configCat': return 'v';
    case 'customJson': return '';
  }
}

/** Valor do ConfigCat no formato do arquivo (v6: `{ "b": true }` conforme o tipo). */
function buildConfigCatValue(value: unknown, source: FeatureFlagSource, settingType: number | undefined): unknown {
  if ((source.configVersion ?? 6) < 6) return value;
  const type = settingType ?? (typeof value === 'boolean' ? 0 : typeof value === 'number' ? (Number.isInteger(value) ? 2 : 3) : 1);
  const field = ['b', 's', 'i', 'd'][type] ?? 's';
  return { [field]: type === 1 ? String(value) : value };
}

/**
 * Operações que forçam a flag na resposta de busca. `reading` = como a flag veio no tráfego
 * (ausente = flag que não apareceu: a operação cria o que o SDK precisa).
 */
export function buildFeatureFlagOperations(source: FeatureFlagSource, key: string, value: unknown, reading?: FeatureFlagReading): JsonPatchOperation[] {
  const flagPath = getFlagPath(source, key);
  const set = (field: string, fieldValue: unknown): JsonPatchOperation => ({ op: 'set', path: field ? `${flagPath}.${field}` : flagPath, value: JSON.stringify(fieldValue) });
  switch (source.provider) {
    case 'launchDarkly':
      return [set('value', value)];
    case 'unleashFrontend': {
      const isEnabled = value === true;
      // Flag desligada não vem na Frontend API: ligar cria o item com a variante padrão.
      return reading || !isEnabled
        ? [set('enabled', isEnabled)]
        : [set('enabled', true), set('variant', { name: 'disabled', enabled: false }), set('impressionData', false)];
    }
    case 'unleashClient':
      // Ligada = estratégia padrão (vale para todo mundo), no lugar das de rollout/segmentação.
      return value === true
        ? [set('enabled', true), set('strategies', [{ name: 'default', parameters: {}, constraints: [] }])]
        : [set('enabled', false)];
    case 'configCat': {
      const settingType = reading?.settingType;
      const operations = [set('v', buildConfigCatValue(value, source, settingType))];
      if (settingType === undefined) operations.push(set('t', typeof value === 'boolean' ? 0 : typeof value === 'number' ? (Number.isInteger(value) ? 2 : 3) : 1));
      // Segmentação e percentuais valem antes do `v`: sem eles, o SDK devolve o valor forçado.
      operations.push({ op: 'remove', path: `${flagPath}.r` }, { op: 'remove', path: `${flagPath}.p` });
      return operations;
    }
    case 'customJson':
      return [set('', value)];
  }
}

/**
 * Operações do streaming do LaunchDarkly (regra de SSE): no `put` (mapa de flags) troca o valor da
 * flag; no `patch` da mesma flag (`{ "key": "flag", … }`) também, para a mudança ao vivo não desfazer.
 */
export function buildFeatureFlagStreamOperations(key: string, value: unknown): JsonPatchOperation[] {
  return [
    { op: 'set', path: `[${quote(key)}].value`, value: JSON.stringify(value) },
    { op: 'set', path: `[key=${quote(key)}].value`, value: JSON.stringify(value) },
  ];
}

/** De qual flag é a operação (undefined = não é de flag desta fonte). */
function getOperationFlagKey(source: FeatureFlagSource, path: string): string | undefined {
  const segments = parseJsonPatchPath(path);
  const base = getFlagsBaseSegments(source);
  if (segments.length <= base.length) return undefined;
  for (let i = 0; i < base.length; i++) {
    if (JSON.stringify(segments[i]) !== JSON.stringify(base[i])) return undefined;
  }
  const flagSegment = segments[base.length];
  if (typeof flagSegment === 'string') return flagSegment;
  return flagSegment.field === 'name' || flagSegment.field === 'key' ? flagSegment.equals : undefined;
}

/** Valores forçados pelas operações da regra (flag → valor). */
export function getForcedFeatureFlags(source: FeatureFlagSource, operations: JsonPatchOperation[]): Map<string, unknown> {
  const forced = new Map<string, unknown>();
  const valueField = getValueField(source);
  const baseLength = getFlagsBaseSegments(source).length;
  for (const operation of operations) {
    if (operation.op !== 'set') continue;
    const key = getOperationFlagKey(source, operation.path);
    if (key === undefined || forced.has(key)) continue;
    const segments = parseJsonPatchPath(operation.path);
    const isValueOperation = valueField ? segments.length === baseLength + 2 && segments[baseLength + 1] === valueField : segments.length === baseLength + 1;
    if (!isValueOperation) continue;
    const value = parsePatchValue(operation.value);
    forced.set(key, source.provider === 'configCat' ? readConfigCatValue(value, source.configVersion) : value);
  }
  return forced;
}

/** Tira as operações de uma flag (para trocar o valor ou deixar de forçar). */
export function removeFeatureFlagOperations(source: FeatureFlagSource, operations: JsonPatchOperation[], key: string, isStream = false): JsonPatchOperation[] {
  if (isStream) {
    return operations.filter((operation) => {
      const first = parseJsonPatchPath(operation.path)[0];
      return !(typeof first === 'string' ? first === key : first?.equals === key);
    });
  }
  return operations.filter((operation) => getOperationFlagKey(source, operation.path) !== key);
}

// ───────────────────────────── regras ─────────────────────────────

/** Regra de flags da fonte (`isStream` = a do streaming SSE do LaunchDarkly). */
export function findFeatureFlagRule(rules: Rule[], source: FeatureFlagSource, isStream = false): Rule | undefined {
  const pattern = isStream ? source.streamUrlPattern : source.urlPattern;
  if (!pattern) return undefined;
  return rules.find((rule) => rule.groupId === FEATURE_FLAGS_GROUP_ID && rule.match.matchType === 'regex'
    && rule.match.url === pattern && (rule.mode === 'stream') === isStream);
}

/** Operações de JSON Patch da regra (da resposta ou, no streaming, das mensagens). */
export function getFeatureFlagRuleOperations(rule: Rule | undefined): JsonPatchOperation[] {
  if (!rule) return [];
  const body = rule.mode === 'stream' ? rule.stream?.incoming : rule.response.body;
  return body?.type === 'jsonPatch' ? body.operations : [];
}

/**
 * Regra com as operações novas: cria (nome, escopo global, grupo "Feature flags") ou atualiza a
 * existente. Sem operações, devolve undefined (quem chama exclui a regra).
 */
export function buildFeatureFlagRule(options: {
  existing: Rule | undefined; source: FeatureFlagSource; operations: JsonPatchOperation[]; engine: RuleEngine; name: string; isStream?: boolean;
}): Rule | undefined {
  const { existing, source, operations, engine, name, isStream = false } = options;
  if (operations.length === 0) return undefined;
  const body = { type: 'jsonPatch' as const, operations };
  if (isStream) {
    const base = existing ?? createEmptyRule({
      name, groupId: FEATURE_FLAGS_GROUP_ID, engine: 'page', mode: 'stream',
      match: { url: source.streamUrlPattern ?? '', matchType: 'regex', methods: [] },
    });
    return { ...base, engine: 'page', stream: { protocol: 'sse', behavior: 'modify', messages: [], loop: false, incoming: body }, updatedAt: Date.now() };
  }
  const base = existing ?? createEmptyRule({
    name, groupId: FEATURE_FLAGS_GROUP_ID, engine, mode: 'modify', match: { url: source.urlPattern, matchType: 'regex', methods: [] },
  });
  return { ...base, engine, response: { ...base.response, body }, updatedAt: Date.now() };
}

/** Texto do valor para a tela e para o campo de edição (JSON; texto puro sem aspas). */
export function formatFeatureFlagValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value);
}

/** Texto digitado → valor (JSON quando for; senão texto). */
export function parseFeatureFlagInput(text: string): unknown {
  return parsePatchValue(text.trim());
}
