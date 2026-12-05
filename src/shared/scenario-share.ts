/**
 * Compartilhar um cenário por link: o grupo e as regras vão comprimidos (deflate) e em base64url
 * no FRAGMENTO de `https://web.huttbr.com/importar#…` — o fragmento não vai ao servidor. Quem abre
 * o link com a extensão instalada vê o que vem e confirma antes de importar (share-import.ts no
 * site, shared-scenario-import.ts no service worker, scenario-share-dialog.ts no painel).
 *
 * Módulo sem DOM nem chrome.*: testado em tests/scenario-share.test.ts.
 */
import { convertImportedDataToGraphqlSchemas } from './graphql-mock';
import { getGraphqlSchemaIdsUsedByRule } from './graphql-schema-rules';
import { convertImportedDataToRule } from './rule-validation';
import { isSensitiveHeaderName, maskSensitiveHeaders, maskSensitiveText, REDACTED_VALUE } from './sensitive-data';
import { createGroup } from './storage';
import { isSharePayload, SHARE_LINK_BASE_URL, SHARE_LINK_MAX_LENGTH, SHARE_PAYLOAD_PREFIX } from './scenario-share-link';
import type { BodyAction, GraphqlSchema, HeaderEntry, NameValueOperation, Rule, RuleGroup } from './types';

export {
  isSharePayload, SHARE_IMPORT_PAGE_PATTERN, SHARE_LINK_BASE_URL, SHARE_LINK_MAX_LENGTH, SHARE_LINK_WARN_LENGTH, SHARE_PAYLOAD_PREFIX,
} from './scenario-share-link';
export const SHARE_FORMAT = 'webhuttbr-share';
/** Teto do JSON descomprimido (protege contra "bomba" de compressão num link forjado). */
export const SHARE_JSON_MAX_BYTES = 5 * 1024 * 1024;

export interface SharedScenario {
  format: typeof SHARE_FORMAT;
  version: 1;
  createdAt: string;
  /** Nome e variáveis do grupo de origem (regra avulsa: nome da regra). */
  group: { name: string; variables?: HeaderEntry[] };
  rules: Rule[];
  graphqlSchemas?: GraphqlSchema[];
  /** A máscara LGPD foi aplicada (valores de credencial e CPF trocados por ••••••). */
  isMasked: boolean;
}

// ───────────────────────────── montar o cenário ─────────────────────────────

function maskBody(body: BodyAction): BodyAction {
  switch (body.type) {
    case 'replace': return { ...body, content: maskSensitiveText(body.content) };
    case 'jsonPatch':
      return { ...body, operations: body.operations.map((op) => (op.value === undefined ? op : { ...op, value: maskSensitiveText(op.value) })) };
    case 'regex': return { ...body, replacement: maskSensitiveText(body.replacement) };
    default: return body;
  }
}

/**
 * Valor de header mascarado só com ASCII: o `••••••` da máscara não é aceito num header HTTP (o
 * fetch lança e a regra deixaria de valer em silêncio). No body continua `••••••`.
 */
export const SHARE_REDACTED_HEADER_VALUE = 'REDACTED';

function toHeaderSafeValue(value: string): string {
  return value.split(REDACTED_VALUE).join(SHARE_REDACTED_HEADER_VALUE);
}

function maskHeaderEntries(headers: HeaderEntry[]): HeaderEntry[] {
  return maskSensitiveHeaders(headers).map((h) => ({ ...h, value: toHeaderSafeValue(h.value) }));
}

function maskOperations(operations: NameValueOperation[]): NameValueOperation[] {
  return operations.map((op) => ({
    ...op, value: toHeaderSafeValue(isSensitiveHeaderName(op.name) && op.value ? REDACTED_VALUE : maskSensitiveText(op.value)),
  }));
}

