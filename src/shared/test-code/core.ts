/**
 * Partes comuns dos geradores de código de teste (MSW, Playwright, Cypress, Puppeteer): a regra
 * vira um "plano" neutro (padrão da URL, condições, variantes da resposta por chamada, alterações
 * da requisição) e cada ferramenta só escreve esse plano no seu dialeto. Módulo puro (sem DOM nem
 * chrome.*): testado em tests/test-code-export.test.ts, que executa a saída com dublês das APIs.
 */
import { parseJsonPath, parsePatchValue } from '../body-transform';
import { isFileBodyText } from '../file-body';
import { decodeBase64ToBytes } from '../base64';
import { t } from '../i18n';
import { convertWildcardToRegex } from '../match';
import type { BodyAction, HeaderEntry, NameValueOperation, NetworkFailureReason, Rule, RuleGroup } from '../types';

export type TestCodeTool = 'msw' | 'playwright' | 'cypress' | 'puppeteer';

export const TEST_CODE_TOOLS: readonly TestCodeTool[] = ['msw', 'playwright', 'cypress', 'puppeteer'];

/** Nome próprio da ferramenta (não traduz). */
export const TEST_CODE_TOOL_NAMES: Record<TestCodeTool, string> = {
  msw: 'MSW', playwright: 'Playwright', cypress: 'Cypress', puppeteer: 'Puppeteer',
};

export interface TestCodeOptions {
  /** Grupos das regras (variáveis `{{vars.x}}` e nome no comentário). */
  groups?: RuleGroup[];
  /** Data no cabeçalho do arquivo (padrão: agora). Fixa nos testes. */
  generatedAt?: string;
}

export interface GeneratedTestCode {
  tool: TestCodeTool;
  fileName: string;
  code: string;
  /** Regras que entraram no arquivo. */
  ruleCount: number;
  /** Regras que ficaram de fora (sem equivalente na ferramenta), com o motivo. */
  skipped: Array<{ name: string; reason: string }>;
  /** Quantos avisos "sem equivalente" foram escritos como comentário no código. */
  noteCount: number;
}

// ───────────────────────────── plano neutro da regra ─────────────────────────────

/** Transformação de um body em texto (requisição ou resposta real). */
export type TextTransform =
  | { type: 'replace'; content: string }
  | { type: 'jsonPatch'; operations: Array<{ path: string[]; op: 'set' | 'remove'; value?: unknown }> }
  | { type: 'regex'; pattern: string; flags: string; replacement: string };

/** Body do mock: texto pronto ou bytes (arquivo binário, em base64). */
export type MockBody = { kind: 'text'; text: string } | { kind: 'base64'; base64: string } | { kind: 'none' };

export type ResponseVariant =
  | { kind: 'mock'; status: number; body: MockBody; delayMs: number }
  | { kind: 'fail'; reason: NetworkFailureReason; delayMs: number }
  | { kind: 'modify'; status?: number; bodyTransform?: TextTransform; delayMs: number };

export interface RequestPlan {
  /** Regex do padrão (só quando o padrão da regra é regex): troca o trecho com $1, $2. */
  redirectPattern?: string;
  redirectUrl?: string;
  headers: NameValueOperation[];
  queryParams: NameValueOperation[];
  bodyTransform?: TextTransform;
}

export interface RulePlan {
  /** Índice da regra no arquivo (1, 2…), para nomes de variáveis. */
  index: number;
  name: string;
  /** Fonte da regex do padrão de URL (a ferramenta decide como escrever). */
  urlRegexSource: string;
  /** Métodos em maiúsculas; vazio = qualquer. */
  methods: string[];
  conditions: {
    bodyContains?: string;
    graphqlOperation?: string;
    requestHeaders: Array<{ name: string; value: string }>;
    queryParams: Array<{ name: string; value: string }>;
    hitLimit?: number;
    probability?: number;
  };
  /** Headers definidos na resposta (todos os passos). */
  responseHeaders: HeaderEntry[];
  /** `whenStatus` do modify (`500, 5xx`). */
  whenStatus?: string;
  /** A 1ª chamada usa variants[0], a 2ª variants[1]… */
  variants: ResponseVariant[];
  /** Depois do último passo: recomeça (true) ou repete o último (false). */
  isSequenceLooping: boolean;
  request?: RequestPlan;
  /** O que não tem equivalente: vira comentário no código. */
  notes: string[];
  /** A regra está desligada no WebHuttBr (vai mesmo assim, com aviso). */
  isDisabled: boolean;
}

