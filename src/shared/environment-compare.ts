/**
 * Comparar ambientes lado a lado: a mesma requisição (da Escuta ou de uma coleção) montada para
 * cada ambiente (`{{env.nome}}` trocado pelas variáveis dele e, opcionalmente, a origem da URL
 * trocada por uma variável como `baseUrl`) e a comparação das respostas: status, tempo, headers e o
 * body JSON campo a campo. Puro (sem DOM, chrome.* nem i18n); quem envia é o executor de cURL.
 */
import type { CurlExecutionResult, CurlRequest, Environment } from './types';

const ENV_TOKEN = /\{\{\s*env\.([A-Za-z_][\w-]*)\s*\}\}/g;

/** Headers que mudam a cada resposta (comparar daria diferença sempre). */
const VOLATILE_HEADERS = new Set([
  'date', 'age', 'expires', 'last-modified', 'etag', 'content-length', 'server-timing', 'x-request-id', 'x-correlation-id',
  'traceparent', 'tracestate', 'cf-ray', 'report-to', 'nel', 'alt-svc', 'keep-alive', 'connection', 'set-cookie', 'x-amzn-trace-id',
  'x-amzn-requestid', 'x-cache', 'via',
]);

/** Linhas de campo do body listadas (o resto vira "e mais N"). */
export const ENVIRONMENT_FIELD_DIFFS_MAX = 200;
/** Campos lidos por body (um JSON enorme não precisa ser percorrido inteiro). */
const FLATTEN_FIELDS_MAX = 5000;

function getVariableValue(environment: Environment, name: string): string | undefined {
  return environment.variables.find((variable) => variable.name.trim() === name)?.value;
}

/** Troca `{{env.nome}}` pelas variáveis do ambiente; variável que ele não define fica como está. */
export function renderEnvironmentTokens(text: string, environment: Environment): string {
  return text.replace(ENV_TOKEN, (whole, name: string) => getVariableValue(environment, name) ?? whole);
}

/** Variáveis `{{env.*}}` que sobraram no texto (o ambiente não define). */
export function getUnresolvedEnvironmentTokens(request: CurlRequest): string[] {
  const texts = [request.url, request.body ?? '', ...request.headers.map((header) => header.value)];
  const names = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(ENV_TOKEN)) names.add(match[1]);
  return [...names];
}

/** Nomes de variáveis cadastrados em algum ambiente (opções de "trocar a origem por"). */
export function getEnvironmentVariableNames(environments: Environment[]): string[] {
  const names = new Set<string>();
  for (const environment of environments) for (const variable of environment.variables) if (variable.name.trim()) names.add(variable.name.trim());
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * A requisição como sai para o ambiente: `{{env.*}}` trocados e, com `originVariable`, a origem
 * da URL (`https://host:porta`) trocada pelo valor da variável (sem a barra do fim).
 */
export function buildRequestForEnvironment(request: CurlRequest, environment: Environment, originVariable?: string): CurlRequest {
  let url = renderEnvironmentTokens(request.url, environment);
  const origin = originVariable ? getVariableValue(environment, originVariable)?.trim().replace(/\/+$/, '') : undefined;
  if (origin) {
    try {
      const parsed = new URL(url);
      url = `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      // URL relativa (`/api/x`): a origem vai na frente.
      url = `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
    }
  }
  return {
    url,
    method: request.method,
    headers: request.headers.map((header) => ({ name: header.name, value: renderEnvironmentTokens(header.value, environment) })),
    ...(request.body !== undefined ? { body: renderEnvironmentTokens(request.body, environment) } : {}),
  };
}

export interface EnvironmentResponse {
  environmentName: string;
  result: CurlExecutionResult;
}

export interface EnvironmentValueDiff {
  /** Nome do header ou caminho do campo (`data.items[0].price`). */
  name: string;
  /** Um valor por ambiente, na ordem das respostas; undefined = ausente. */
  values: (string | undefined)[];
}

export interface EnvironmentComparison {
  isStatusDifferent: boolean;
  /** Diferença entre o mais lento e o mais rápido (ms). */
  durationSpreadMs: number;
  headerDiffs: EnvironmentValueDiff[];
  /** Todos os bodies são JSON (a comparação é por campo). */
  isJsonBody: boolean;
  fieldDiffs: EnvironmentValueDiff[];
  /** Campos diferentes além do limite listado. */
  hiddenFieldDiffCount: number;
  /** Bodies que não são JSON e têm texto diferente. */
  isTextBodyDifferent: boolean;
}

function appendPath(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return path ? `${path}.${key}` : key;
  return `${path}[${JSON.stringify(key)}]`;
}

/** JSON → mapa caminho → valor (folhas em JSON; objeto/array vazio também é folha). */
export function flattenJsonFields(value: unknown): Map<string, string> {
  const fields = new Map<string, string>();
  const walk = (current: unknown, path: string) => {
    if (fields.size >= FLATTEN_FIELDS_MAX) return;
    if (Array.isArray(current) && current.length) {
      current.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (current !== null && typeof current === 'object' && Object.keys(current).length) {
      for (const [key, item] of Object.entries(current as Record<string, unknown>)) walk(item, appendPath(path, key));
    } else {
      fields.set(path || '$', JSON.stringify(current));
    }
  };
  walk(value, '');
  return fields;
}

function getDiffs(maps: Map<string, string>[]): EnvironmentValueDiff[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const map of maps) for (const name of map.keys()) if (!seen.has(name)) { seen.add(name); names.push(name); }
  return names
    .map((name) => ({ name, values: maps.map((map) => map.get(name)) }))
    .filter((diff) => new Set(diff.values).size > 1);
}

function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** Compara as respostas dos ambientes (as que falharam entram como status 0 e sem body). */
export function compareEnvironmentResponses(responses: EnvironmentResponse[]): EnvironmentComparison {
  const results = responses.map((response) => response.result);
  const statuses = results.map((result) => (result.ok ? result.status : 0));
  const durations = results.map((result) => result.durationMs);
  const headerMaps = results.map((result) => {
    const map = new Map<string, string>();
    for (const header of result.headers) {
      const name = header.name.toLowerCase();
      if (VOLATILE_HEADERS.has(name)) continue;
      map.set(name, map.has(name) ? `${map.get(name)}, ${header.value}` : header.value);
    }
    return map;
  });
  const okResults = results.filter((result) => result.ok && !result.isBinary);
  const parsed = okResults.map((result) => parseJson(result.body));
  const isJsonBody = okResults.length > 0 && parsed.every((item) => item !== undefined);
  let fieldDiffs: EnvironmentValueDiff[] = [];
  if (isJsonBody) {
    const maps = results.map((result) => {
      const json = result.ok && !result.isBinary ? parseJson(result.body) : undefined;
      return json ? flattenJsonFields(json.value) : new Map<string, string>();
    });
    fieldDiffs = getDiffs(maps);
  }
  return {
    isStatusDifferent: new Set(statuses).size > 1,
    durationSpreadMs: durations.length ? Math.max(...durations) - Math.min(...durations) : 0,
    headerDiffs: getDiffs(headerMaps),
    isJsonBody,
    fieldDiffs: fieldDiffs.slice(0, ENVIRONMENT_FIELD_DIFFS_MAX),
    hiddenFieldDiffCount: Math.max(0, fieldDiffs.length - ENVIRONMENT_FIELD_DIFFS_MAX),
    isTextBodyDifferent: !isJsonBody && new Set(results.map((result) => result.body)).size > 1,
  };
}
