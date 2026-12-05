/**
 * Comparar duas capturas (aba Gravações): casa as requisições por método + URL normalizada (ids no
 * caminho viram `:id` e a query sai, como a referência de contrato) e aponta o que só aparece numa
 * delas, status diferentes, tempos muito diferentes, formato do JSON diferente (inferência de
 * json-shape.ts) e headers relevantes diferentes. Puro (sem DOM, chrome.* nem i18n).
 */
import { compareJsonWithShape, getContractUrlPattern, inferJsonShapeFromSamples } from './json-shape';
import type { CapturedExchange, CapturedExchangeBodies, JsonShapeDiff } from './types';

export interface CompareSource {
  exchange: CapturedExchange;
  bodies?: CapturedExchangeBodies;
}

/**
 * Headers que mudam o comportamento da página ou do navegador (os outros variam a cada resposta:
 * date, etag, ids de rastreio…).
 */
export const COMPARED_RESPONSE_HEADERS = [
  'content-type', 'cache-control', 'access-control-allow-origin', 'access-control-allow-credentials',
  'access-control-allow-methods', 'access-control-allow-headers', 'content-security-policy', 'strict-transport-security',
  'x-frame-options', 'x-content-type-options', 'vary', 'location', 'www-authenticate', 'content-encoding',
] as const;

/** Amostras de JSON lidas por lado em cada requisição (o formato não precisa de todas). */
const JSON_SAMPLES_MAX = 20;

export interface CompareThresholds {
  /** "Muito mais lento": o tempo do lado B dividido pelo do A passa disso… */
  durationRatio: number;
  /** …e a diferença passa disso (ms), para 5 ms × 15 ms não virar alarme. */
  durationMinDeltaMs: number;
}

export const DEFAULT_COMPARE_THRESHOLDS: CompareThresholds = { durationRatio: 2, durationMinDeltaMs: 300 };

export type CompareRowKind = 'onlyA' | 'onlyB' | 'changed' | 'same';
export type CompareChange = 'status' | 'duration' | 'shape' | 'headers';

export interface CompareSide {
  count: number;
  /** Status distintos, em ordem crescente (0 = falhou sem resposta). */
  statuses: number[];
  /** Mediana do tempo (ms); ausente = nenhuma tinha tempo. */
  medianDurationMs?: number;
}

export interface CompareHeaderDiff {
  name: string;
  a?: string;
  b?: string;
}

export interface CompareRow {
  /** `GET https://api.exemplo.com/users/:id` (casamento). */
  key: string;
  method: string;
  urlPattern: string;
  kind: CompareRowKind;
  changes: CompareChange[];
  a?: CompareSide;
  b?: CompareSide;
  /** B mais lento (`slower`) ou mais rápido (`faster`) que A além do limite. */
  durationChange?: 'slower' | 'faster';
  /** Formato do JSON de B em relação ao de A (A é a referência). */
  shapeDiffs: JsonShapeDiff[];
  headerDiffs: CompareHeaderDiff[];
}

export interface CaptureCompareResult {
  rows: CompareRow[];
  counts: Record<CompareRowKind, number>;
}

/** Chave de casamento: método + URL com ids generalizados e sem query. */
export function getCompareRequestKey(method: string, url: string): { key: string; method: string; urlPattern: string } {
  const upper = method.toUpperCase();
  const { pattern } = getContractUrlPattern(url);
  return { key: `${upper} ${pattern}`, method: upper, urlPattern: pattern };
}