function escapeRegexText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Regex (fonte) equivalente ao casamento de URL da regra. */
export function getUrlRegexSource(match: Rule['match']): string {
  switch (match.matchType) {
    case 'contains': return escapeRegexText(match.url);
    case 'startsWith': return `^${escapeRegexText(match.url)}`;
    case 'equals': return `^${escapeRegexText(match.url)}$`;
    case 'wildcard': return convertWildcardToRegex(match.url);
    case 'regex': return match.url;
  }
}

/** Literal de regex em JS/TS (`/…/`), com `/` e quebras de linha escapados. */
export function toRegexLiteral(source: string): string {
  let out = '';
  let isEscaped = false;
  let isInClass = false;
  for (const char of source) {
    if (isEscaped) {
      out += char;
      isEscaped = false;
      continue;
    }
    if (char === '\\') { out += char; isEscaped = true; continue; }
    if (char === '[') isInClass = true;
    else if (char === ']') isInClass = false;
    if (char === '/' && !isInClass) out += '\\/';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else out += char;
  }
  return `/${out || '(?:)'}/`;
}

/** Valor como literal JS (texto, número, objeto). */
export function toLiteral(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined';
}

/** Troca `{{vars.nome}}` pelas variáveis do grupo (o que mais sobrar fica e ganha aviso). */
function resolveGroupVariables(text: string, variables: HeaderEntry[] | undefined): string {
  if (!variables?.length) return text;
  return text.replace(/\{\{\s*vars\.([\w-]+)\s*\}\}/g, (whole, name: string) => variables.find((v) => v.name === name)?.value ?? whole);
}

interface PlanContext {
  rule: Rule;
  group?: RuleGroup;
  notes: Set<string>;
}

function prepareText(text: string, context: PlanContext): string {
  if (!context.rule.templatesEnabled) return text;
  const resolved = resolveGroupVariables(text, context.group?.variables);
  if (/\{\{[^}]+\}\}/.test(resolved)) context.notes.add(t('testCode.note.templates'));
  return resolved;
}

function convertBodyToTransform(body: BodyAction, context: PlanContext, where: 'request' | 'response'): TextTransform | undefined {
  switch (body.type) {
    case 'none': return undefined;
    case 'replace': return { type: 'replace', content: prepareText(body.content, context) };
    case 'jsonPatch':
      return {
        type: 'jsonPatch',
        operations: body.operations.filter((op) => op.path.trim()).map((op) => ({
          path: parseJsonPath(op.path), op: op.op,
          ...(op.op === 'set' ? { value: parsePatchValue(op.value === undefined ? undefined : prepareText(op.value, context)) } : {}),
        })),
      };
    case 'regex': return { type: 'regex', pattern: body.pattern, flags: body.flags, replacement: prepareText(body.replacement, context) };
    case 'file':
      if (where === 'response' && isFileBodyText(body)) return { type: 'replace', content: new TextDecoder().decode(decodeBase64ToBytes(body.dataBase64)) };
      context.notes.add(t('testCode.note.binaryFile', { name: body.name }));
      return undefined;
    case 'script':
      context.notes.add(t('testCode.note.script'));
      return undefined;
    case 'graphqlSchema':
      context.notes.add(t('testCode.note.graphqlSchema'));
      return undefined;
  }
}

function convertBodyToMockBody(body: BodyAction, context: PlanContext): MockBody {
  if (body.type === 'file' && !isFileBodyText(body)) return { kind: 'base64', base64: body.dataBase64 };
  if (body.type === 'jsonPatch' || body.type === 'regex') {
    // Mock não tem resposta real para alterar: o motor parte de um body vazio.
    context.notes.add(t('testCode.note.mockTransform'));
    return { kind: 'none' };
  }
  const transform = convertBodyToTransform(body, context, 'response');
  return transform?.type === 'replace' ? { kind: 'text', text: transform.content } : { kind: 'none' };
}

