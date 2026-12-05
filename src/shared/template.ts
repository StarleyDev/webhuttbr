/**
 * Variáveis {{…}} nos textos da regra (body, headers e alterações da requisição), trocadas a
 * cada requisição quando a regra liga `templatesEnabled`. Variável desconhecida fica como está:
 * um body com {{algo}} de outro sistema (Handlebars, Vue) não é estragado.
 */
import { parseJsonPath } from './body-transform';
import { type BrazilianNamedValues, resolveBrazilianVariable } from './br-data';
import type { BodyAction, HeaderEntry, NameValueOperation, Rule } from './types';

/** O que a regra sabe da requisição na hora de montar a resposta. */
export interface TemplateContext {
  url: string;
  method: string;
  headers: HeaderEntry[];
  /** Body da requisição em texto (undefined = sem body ou binário). */
  bodyText?: string;
  /** Número desta chamada para a regra (1 = primeira). */
  hitCount: number;
  /** Variáveis do grupo (`{{vars.nome}}`). Ausente = as da própria regra (`groupVariables`). */
  variables?: HeaderEntry[];
  /** Variáveis do ambiente ativo (`{{env.nome}}`). Ausente = as da própria regra (`environmentVariables`). */
  environmentVariables?: HeaderEntry[];
  /**
   * Dados brasileiros com rótulo já sorteados nesta resposta (`{{cpf#cliente}}` repete o mesmo CPF).
   * `renderRuleTemplates` cria um por resposta; ausente = cada `renderTemplate` sorteia de novo.
   */
  brazilianNamedValues?: BrazilianNamedValues;
}

/** Variáveis aceitas, para a ajuda do editor (o texto de cada uma fica no i18n). */
export const TEMPLATE_VARIABLES = [
  '{{now}}', '{{timestamp}}', '{{date +1d}}', '{{uuid}}', '{{randomInt 1 100}}', '{{randomName}}', '{{randomEmail}}', '{{hit}}',
  '{{request.method}}', '{{request.url}}', '{{request.path}}',
  '{{query.id}}', '{{header.authorization}}', '{{body.user.id}}', '{{vars.baseUrl}}', '{{env.baseUrl}}',
] as const;

const FIRST_NAMES = ['Ana', 'Bruno', 'Carla', 'Diego', 'Elisa', 'Felipe', 'Gabriela', 'Henrique', 'Isabela', 'João', 'Larissa', 'Marcos', 'Natália', 'Otávio', 'Paula', 'Rafael', 'Sofia', 'Thiago', 'Valéria', 'William'];
const LAST_NAMES = ['Silva', 'Souza', 'Oliveira', 'Santos', 'Pereira', 'Costa', 'Rodrigues', 'Almeida', 'Nascimento', 'Lima', 'Araújo', 'Ferreira', 'Carvalho', 'Gomes', 'Martins'];

/** Gerador de número em [0, 1): Math.random ou um sorteio com semente (mock de GraphQL). */
export type RandomSource = () => number;

function pickRandom<T>(items: readonly T[], random: RandomSource = Math.random): T {
  return items[Math.floor(random() * items.length)];
}

/** Primeiro nome, sobrenome e nome completo de exemplo ({{randomName}} e o mock de GraphQL). */
export function createRandomFirstName(random: RandomSource = Math.random): string {
  return pickRandom(FIRST_NAMES, random);
}

export function createRandomLastName(random: RandomSource = Math.random): string {
  return pickRandom(LAST_NAMES, random);
}

export function createRandomName(random: RandomSource = Math.random): string {
  return `${createRandomFirstName(random)} ${createRandomLastName(random)}`;
}

/** E-mail de exemplo ({{randomEmail}} e o mock de GraphQL). */
export function createRandomEmail(random: RandomSource = Math.random): string {
  return `${toEmailPart(createRandomFirstName(random))}.${toEmailPart(createRandomLastName(random))}${Math.floor(random() * 1000)}@exemplo.com`;
}