/** Regra com a máscara LGPD nos valores que a página recebe ou que saem na requisição. */
export function maskRuleForShare(rule: Rule): Rule {
  const masked: Rule = {
    ...rule,
    response: { ...rule.response, headers: maskHeaderEntries(rule.response.headers), body: maskBody(rule.response.body) },
  };
  if (rule.request) {
    masked.request = {
      ...rule.request, headers: maskOperations(rule.request.headers), queryParams: maskOperations(rule.request.queryParams),
      body: maskBody(rule.request.body), ...(rule.request.cookies ? { cookies: maskOperations(rule.request.cookies) } : {}),
    };
  }
  if (rule.sequence) masked.sequence = { ...rule.sequence, steps: rule.sequence.steps.map((step) => ({ ...step, body: maskBody(step.body) })) };
  if (rule.response.setCookies) masked.response.setCookies = rule.response.setCookies.map((cookie) => ({ ...cookie, value: SHARE_REDACTED_HEADER_VALUE }));
  return masked;
}

/**
 * Regra como vai no link: sem o cURL guardado (pode ter credencial de outro site e não é preciso
 * para o cenário), sem o vínculo com a aba (não vale em outro navegador) e sem os dados de runtime.
 */
function prepareRuleForShare(rule: Rule, isMaskEnabled: boolean): Rule {
  const {
    curl: _curl, groupVariables: _groupVariables, environmentVariables: _environmentVariables, graphqlSchemas: _graphqlSchemas, ...rest
  } = rule;
  const scope = rule.scope.type === 'tab' ? { type: 'global' as const } : rule.scope;
  const prepared: Rule = { ...rest, scope };
  return isMaskEnabled ? maskRuleForShare(prepared) : prepared;
}

export function buildSharedScenario(options: {
  rules: Rule[];
  /** Nome do cenário: o do grupo, ou o da regra avulsa. */
  name: string;
  /** Variáveis do grupo de origem (`{{vars.x}}` nas regras). */
  variables?: HeaderEntry[];
  graphqlSchemas: GraphqlSchema[];
  isMaskEnabled: boolean;
  now?: Date;
}): SharedScenario {
  const usedSchemaIds = new Set(options.rules.flatMap(getGraphqlSchemaIdsUsedByRule));
  const graphqlSchemas = options.graphqlSchemas.filter((schema) => usedSchemaIds.has(schema.id));
  const variables = options.variables?.length
    ? (options.isMaskEnabled ? maskSensitiveHeaders(options.variables) : options.variables)
    : undefined;
  return {
    format: SHARE_FORMAT,
    version: 1,
    createdAt: (options.now ?? new Date()).toISOString(),
    group: { name: options.name, ...(variables ? { variables } : {}) },
    rules: options.rules.map((rule) => prepareRuleForShare(rule, options.isMaskEnabled)),
    ...(graphqlSchemas.length ? { graphqlSchemas } : {}),
    isMasked: options.isMaskEnabled,
  };
}

// ───────────────────────────── codificar e decodificar ─────────────────────────────

function encodeBytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new SharedScenarioError('tooLarge');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Cenário → texto do fragmento (`1.<deflate em base64url>`). */
export async function encodeSharedScenario(scenario: SharedScenario): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(scenario));
  const compressed = await readStreamBytes(new Blob([json]).stream().pipeThrough(new CompressionStream('deflate')), Number.MAX_SAFE_INTEGER);
  return SHARE_PAYLOAD_PREFIX + encodeBytesToBase64Url(compressed);
}

export function buildShareLink(payload: string): string {
  return `${SHARE_LINK_BASE_URL}#${payload}`;
}

export type SharedScenarioErrorCode = 'notShareLink' | 'tooLarge' | 'corrupted' | 'notScenario' | 'empty';

/** Erro com código (o painel traduz ao mostrar). */
export class SharedScenarioError extends Error {
  constructor(readonly code: SharedScenarioErrorCode) {
    super(code);
  }
}

/** Texto do fragmento (aceita o link inteiro ou só o que vem depois do `#`). */
export function getSharePayloadFromText(text: string): string {
  const trimmed = text.trim();
  const hashIndex = trimmed.indexOf('#');
  return hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : trimmed;
}