function getMedian(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function getSide(sources: CompareSource[]): CompareSide {
  const statuses = [...new Set(sources.map(({ exchange }) => exchange.response?.status ?? 0))].sort((a, b) => a - b);
  const durations = sources.map(({ exchange }) => exchange.durationMs).filter((value): value is number => typeof value === 'number');
  return { count: sources.length, statuses, medianDurationMs: getMedian(durations) };
}

/** Valor do header na 1ª resposta que tem resposta (nomes sem diferença de maiúsculas; repetidos juntos). */
function getHeaderValue(sources: CompareSource[], name: string): string | undefined {
  const response = sources.find(({ exchange }) => exchange.response)?.exchange.response;
  if (!response) return undefined;
  const values = response.headers.filter((header) => header.name.toLowerCase() === name).map((header) => header.value.trim());
  return values.length ? values.join(', ') : undefined;
}

function normalizeHeaderValue(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return name === 'content-type' ? value.toLowerCase().replace(/\s+/g, '') : value;
}

function getJsonSamples(sources: CompareSource[]): unknown[] {
  const samples: unknown[] = [];
  for (const { exchange, bodies } of sources) {
    if (samples.length >= JSON_SAMPLES_MAX) break;
    const text = bodies?.responseBody;
    if (!text || exchange.response?.bodyTruncated) continue;
    try {
      samples.push(JSON.parse(text));
    } catch {
      // Não é JSON: o formato não se aplica.
    }
  }
  return samples;
}

/** Diferenças de formato de B em relação a A (cada caminho/tipo de mudança uma vez). */
export function compareJsonSamples(samplesA: unknown[], samplesB: unknown[]): JsonShapeDiff[] {
  const shape = inferJsonShapeFromSamples(samplesA);
  if (!shape || samplesB.length === 0) return [];
  const seen = new Set<string>();
  const diffs: JsonShapeDiff[] = [];
  for (const sample of samplesB) {
    for (const diff of compareJsonWithShape(sample, shape)) {
      const id = `${diff.kind}\u0000${diff.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      diffs.push(diff);
    }
  }
  return diffs;
}

function groupByKey(sources: CompareSource[]): Map<string, { method: string; urlPattern: string; sources: CompareSource[] }> {
  const groups = new Map<string, { method: string; urlPattern: string; sources: CompareSource[] }>();
  for (const source of sources) {
    const { key, method, urlPattern } = getCompareRequestKey(source.exchange.request.method, source.exchange.request.url);
    let group = groups.get(key);
    if (!group) {
      group = { method, urlPattern, sources: [] };
      groups.set(key, group);
    }
    group.sources.push(source);
  }
  return groups;
}

/** Compara a captura A (referência) com a B. As linhas seguem a ordem de A; as que só existem em B vêm no fim. */
export function compareCaptures(
  sourcesA: CompareSource[], sourcesB: CompareSource[], thresholds: CompareThresholds = DEFAULT_COMPARE_THRESHOLDS,
): CaptureCompareResult {
  const groupsA = groupByKey(sourcesA.filter(({ exchange }) => !exchange.stream));
  const groupsB = groupByKey(sourcesB.filter(({ exchange }) => !exchange.stream));
  const keys = [...groupsA.keys(), ...[...groupsB.keys()].filter((key) => !groupsA.has(key))];
  const counts: Record<CompareRowKind, number> = { onlyA: 0, onlyB: 0, changed: 0, same: 0 };

  const rows = keys.map((key): CompareRow => {
    const groupA = groupsA.get(key);
    const groupB = groupsB.get(key);
    const base = { key, method: (groupA ?? groupB)!.method, urlPattern: (groupA ?? groupB)!.urlPattern };
    if (!groupA || !groupB) {
      const kind: CompareRowKind = groupA ? 'onlyA' : 'onlyB';
      counts[kind]++;
      return { ...base, kind, changes: [], ...(groupA ? { a: getSide(groupA.sources) } : { b: getSide(groupB!.sources) }), shapeDiffs: [], headerDiffs: [] };
    }
    const a = getSide(groupA.sources);
    const b = getSide(groupB.sources);
    const changes: CompareChange[] = [];
    if (a.statuses.join() !== b.statuses.join()) changes.push('status');

    let durationChange: CompareRow['durationChange'];
    if (a.medianDurationMs !== undefined && b.medianDurationMs !== undefined) {
      const delta = b.medianDurationMs - a.medianDurationMs;
      const slow = Math.max(a.medianDurationMs, b.medianDurationMs);
      const fast = Math.max(1, Math.min(a.medianDurationMs, b.medianDurationMs));
      if (Math.abs(delta) >= thresholds.durationMinDeltaMs && slow / fast >= thresholds.durationRatio) {
        durationChange = delta > 0 ? 'slower' : 'faster';
        changes.push('duration');
      }
    }

    const shapeDiffs = compareJsonSamples(getJsonSamples(groupA.sources), getJsonSamples(groupB.sources));
    if (shapeDiffs.length) changes.push('shape');

    const headerDiffs: CompareHeaderDiff[] = [];
    for (const name of COMPARED_RESPONSE_HEADERS) {
      const valueA = getHeaderValue(groupA.sources, name);
      const valueB = getHeaderValue(groupB.sources, name);
      if (normalizeHeaderValue(name, valueA) !== normalizeHeaderValue(name, valueB)) headerDiffs.push({ name, a: valueA, b: valueB });
    }
    if (headerDiffs.length) changes.push('headers');

    const kind: CompareRowKind = changes.length ? 'changed' : 'same';
    counts[kind]++;
    return { ...base, kind, changes, a, b, ...(durationChange ? { durationChange } : {}), shapeDiffs, headerDiffs };
  });
  return { rows, counts };
}

// ───────────────────────────── filtro e Markdown ─────────────────────────────

export type CompareFilter = 'differences' | 'all' | CompareRowKind;

export function isCompareRowVisible(row: CompareRow, filter: CompareFilter, search: string): boolean {
  if (filter === 'differences' && row.kind === 'same') return false;
  if (filter !== 'differences' && filter !== 'all' && row.kind !== filter) return false;
  const query = search.trim().toLowerCase();
  return !query || row.key.toLowerCase().includes(query);
}

/** Textos do Markdown (vêm traduzidos de quem chama). */
export interface CompareMarkdownLabels {
  title: string;
  summary: string;
  kindLabels: Record<CompareRowKind, string>;
  changeLabels: Record<CompareChange, string>;
  diffKindLabels: Record<JsonShapeDiff['kind'], string>;
  request: string;
  change: string;
  details: string;
  rootPath: string;
  none: string;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatSide(side: CompareSide | undefined): string {
  if (!side) return '—';
  const statuses = side.statuses.map((status) => (status === 0 ? '✕' : String(status))).join('/');
  return `${statuses}${side.medianDurationMs !== undefined ? ` · ${side.medianDurationMs} ms` : ''} · ${side.count}×`;
}

/** Linha de detalhe de uma requisição (status, tempo, formato, headers), para o Markdown e a tela. */
export function describeCompareRowDetails(row: CompareRow, labels: Pick<CompareMarkdownLabels, 'diffKindLabels' | 'rootPath'>): string[] {
  const details: string[] = [];
  for (const diff of row.shapeDiffs) {
    const types = [diff.expected, diff.actual].filter(Boolean).join(' → ');
    details.push(`\`${diff.path || labels.rootPath}\` ${labels.diffKindLabels[diff.kind]}${types ? ` (${types})` : ''}`);
  }
  for (const header of row.headerDiffs) details.push(`\`${header.name}\`: ${header.a ?? '—'} → ${header.b ?? '—'}`);
  return details;
}

/** Relatório em Markdown das linhas (as que o filtro mostra), com o resumo no topo. */
export function buildCompareMarkdown(rows: CompareRow[], nameA: string, nameB: string, labels: CompareMarkdownLabels): string {
  const lines = [
    `# ${labels.title}`,
    '',
    labels.summary,
    '',
    `| ${labels.request} | ${labels.change} | ${escapeMarkdownCell(nameA)} | ${escapeMarkdownCell(nameB)} | ${labels.details} |`,
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of rows) {
    const change = row.kind === 'changed' ? row.changes.map((item) => labels.changeLabels[item]).join(', ') : labels.kindLabels[row.kind];
    const details = describeCompareRowDetails(row, labels);
    lines.push(`| \`${escapeMarkdownCell(row.key)}\` | ${escapeMarkdownCell(change)} | ${formatSide(row.a)} | ${formatSide(row.b)} | ${
      details.length ? escapeMarkdownCell(details.join('; ')) : '—'} |`);
  }
  if (rows.length === 0) lines.push(`| ${labels.none} | | | | |`);
  return `${lines.join('\n')}\n`;
}