function buildVariant(
  mode: Rule['mode'], status: number | undefined, body: BodyAction, delayMs: number, failureReason: NetworkFailureReason | undefined,
  context: PlanContext,
): ResponseVariant {
  if (mode === 'fail') return { kind: 'fail', reason: failureReason ?? 'failed', delayMs };
  if (mode === 'mock') return { kind: 'mock', status: status ?? 200, body: convertBodyToMockBody(body, context), delayMs };
  return { kind: 'modify', ...(status ? { status } : {}), bodyTransform: convertBodyToTransform(body, context, 'response'), delayMs };
}

function buildRequestPlan(rule: Rule, context: PlanContext): RequestPlan | undefined {
  const changes = rule.request;
  if (!changes || !(rule.mode === 'modify' || rule.sequence?.steps.some((step) => step.mode === 'modify'))) return undefined;
  const headers = changes.headers.filter((op) => op.name.trim()).map((op) => ({ ...op, value: prepareText(op.value, context) }));
  if (changes.userAgent?.trim()) headers.push({ op: 'set', name: 'User-Agent', value: changes.userAgent.trim() });
  if (changes.cookies?.some((op) => op.name.trim())) context.notes.add(t('testCode.note.requestCookies'));
  const redirect = prepareText(changes.redirectUrl.trim(), context);
  const plan: RequestPlan = {
    ...(redirect ? (rule.match.matchType === 'regex' ? { redirectPattern: rule.match.url, redirectUrl: redirect } : { redirectUrl: redirect }) : {}),
    headers,
    queryParams: changes.queryParams.filter((op) => op.name.trim()).map((op) => ({ ...op, value: prepareText(op.value, context) })),
    bodyTransform: convertBodyToTransform(changes.body, context, 'request'),
  };
  const isEmpty = !plan.redirectUrl && !plan.headers.length && !plan.queryParams.length && !plan.bodyTransform;
  return isEmpty ? undefined : plan;
}

/**
 * Plano da regra, ou o motivo de ela ficar de fora (WebSocket/SSE, mock com memória, padrão
 * inválido): nesses casos não há como escrever algo que se comporte igual.
 */
export function buildRulePlan(rule: Rule, index: number, groups: RuleGroup[] = []): RulePlan | { skipReason: string } {
  if (rule.mode === 'stream') return { skipReason: t('testCode.skip.stream') };
  if (rule.crud) return { skipReason: t('testCode.skip.crud') };
  if (!rule.match.url.trim()) return { skipReason: t('testCode.skip.noUrl') };
  const urlRegexSource = getUrlRegexSource(rule.match);
  try {
    new RegExp(urlRegexSource);
  } catch {
    return { skipReason: t('testCode.skip.invalidRegex') };
  }
  const group = rule.groupId ? groups.find((g) => g.id === rule.groupId) : undefined;
  const context: PlanContext = { rule, group, notes: new Set() };
  if (rule.scope.type !== 'global') context.notes.add(t('testCode.note.scope'));
  if (rule.rateLimit) context.notes.add(t('testCode.note.rateLimit'));
  if (rule.breakpoint && (rule.breakpoint.onRequest || rule.breakpoint.onResponse)) context.notes.add(t('testCode.note.breakpoint'));
  if (rule.response.throttleKbps) context.notes.add(t('testCode.note.throttle'));
  if (rule.response.setCookies?.length) {
    context.notes.add(t('testCode.note.setCookies', {
      cookies: rule.response.setCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
    }));
  }
  const variants: ResponseVariant[] = [
    buildVariant(rule.mode, rule.response.status, rule.response.body, rule.delayMs, rule.failureReason, context),
    ...(rule.sequence?.steps ?? []).map((step) => buildVariant(step.mode, step.status, step.body, step.delayMs, step.failureReason, context)),
  ];
  const match = rule.match;
  return {
    index,
    name: rule.name || t('testCode.unnamedRule'),
    urlRegexSource,
    methods: match.methods.map((method) => method.toUpperCase()),
    conditions: {
      ...(match.bodyContains ? { bodyContains: match.bodyContains } : {}),
      ...(match.graphqlOperation ? { graphqlOperation: match.graphqlOperation } : {}),
      requestHeaders: (match.requestHeaders ?? []).filter((c) => c.name.trim()),
      queryParams: (match.queryParams ?? []).filter((c) => c.name.trim()),
      ...(match.hitLimit ? { hitLimit: match.hitLimit } : {}),
      ...(match.probability && match.probability < 100 ? { probability: match.probability } : {}),
    },
    responseHeaders: rule.response.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), value: prepareText(h.value, context) })),
    ...(rule.mode === 'modify' && rule.response.whenStatus?.trim() ? { whenStatus: rule.response.whenStatus.trim() } : {}),
    variants,
    isSequenceLooping: rule.sequence?.loop ?? false,
    request: buildRequestPlan(rule, context),
    notes: [...context.notes],
    isDisabled: !rule.enabled,
  };
}