/** Fragmento → JSON cru (ainda não conferido). Lança SharedScenarioError. */
export async function decodeSharePayload(payload: string): Promise<unknown> {
  if (!isSharePayload(payload)) throw new SharedScenarioError('notShareLink');
  if (payload.length > SHARE_LINK_MAX_LENGTH) throw new SharedScenarioError('tooLarge');
  let bytes: Uint8Array;
  try {
    const compressed = decodeBase64UrlToBytes(payload.slice(SHARE_PAYLOAD_PREFIX.length));
    bytes = await readStreamBytes(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate')), SHARE_JSON_MAX_BYTES);
  } catch (error) {
    if (error instanceof SharedScenarioError) throw error;
    throw new SharedScenarioError('corrupted');
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SharedScenarioError('corrupted');
  }
}

// ───────────────────────────── conferir e importar ─────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Regra recebida, como a janela de confirmação mostra. */
export interface SharedRuleSummary {
  rule: Rule;
  /** Tem código JS (body `script` na resposta ou num passo da sequência): destacado e opcional. */
  hasScript: boolean;
}

export interface SharedScenarioPreview {
  groupName: string;
  variables: HeaderEntry[];
  rules: SharedRuleSummary[];
  graphqlSchemas: GraphqlSchema[];
  /** Regras malformadas que ficaram de fora na conferência. */
  invalidCount: number;
  isMasked: boolean;
  createdAt?: string;
}

function isRuleUsingScriptCode(rule: Rule): boolean {
  return rule.response.body.type === 'script'
    || !!rule.sequence?.steps.some((step) => step.body.type === 'script')
    || rule.stream?.incoming?.type === 'script';
}

/** JSON do link conferido campo a campo (cada regra pela mesma validação da importação de arquivo). */
export function convertSharedDataToPreview(data: unknown): SharedScenarioPreview {
  if (!isRecord(data) || data.format !== SHARE_FORMAT || !Array.isArray(data.rules)) throw new SharedScenarioError('notScenario');
  const group = isRecord(data.group) ? data.group : {};
  const groupName = typeof group.name === 'string' && group.name.trim() ? group.name.trim().slice(0, 200) : 'WebHuttBr';
  const variables = Array.isArray(group.variables)
    ? group.variables.filter((v): v is HeaderEntry => isRecord(v) && typeof v.name === 'string' && typeof v.value === 'string' && !!v.name.trim())
      .map((v) => ({ name: v.name.trim(), value: v.value }))
    : [];
  const rules: SharedRuleSummary[] = [];
  let invalidCount = 0;
  for (const item of data.rules) {
    const rule = convertImportedDataToRule(item);
    if (!rule) {
      invalidCount++;
      continue;
    }
    // Vínculo com aba não vale em outro navegador (o link nunca leva, mas um link forjado poderia).
    if (rule.scope.type === 'tab') rule.scope = { type: 'global' };
    delete rule.curl;
    rules.push({ rule, hasScript: isRuleUsingScriptCode(rule) });
  }
  if (rules.length === 0) throw new SharedScenarioError('empty');
  return {
    groupName, variables, rules, invalidCount,
    graphqlSchemas: convertImportedDataToGraphqlSchemas(data.graphqlSchemas),
    isMasked: data.isMasked === true,
    ...(typeof data.createdAt === 'string' ? { createdAt: data.createdAt } : {}),
  };
}

/**
 * Grupo novo DESLIGADO (ligar regras de outra pessoa é decisão de quem recebe) com as regras
 * escolhidas; as com código JS só entram se `isScriptIncluded`.
 */
export function buildSharedScenarioImport(preview: SharedScenarioPreview, options: { isScriptIncluded: boolean; groupName: string }): {
  group: RuleGroup; rules: Rule[]; skippedScriptCount: number;
} {
  const group: RuleGroup = {
    ...createGroup(options.groupName), enabled: false, ...(preview.variables.length ? { variables: preview.variables } : {}),
  };
  const accepted = preview.rules.filter((item) => options.isScriptIncluded || !item.hasScript);
  const now = Date.now();
  return {
    group,
    rules: accepted.map(({ rule }) => ({ ...rule, id: crypto.randomUUID(), groupId: group.id, createdAt: now, updatedAt: now })),
    skippedScriptCount: preview.rules.length - accepted.length,
  };
}
