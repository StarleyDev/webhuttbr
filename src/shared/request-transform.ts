/**
 * O lado da requisição: condições que olham o body (GraphQL, "body contém") e as alterações
 * antes de ela sair (redirecionar, headers, query, body). Usado pelos dois motores.
 */
import { applyBodyAction } from './body-transform';
import { applyCookieOperationsToHeaders, hasCookieOperations } from './cookies';
import { applyUserAgentToHeaders } from './user-agent';
import type { HeaderEntry, NameValueOperation, RequestChanges, Rule } from './types';

const GRAPHQL_OPERATION_PATTERN = /\b(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)/;

function getOperationNameFromQuery(query: unknown): string | undefined {
  return typeof query === 'string' ? GRAPHQL_OPERATION_PATTERN.exec(query)?.[1] : undefined;
}

/**
 * Nomes das operações GraphQL da requisição: `operationName` do body JSON (lote = vários) ou,
 * no GET, da query string. Sem `operationName`, usa o nome declarado na própria query.
 */
export function getGraphqlOperationNames(url: string, bodyText: string | undefined): string[] {
  const names: string[] = [];
  try {
    const params = new URL(url).searchParams;
    const name = params.get('operationName') || getOperationNameFromQuery(params.get('query'));
    if (name) names.push(name);
  } catch {
    // URL relativa ou inválida: só o body conta.
  }
  if (bodyText?.trim().match(/^[[{]/)) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (typeof item !== 'object' || item === null) continue;
        const operation = item as { operationName?: unknown; query?: unknown };
        const name = typeof operation.operationName === 'string' && operation.operationName
          ? operation.operationName
          : getOperationNameFromQuery(operation.query);
        if (name) names.push(name);
      }
    } catch {
      // Body que não é JSON: não é GraphQL por POST.
    }
  }
  return names;
}

/** A regra precisa ler o body da requisição para saber se casa? */
export function isRuleNeedingRequestBody(rule: Pick<Rule, 'match'>): boolean {
  return !!(rule.match.graphqlOperation?.trim() || rule.match.bodyContains);
}

/** Condições de body da regra (GraphQL e "body contém"). Sem condição, sempre casa. */
export function isRequestBodyConditionMatching(
  rule: Pick<Rule, 'match'>,
  request: { url: string; bodyText?: string },
): boolean {
  const operation = rule.match.graphqlOperation?.trim();
  if (operation && !getGraphqlOperationNames(request.url, request.bodyText).includes(operation)) return false;
  if (rule.match.bodyContains && !(request.bodyText ?? '').includes(rule.match.bodyContains)) return false;
  return true;
}

export function createEmptyRequestChanges(): RequestChanges {
  return { redirectUrl: '', headers: [], queryParams: [], body: { type: 'none' } };
}

/** Alguma alteração de requisição de fato preenchida? */
export function hasRequestChanges(changes: RequestChanges | undefined): changes is RequestChanges {
  return !!changes && (
    changes.redirectUrl.trim() !== ''
    || changes.headers.some((op) => op.name.trim())
    || changes.queryParams.some((op) => op.name.trim())
    || (changes.body.type !== 'none' && changes.body.type !== 'script')
    || hasCookieOperations(changes.cookies)
    || !!changes.userAgent?.trim()
  );
}

/** A lista de headers enviada muda? (headers, cookies, User-Agent ou body novo, que tira o Content-Length) */
export function isRequestHeaderListChanged(changes: RequestChanges): boolean {
  return changes.headers.some((op) => op.name.trim())
    || hasCookieOperations(changes.cookies)
    || !!changes.userAgent?.trim()
    || changes.body.type !== 'none';
}

/**
 * URL para onde a requisição vai. Com regex, troca só o trecho que casou (aceita $1…), o que
 * permite trocar o host e manter o caminho. Com "começa com", troca só o prefixo casado e mantém
 * o resto da URL. Nos outros tipos, `redirectUrl` é a URL inteira.
 */
export function buildRedirectUrl(match: Rule['match'], redirectUrl: string, url: string): string {
  const target = redirectUrl.trim();
  if (!target) return url;
  if (match.matchType === 'regex') {
    try {
      return url.replace(new RegExp(match.url), target);
    } catch {
      return url;
    }
  }
  if (match.matchType === 'startsWith' && match.url && url.startsWith(match.url)) {
    return target + url.slice(match.url.length);
  }
  return target;
}

/** Aplica set/remove numa lista nome/valor. Nome comparado sem caixa quando `ignoreCase`. */
export function applyNameValueOperations(entries: HeaderEntry[], operations: NameValueOperation[], ignoreCase: boolean): HeaderEntry[] {
  const isSameName = (a: string, b: string) => (ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b);
  let result = [...entries];
  for (const operation of operations) {
    const name = operation.name.trim();
    if (!name) continue;
    result = result.filter((entry) => !isSameName(entry.name, name));
    if (operation.op === 'set') result.push({ name, value: operation.value });
  }
  return result;
}

function applyQueryOperations(url: string, operations: NameValueOperation[]): string {
  if (!operations.some((op) => op.name.trim())) return url;
  try {
    const parsed = new URL(url);
    const params = applyNameValueOperations(
      [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value })), operations, false,
    );
    parsed.search = '';
    for (const param of params) parsed.searchParams.append(param.name, param.value);
    return parsed.toString();
  } catch {
    return url;
  }
}

export interface ChangedRequest {
  url: string;
  headers: HeaderEntry[];
  /** Body novo; undefined = manter o original. */
  bodyText?: string;
}

/**
 * Requisição depois das alterações da regra. `bodyText` é o body original em texto, usado
 * pelas ações que partem dele (jsonPatch, regex).
 */
export function applyRequestChanges(
  rule: Pick<Rule, 'match'>,
  changes: RequestChanges,
  request: { url: string; headers: HeaderEntry[]; bodyText?: string },
): ChangedRequest {
  const url = applyQueryOperations(buildRedirectUrl(rule.match, changes.redirectUrl, request.url), changes.queryParams);
  let headers = applyNameValueOperations(request.headers, changes.headers, true);
  headers = applyCookieOperationsToHeaders(headers, changes.cookies ?? []);
  headers = applyUserAgentToHeaders(headers, changes.userAgent);
  let bodyText: string | undefined;
  // Código JS só vale no body da resposta (a validação recusa no da requisição).
  if (changes.body.type !== 'none' && changes.body.type !== 'script') {
    bodyText = applyBodyAction(request.bodyText ?? '', changes.body);
    // O tamanho mudou: quem envia recalcula.
    headers = headers.filter((h) => h.name.toLowerCase() !== 'content-length');
  }
  return { url, headers, bodyText };
}