/** Sem acento e em minúsculas, para virar parte de um e-mail. */
function toEmailPart(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

const DATE_OFFSET_UNITS_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `{{date}}`, `{{date +1d}}`, `{{date -3h}}`: data em ISO deslocada. undefined = deslocamento inválido. */
function resolveDate(offset: string | undefined): string | undefined {
  if (!offset) return new Date().toISOString();
  const match = /^([+-])(\d+)([smhd])$/.exec(offset);
  if (!match) return undefined;
  const amount = Number(match[2]) * DATE_OFFSET_UNITS_MS[match[3]] * (match[1] === '-' ? -1 : 1);
  return new Date(Date.now() + amount).toISOString();
}

const TEMPLATE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** UUID v4. Com `random` (sorteio com semente), o mesmo sorteio dá o mesmo UUID. */
export function createUuid(random?: RandomSource): string {
  // randomUUID só existe em contexto seguro (https/localhost); páginas http usam o fallback.
  if (!random && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = random
    ? Uint8Array.from({ length: 16 }, () => Math.floor(random() * 256))
    : crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function getJsonValueAtPath(json: unknown, path: string): unknown {
  let current = json;
  for (const segment of parseJsonPath(path)) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Último body da requisição interpretado: uma regra com várias {{body.x}} (nos headers, no body, nos
 * cookies) lia o mesmo JSON uma vez por variável. O valor só é lido, nunca alterado.
 */
let lastParsedRequestBody: { text: string; json: unknown } | undefined;

/** JSON do body da requisição (lança erro se não for JSON, como o JSON.parse). */
function parseRequestBodyJson(text: string): unknown {
  if (lastParsedRequestBody?.text !== text) lastParsedRequestBody = { text, json: JSON.parse(text) };
  return lastParsedRequestBody.json;
}

function stringifyTemplateValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Valor de uma variável; undefined = variável desconhecida (o texto original fica). */
function resolveTemplateExpression(expression: string, context: TemplateContext): string | undefined {
  const [name, ...args] = expression.split(/\s+/);
  switch (name) {
    case 'now':
      return new Date().toISOString();
    case 'timestamp':
      return String(Date.now());
    case 'uuid':
      return createUuid();
    case 'hit':
      return String(context.hitCount);
    case 'date':
      return resolveDate(args[0]);
    case 'randomName':
      return createRandomName();
    case 'randomEmail':
      return createRandomEmail();
    case 'randomInt': {
      const min = Number(args[0] ?? 0);
      const max = Number(args[1] ?? 100);
      if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return undefined;
      return String(Math.floor(min + Math.random() * (max - min + 1)));
    }
  }

  // Dados brasileiros ({{cpf}}, {{cnpj.formatado}}, {{nome#cliente}}…): ver br-data.ts.
  const brazilianValue = resolveBrazilianVariable(expression, context.brazilianNamedValues);
  if (brazilianValue !== undefined) return brazilianValue;

  const dotIndex = name.indexOf('.');
  if (dotIndex < 0) return name === 'body' ? (context.bodyText ?? '') : undefined;
  const source = name.slice(0, dotIndex);
  const key = name.slice(dotIndex + 1);
  switch (source) {
    case 'request': {
      const url = parseUrl(context.url);
      if (key === 'method') return context.method;
      if (key === 'url') return context.url;
      if (key === 'path') return url?.pathname ?? '';
      if (key === 'host') return url?.host ?? '';
      if (key === 'origin') return url?.origin ?? '';
      return undefined;
    }
    case 'query':
      return parseUrl(context.url)?.searchParams.get(key) ?? '';
    case 'header':
      return context.headers.find((h) => h.name.toLowerCase() === key.toLowerCase())?.value ?? '';
    case 'vars':
      // Variável que o grupo não define fica como está: o erro aparece no texto, não some.
      return context.variables?.find((v) => v.name.trim() === key)?.value;
    case 'env':
      // Mesmo comportamento: sem ambiente ativo ou variável não definida, o texto fica como está.
      return context.environmentVariables?.find((v) => v.name.trim() === key)?.value;
    case 'body': {
      if (context.bodyText === undefined) return '';
      try {
        return stringifyTemplateValue(getJsonValueAtPath(parseRequestBodyJson(context.bodyText), key));
      } catch {
        return '';
      }
    }
    default:
      return undefined;
  }
}

export function renderTemplate(text: string, context: TemplateContext): string {
  if (!text.includes('{{')) return text;
  const fullContext = context.brazilianNamedValues ? context : { ...context, brazilianNamedValues: new Map() };
  return text.replace(TEMPLATE_PATTERN, (whole, expression: string) =>
    resolveTemplateExpression(expression, fullContext) ?? whole);
}

function renderBodyAction(action: BodyAction, context: TemplateContext): BodyAction {
  switch (action.type) {
    case 'none':
    case 'file':
    case 'graphqlSchema':
      // Mock de GraphQL: a semente depende da query; variáveis nos valores fixos não entram.
      return action;
    case 'replace':
      return { ...action, content: renderTemplate(action.content, context) };
    case 'regex':
      return { ...action, replacement: renderTemplate(action.replacement, context) };
    case 'script':
      // O código lê as variáveis por `context.env`/`context.vars`; {{…}} no código ficaria frágil.
      return action;
    case 'jsonPatch':
      return {
        ...action,
        operations: action.operations.map((op) => (op.value === undefined ? op : { ...op, value: renderTemplate(op.value, context) })),
      };
  }
}

function renderOperations(operations: NameValueOperation[], context: TemplateContext): NameValueOperation[] {
  return operations.map((op) => ({ ...op, value: renderTemplate(op.value, context) }));
}

/** Cópia da regra com as variáveis trocadas (a regra original não muda). Sem `templatesEnabled`, devolve a mesma. */
export function renderRuleTemplates<T extends Pick<Rule, 'response' | 'request' | 'templatesEnabled' | 'groupVariables' | 'environmentVariables'>>(
  rule: T,
  templateContext: TemplateContext,
): T {
  if (!rule.templatesEnabled) return rule;
  const context: TemplateContext = {
    ...templateContext,
    variables: templateContext.variables ?? rule.groupVariables,
    environmentVariables: templateContext.environmentVariables ?? rule.environmentVariables,
    // Um por resposta: {{cpf#cliente}} no header e no body é o mesmo CPF.
    brazilianNamedValues: templateContext.brazilianNamedValues ?? new Map(),
  };
  return {
    ...rule,
    response: {
      ...rule.response,
      headers: rule.response.headers.map((h) => ({ ...h, value: renderTemplate(h.value, context) })),
      body: renderBodyAction(rule.response.body, context),
      ...(rule.response.setCookies
        ? { setCookies: rule.response.setCookies.map((c) => ({ ...c, value: renderTemplate(c.value, context) })) }
        : {}),
    },
    ...(rule.request
      ? {
          request: {
            // Cookies e User-Agent também aceitam variáveis; o resto dos campos segue como está.
            ...rule.request,
            ...(rule.request.cookies ? { cookies: renderOperations(rule.request.cookies, context) } : {}),
            ...(rule.request.userAgent ? { userAgent: renderTemplate(rule.request.userAgent, context) } : {}),
            redirectUrl: renderTemplate(rule.request.redirectUrl, context),
            headers: renderOperations(rule.request.headers, context),
            queryParams: renderOperations(rule.request.queryParams, context),
            body: renderBodyAction(rule.request.body, context),
          },
        }
      : {}),
  };
}

// ───────────────────────────── validação de JSON com variáveis ─────────────────────────────

/** Valor neutro no lugar de cada {{…}}: vale tanto dentro de aspas quanto como número solto. */
const TEMPLATE_PLACEHOLDER_VALUE = '0';

/**
 * O texto é um JSON válido, considerando as variáveis {{…}} já trocadas? undefined = vazio ou
 * claramente não é JSON (não começa com `{` nem `[`): o editor não mostra selo.
 */
export function isJsonTextIgnoringTemplates(text: string): boolean | undefined {
  const replaced = text.replace(TEMPLATE_PATTERN, TEMPLATE_PLACEHOLDER_VALUE).trim();
  if (!replaced.startsWith('{') && !replaced.startsWith('[')) return undefined;
  try {
    JSON.parse(replaced);
    return true;
  } catch {
    return false;
  }
}