/** Precisa contar as chamadas (sequência ou limite de chamadas)? */
export function isCallCounterNeeded(plan: RulePlan): boolean {
  return plan.variants.length > 1 || plan.conditions.hitLimit !== undefined;
}

/** Expressão da posição da variante (1 = a da regra) a partir de `call` (chamada nº). */
export function getVariantPositionExpression(plan: RulePlan, callVariable: string): string {
  const total = plan.variants.length;
  return plan.isSequenceLooping ? `((${callVariable} - 1) % ${total}) + 1` : `Math.min(${callVariable}, ${total})`;
}

/** Headers como objeto literal (`{ "a": "b" }`), com Content-Type de JSON quando o body é JSON. */
export function getMockHeaders(plan: RulePlan, body: MockBody): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const header of plan.responseHeaders) headers[header.name] = header.value;
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
  if (!hasContentType && body.kind === 'text' && isJsonText(body.text)) headers['Content-Type'] = 'application/json';
  return headers;
}

function isJsonText(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** O plano altera a resposta real (status, headers, body)? Senão, o modify só mexe na requisição. */
export function isResponseChangedByModify(plan: RulePlan, variant: Extract<ResponseVariant, { kind: 'modify' }>): boolean {
  return variant.status !== undefined || !!variant.bodyTransform || plan.responseHeaders.length > 0;
}

// ───────────────────────────── escrita do código ─────────────────────────────

/** Acumula linhas com recuo. */
export class CodeWriter {
  private readonly lines: string[] = [];
  private depth = 0;

  line(text = ''): this {
    this.lines.push(text ? '  '.repeat(this.depth) + text : '');
    return this;
  }

  comment(text: string): this {
    for (const part of text.split('\n')) this.line(`// ${part}`);
    return this;
  }

  /** `open` com `{` no fim, o corpo recuado e `close` (padrão `}`). */
  block(open: string, body: () => void, close = '}'): this {
    this.line(open);
    this.depth++;
    body();
    this.depth--;
    this.line(close);
    return this;
  }

  indent(body: () => void): this {
    this.depth++;
    body();
    this.depth--;
    return this;
  }

  toString(): string {
    return `${this.lines.join('\n')}\n`;
  }
}

/** Ajudantes que o código gerado usa (escritos uma vez no fim do arquivo, só os usados). */
export type HelperName = 'wait' | 'matchesValue' | 'getGraphqlOperationNames' | 'applyJsonPatch' | 'isStatusAccepted';

export const HELPER_CODE: Record<HelperName, string> = {
  wait: `function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}`,
  matchesValue: `/** Valor vazio = só precisa existir; \`*\` é curinga (\`Bearer *\`). */
function matchesValue(actual: string | null | undefined, expected: string): boolean {
  if (actual === null || actual === undefined) return false;
  if (!expected) return true;
  const pattern = expected.split('*').map((part) => part.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&')).join('.*');
  return new RegExp(\`^\${pattern}$\`).test(actual);
}`,
  getGraphqlOperationNames: `function getGraphqlOperationNames(url: string, bodyText: string): string[] {
  const fromQuery = (query: unknown) => (typeof query === 'string' ? /^\\s*(?:query|mutation|subscription)\\s+(\\w+)/.exec(query)?.[1] : undefined);
  const names: string[] = [];
  const params = new URL(url).searchParams;
  const fromUrl = params.get('operationName') || fromQuery(params.get('query'));
  if (fromUrl) names.push(fromUrl);
  try {
    const parsed: any = JSON.parse(bodyText);
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const name = item?.operationName || fromQuery(item?.query);
      if (name) names.push(name);
    }
  } catch {
    // body que não é JSON
  }
  return names;
}`,
  applyJsonPatch: `type JsonPatchStep = { path: string[]; op: 'set' | 'remove'; value?: unknown };

/** Altera campos do JSON pelo caminho (como o JSON patch do WebHuttBr). Texto que não é JSON segue igual. */
function applyJsonPatch(text: string, operations: JsonPatchStep[]): string {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  for (const { path, op, value } of operations) {
    if (path.length === 0) {
      if (op === 'set') data = value;
      continue;
    }
    let target = data;
    for (const key of path.slice(0, -1)) {
      if (target[key] === null || typeof target[key] !== 'object') {
        if (op === 'remove') { target = undefined; break; }
        target[key] = {};
      }
      target = target[key];
    }
    if (target === undefined || target === null || typeof target !== 'object') continue;
    const last = path[path.length - 1];
    if (op === 'remove') {
      if (Array.isArray(target)) target.splice(Number(last), 1);
      else delete target[last];
    } else {
      target[last] = value;
    }
  }
  return JSON.stringify(data);
}`,
  isStatusAccepted: `/** "500, 502-504, 5xx": só altera a resposta com um destes status. */
function isStatusAccepted(status: number, filter: string): boolean {
  return filter.split(',').map((part) => part.trim().toLowerCase()).some((part) => {
    if (/^\\dxx$/.test(part)) return Math.floor(status / 100) === Number(part[0]);
    const [from, to] = part.split('-').map(Number);
    return to ? status >= from && status <= to : status === from;
  });
}`,
};

/** Expressão que aplica a transformação ao texto em `variable` (devolve o texto novo). */
export function getTransformExpression(transform: TextTransform, variable: string, helpers: Set<HelperName>): string {
  switch (transform.type) {
    case 'replace': return toLiteral(transform.content);
    case 'regex': return `${variable}.replace(new RegExp(${toLiteral(transform.pattern)}, ${toLiteral(transform.flags)}), ${toLiteral(transform.replacement)})`;
    case 'jsonPatch':
      helpers.add('applyJsonPatch');
      return `applyJsonPatch(${variable}, ${toLiteral(transform.operations)})`;
  }
}

/** Acesso aos dados da requisição no dialeto de cada ferramenta. */
export interface RequestAccessors {
  method: string;
  url: string;
  /** Header pelo nome em minúsculas. */
  header: (lowerName: string) => string;
  /** Expressão do body em texto (pode ter `await`). */
  bodyText: string;
  /** Sai sem tratar (a próxima regra ou a rede responde). */
  skip: string;
}

/** Condições extras da regra (métodos, body, GraphQL, headers, query, limite, chance) como `if (…) skip`. */
export function writeConditions(writer: CodeWriter, plan: RulePlan, access: RequestAccessors, helpers: Set<HelperName>, options: {
  callCounter: string; isMethodChecked: boolean;
}): void {
  if (options.isMethodChecked && plan.methods.length) {
    writer.line(`if (!${toLiteral(plan.methods)}.includes(${access.method})) ${access.skip}`);
  }
  const { conditions } = plan;
  if (conditions.bodyContains !== undefined || conditions.graphqlOperation !== undefined) {
    writer.line(`const requestBody = ${access.bodyText};`);
    if (conditions.bodyContains !== undefined) writer.line(`if (!requestBody.includes(${toLiteral(conditions.bodyContains)})) ${access.skip}`);
    if (conditions.graphqlOperation !== undefined) {
      helpers.add('getGraphqlOperationNames');
      writer.line(`if (!getGraphqlOperationNames(${access.url}, requestBody).includes(${toLiteral(conditions.graphqlOperation)})) ${access.skip}`);
    }
  }
  for (const condition of conditions.requestHeaders) {
    helpers.add('matchesValue');
    writer.line(`if (!matchesValue(${access.header(condition.name.trim().toLowerCase())}, ${toLiteral(condition.value)})) ${access.skip}`);
  }
  if (conditions.queryParams.length) {
    writer.line(`const query = new URL(${access.url}).searchParams;`);
    for (const condition of conditions.queryParams) {
      helpers.add('matchesValue');
      writer.line(`if (!matchesValue(query.get(${toLiteral(condition.name.trim())}), ${toLiteral(condition.value)})) ${access.skip}`);
    }
  }
  if (conditions.probability !== undefined) {
    writer.comment(t('testCode.comment.probability', { percent: conditions.probability }));
    writer.line(`if (Math.random() * 100 >= ${conditions.probability}) ${access.skip}`);
  }
  if (isCallCounterNeeded(plan)) {
    if (conditions.hitLimit !== undefined) {
      writer.comment(t('testCode.comment.hitLimit', { count: conditions.hitLimit }));
      writer.line(`if (${options.callCounter} >= ${conditions.hitLimit}) ${access.skip}`);
    }
    writer.line(`const call = ++${options.callCounter};`);
  }
}

/**
 * Escreve as variantes da sequência: `if (position === 2) { … }` para cada passo e a da regra
 * por último (sem if). `writeVariant` escreve uma variante e precisa terminar com return.
 */
export function writeVariants(writer: CodeWriter, plan: RulePlan, writeVariant: (variant: ResponseVariant) => void): void {
  if (plan.variants.length > 1) {
    writer.comment(t(plan.isSequenceLooping ? 'testCode.comment.sequenceLoop' : 'testCode.comment.sequence', { count: plan.variants.length }));
    writer.line(`const position = ${getVariantPositionExpression(plan, 'call')};`);
    plan.variants.slice(1).forEach((variant, i) => {
      writer.block(`if (position === ${i + 2}) {`, () => writeVariant(variant));
    });
  }
  writeVariant(plan.variants[0]);
}

/** Cabeçalho do arquivo e os avisos de cada regra. */
export function writeFileHeader(writer: CodeWriter, tool: TestCodeTool, ruleCount: number, generatedAt: string): void {
  writer.comment(t('testCode.comment.header', { tool: TEST_CODE_TOOL_NAMES[tool], count: ruleCount, date: generatedAt }));
  writer.comment(t('testCode.comment.firstWins'));
}

export function writeRuleHeader(writer: CodeWriter, plan: RulePlan): void {
  writer.line();
  writer.comment(`── ${t('testCode.comment.rule', { index: plan.index, name: plan.name.replace(/\n/g, ' ') })} ──`);
  if (plan.isDisabled) writer.comment(t('testCode.note.disabled'));
  for (const note of plan.notes) writer.comment(`${t('testCode.comment.noEquivalent')} ${note}`);
}

export function writeHelpers(writer: CodeWriter, helpers: Set<HelperName>): void {
  const order: HelperName[] = ['wait', 'matchesValue', 'getGraphqlOperationNames', 'applyJsonPatch', 'isStatusAccepted'];
  for (const name of order) {
    if (!helpers.has(name)) continue;
    writer.line();
    for (const line of HELPER_CODE[name].split('\n')) writer.line(line);
  }
}

/** Planos das regras e as que ficaram de fora. */
export function buildRulePlans(rules: Rule[], groups: RuleGroup[]): { plans: RulePlan[]; skipped: GeneratedTestCode['skipped'] } {
  const plans: RulePlan[] = [];
  const skipped: GeneratedTestCode['skipped'] = [];
  for (const rule of rules) {
    const plan = buildRulePlan(rule, plans.length + 1, groups);
    if ('skipReason' in plan) skipped.push({ name: rule.name || t('testCode.unnamedRule'), reason: plan.skipReason });
    else plans.push(plan);
  }
  return { plans, skipped };
}

/** Nome do motivo da falha em cada ferramenta (o `hang` é tratado à parte). */
export const CHROMIUM_ABORT_REASONS: Record<Exclude<NetworkFailureReason, 'hang'>, string> = {
  failed: 'failed', offline: 'internetdisconnected', timeout: 'timedout', refused: 'connectionrefused', blocked: 'blockedbyclient',
};
