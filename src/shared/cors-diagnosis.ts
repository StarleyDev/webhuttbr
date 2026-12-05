/**
 * "Por que deu erro de CORS?": diagnóstico de uma troca gravada pela Escuta, em linguagem simples.
 * Só dados e funções puras (o painel monta as frases no idioma escolhido a partir dos códigos).
 *
 * De onde vem cada coisa:
 * - Motor CDP: o próprio navegador diz o motivo (`Network.loadingFailed.corsErrorStatus`, gravado em
 *   `CapturedExchange.corsError`) e o preflight (OPTIONS) aparece como troca própria (`resourceType` preflight).
 * - Headers gravados: o preflight e a resposta são conferidos regra a regra (Allow-Origin, credenciais,
 *   métodos, headers, rede privada).
 * - Motor página: o navegador esconde o motivo do JS; só se sabe que o fetch/XHR de outra origem falhou.
 */
import type { CorsFixOptions } from './cors-fix';
import { getDomainPatternFromUrl } from './domain-scope';
import type { CapturedExchange, HeaderEntry, RuleScope } from './types';

export type CorsProblemCode =
  /** Resposta (ou preflight) sem Access-Control-Allow-Origin. */
  | 'missingAllowOrigin'
  /** Access-Control-Allow-Origin com outra origem (ou valor inválido). `detail` = o valor recebido. */
  | 'originMismatch'
  /** Mais de um valor no Access-Control-Allow-Origin. */
  | 'multipleAllowOrigin'
  /** `*` no Allow-Origin numa chamada com credenciais (cookies). */
  | 'wildcardWithCredentials'
  /** Chamada com credenciais sem `Access-Control-Allow-Credentials: true`. */
  | 'credentialsNotAllowed'
  /** O preflight respondeu um status fora de 2xx (404, 405, 500…) ou não respondeu. `detail` = status. */
  | 'preflightStatus'
  /** O preflight respondeu com redirecionamento (proibido). */
  | 'preflightRedirect'
  /** Método fora do Access-Control-Allow-Methods. `detail` = o método. */
  | 'methodNotAllowed'
  /** Header fora do Access-Control-Allow-Headers. `detail` = o header. */
  | 'headerNotAllowed'
  /** Private Network Access: site chamando localhost/rede interna sem a liberação. */
  | 'privateNetwork'
  /** Redirecionamento com usuário e senha na URL. */
  | 'redirectWithCredentials'
  /** Outro motivo do navegador (modo da requisição, esquema sem CORS…). `detail` = o código do Chrome. */
  | 'otherBrowserError'
  /** Motor página: o fetch/XHR de outra origem falhou e o navegador não diz por quê. */
  | 'pageEngineFailure';

export interface CorsProblem {
  code: CorsProblemCode;
  /** O problema está no preflight (OPTIONS), não na resposta da chamada. */
  isPreflight: boolean;
  detail?: string;
}

export interface CorsDiagnosis {
  /** `browser` = o navegador informou; `headers` = lido dos headers gravados; `pageEngine` = só a falha. */
  basis: 'browser' | 'headers' | 'pageEngine';
  /** A troca é o próprio preflight (OPTIONS do navegador). */
  isPreflightExchange: boolean;
  /** Origem da página que chamou (ausente quando não se sabe). */
  pageOrigin?: string;
  /** Origem da chamada (a API). */
  targetOrigin: string;
  problems: CorsProblem[];
  /** O navegador precisa de preflight para esta chamada (método ou headers fora da lista simples). */
  needsPreflight: boolean;
  /** Vai com cookies (só se sabe no CDP, pelo header Cookie). */
  hasCredentials?: boolean;
}

/** Métodos que não pedem preflight. */
const SIMPLE_METHODS = new Set(['GET', 'HEAD', 'POST']);
/** Content-Type que não pede preflight. */
const SIMPLE_CONTENT_TYPES = new Set(['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']);
/** Headers que o JS pode mandar sem preflight (CORS-safelisted). */
const SAFELISTED_HEADERS = new Set(['accept', 'accept-language', 'content-language', 'content-type', 'range']);
/** Headers que o próprio navegador põe (não contam para o preflight). */
const BROWSER_HEADER = /^(origin|referer|user-agent|cookie|host|connection|content-length|accept-encoding|dnt|priority|pragma|cache-control|upgrade-insecure-requests|sec-.*|:.*)$/i;

function getHeader(headers: HeaderEntry[] | undefined, name: string): string | undefined {
  return headers?.find((header) => header.name.toLowerCase() === name.toLowerCase())?.value;
}

function getUrlOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Origem de quem chamou: a gravada (página) ou o header Origin (`null` não conta). */
export function getExchangePageOrigin(exchange: CapturedExchange): string | undefined {
  if (exchange.pageOrigin) return exchange.pageOrigin;
  const origin = getHeader(exchange.request.headers, 'Origin');
  return origin && origin !== 'null' ? origin : undefined;
}

/** O preflight que o navegador mandou antes da chamada (CDP grava como troca própria). */
export function isPreflightExchange(exchange: CapturedExchange): boolean {
  return exchange.resourceType === 'preflight'
    || (exchange.request.method.toUpperCase() === 'OPTIONS' && !!getHeader(exchange.request.headers, 'Access-Control-Request-Method'));
}

/** Headers da chamada que o navegador manda no preflight (minúsculos), na ordem. */
export function getNonSafelistedHeaderNames(headers: HeaderEntry[]): string[] {
  const names = headers
    .map((header) => header.name.toLowerCase())
    .filter((name) => !BROWSER_HEADER.test(name))
    .filter((name) => {
      if (!SAFELISTED_HEADERS.has(name)) return true;
      if (name !== 'content-type') return false;
      const value = (getHeader(headers, 'content-type') ?? '').split(';')[0].trim().toLowerCase();
      return !SIMPLE_CONTENT_TYPES.has(value);
    });
  return [...new Set(names)];
}

/** A chamada vai sem preflight (método simples e só headers da lista segura). */
export function isSimpleCorsRequest(method: string, headers: HeaderEntry[]): boolean {
  return SIMPLE_METHODS.has(method.toUpperCase()) && getNonSafelistedHeaderNames(headers).length === 0;
}

/** Lista separada por vírgula, minúscula e sem espaços (`GET, Put` → ['get', 'put']). */
function splitHeaderList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

/** Código do Chrome (`Network.CorsError`) → problema em linguagem simples. */
export function convertBrowserCorsError(corsError: string, failedParameter?: string): CorsProblem {
  const isPreflight = /^Preflight|PreflightResponse$/.test(corsError);
  const detail = failedParameter || undefined;
  const base = corsError.replace(/^Preflight/, '');
  if (/PrivateNetwork|LocalNetwork/.test(corsError)) return { code: 'privateNetwork', isPreflight: true, detail };
  switch (base) {
    case 'MissingAllowOriginHeader':
      return { code: 'missingAllowOrigin', isPreflight };
    case 'AllowOriginMismatch':
    case 'InvalidAllowOriginValue':
      return { code: 'originMismatch', isPreflight, detail };
    case 'MultipleAllowOriginValues':
      return { code: 'multipleAllowOrigin', isPreflight, detail };
    case 'WildcardOriginNotAllowed':
      return { code: 'wildcardWithCredentials', isPreflight };
    case 'InvalidAllowCredentials':
      return { code: 'credentialsNotAllowed', isPreflight, detail };
    case 'InvalidStatus':
      return { code: 'preflightStatus', isPreflight: true, detail };
    case 'DisallowedRedirect':
      return { code: 'preflightRedirect', isPreflight: true };
    case 'MethodDisallowedByPreflightResponse':
    case 'InvalidAllowMethodsPreflightResponse':
      return { code: 'methodNotAllowed', isPreflight: true, detail };
    case 'HeaderDisallowedByPreflightResponse':
    case 'InvalidAllowHeadersPreflightResponse':
      return { code: 'headerNotAllowed', isPreflight: true, detail };
    case 'RedirectContainsCredentials':
      return { code: 'redirectWithCredentials', isPreflight: false };
    default:
      return { code: 'otherBrowserError', isPreflight, detail: corsError };
  }
}

/** Confere Allow-Origin e credenciais de uma resposta (ou preflight) para a origem de quem chamou. */
function getAllowOriginProblems(
  responseHeaders: HeaderEntry[], pageOrigin: string | undefined, hasCredentials: boolean | undefined, isPreflight: boolean,
): CorsProblem[] {
  const allowOrigin = getHeader(responseHeaders, 'Access-Control-Allow-Origin')?.trim();
  if (!allowOrigin) return [{ code: 'missingAllowOrigin', isPreflight }];
  if (allowOrigin.includes(',') || allowOrigin.split(/\s+/).length > 1) return [{ code: 'multipleAllowOrigin', isPreflight, detail: allowOrigin }];
  const problems: CorsProblem[] = [];
  if (allowOrigin === '*') {
    if (hasCredentials) problems.push({ code: 'wildcardWithCredentials', isPreflight });
  } else if (pageOrigin && allowOrigin.replace(/\/$/, '') !== pageOrigin) {
    problems.push({ code: 'originMismatch', isPreflight, detail: allowOrigin });
  }
  if (hasCredentials && getHeader(responseHeaders, 'Access-Control-Allow-Credentials')?.trim() !== 'true') {
    problems.push({ code: 'credentialsNotAllowed', isPreflight, detail: getHeader(responseHeaders, 'Access-Control-Allow-Credentials') });
  }
  return problems;
}

/** Confere um preflight gravado: status, Allow-Origin, método e headers pedidos, rede privada. */
export function getPreflightProblems(exchange: CapturedExchange, pageOrigin: string | undefined): CorsProblem[] {
  const response = exchange.response;
  if (!response) return [{ code: 'preflightStatus', isPreflight: true }];
  if (response.status >= 300 && response.status < 400) return [{ code: 'preflightRedirect', isPreflight: true }];
  if (response.status < 200 || response.status >= 300) return [{ code: 'preflightStatus', isPreflight: true, detail: String(response.status) }];
  const problems = getAllowOriginProblems(response.headers, pageOrigin, undefined, true);
  const requestHeaders = exchange.request.headers;
  const requestedMethod = getHeader(requestHeaders, 'Access-Control-Request-Method')?.trim().toUpperCase();
  const allowedMethods = splitHeaderList(getHeader(response.headers, 'Access-Control-Allow-Methods'));
  if (requestedMethod && !SIMPLE_METHODS.has(requestedMethod) && !allowedMethods.includes('*') && !allowedMethods.includes(requestedMethod.toLowerCase())) {
    problems.push({ code: 'methodNotAllowed', isPreflight: true, detail: requestedMethod });
  }
  const allowedHeaders = splitHeaderList(getHeader(response.headers, 'Access-Control-Allow-Headers'));
  const missingHeader = splitHeaderList(getHeader(requestHeaders, 'Access-Control-Request-Headers'))
    .find((name) => !allowedHeaders.includes('*') && !allowedHeaders.includes(name)
      // O Authorization nunca entra no `*`; os da lista segura não precisam de liberação.
      && !(SAFELISTED_HEADERS.has(name) && name !== 'content-type'));
  if (missingHeader) problems.push({ code: 'headerNotAllowed', isPreflight: true, detail: missingHeader });
  if (getHeader(requestHeaders, 'Access-Control-Request-Private-Network') === 'true'
    && getHeader(response.headers, 'Access-Control-Allow-Private-Network') !== 'true') {
    problems.push({ code: 'privateNetwork', isPreflight: true });
  }
  return problems;
}

/** Tipos de recurso em que o CORS pode barrar (o resto, como imagem e documento, não lê a resposta pelo JS). */
const CORS_RESOURCE_TYPES = new Set(['fetch', 'xhr', 'preflight', 'other']);

/**
 * Diagnóstico da troca, ou undefined quando o CORS não se aplica (mesma origem, recurso sem CORS) ou
 * não há problema a mostrar. Regra do próprio WebHuttBr que derrubou a chamada (modo falha) não conta.
 */
export function getCorsDiagnosis(exchange: CapturedExchange): CorsDiagnosis | undefined {
  if (exchange.stream) return undefined;
  const targetOrigin = getUrlOrigin(exchange.request.url);
  if (!targetOrigin) return undefined;
  const pageOrigin = getExchangePageOrigin(exchange);
  const isPreflight = isPreflightExchange(exchange);
  const isCrossOrigin = isPreflight || (!!pageOrigin && pageOrigin !== targetOrigin);
  const hasCredentials = exchange.source === 'cdp' ? !!getHeader(exchange.request.headers, 'Cookie') : undefined;
  const needsPreflight = isPreflight || !isSimpleCorsRequest(exchange.request.method, exchange.request.headers);
  const build = (basis: CorsDiagnosis['basis'], problems: CorsProblem[]): CorsDiagnosis | undefined => (problems.length === 0
    ? undefined
    : { basis, isPreflightExchange: isPreflight, pageOrigin, targetOrigin, problems, needsPreflight, hasCredentials });

  if (exchange.corsError) {
    return build('browser', [convertBrowserCorsError(exchange.corsError.error, exchange.corsError.failedParameter)]);
  }
  if (!isCrossOrigin || !CORS_RESOURCE_TYPES.has(exchange.resourceType)) return undefined;
  if (isPreflight) return build('headers', getPreflightProblems(exchange, pageOrigin));
  if (exchange.appliedRuleId && !exchange.response) return undefined;
  if (exchange.source === 'page') {
    // O motor página só vê o fetch falhar: com resposta, o CORS passou (o JS conseguiu ler).
    return exchange.response ? undefined : build('pageEngine', [{ code: 'pageEngineFailure', isPreflight: false }]);
  }
  // CDP sem o motivo do navegador (falhou sem corsError, ou gravação antiga): confere os headers.
  if (!exchange.error) return undefined;
  if (!exchange.response) return undefined;
  return build('headers', getAllowOriginProblems(exchange.response.headers, pageOrigin, hasCredentials, false));
}

/** Escopo sugerido para a correção: as páginas do site que chamou; sem saber o site, todas as abas. */
export function getCorsFixScopeForDiagnosis(diagnosis: CorsDiagnosis): RuleScope {
  const pattern = getDomainPatternFromUrl(diagnosis.pageOrigin);
  return pattern ? { type: 'domain', pattern } : { type: 'global' };
}

/**
 * A correção certa para o caso: preflight respondido quando a chamada precisa dele (ou o problema
 * está nele), headers nas respostas sempre (a chamada de verdade também precisa do Allow-Origin) e
 * credenciais quando a chamada leva cookies ou o problema é de credenciais.
 */
export function buildCorsFixOptionsForDiagnosis(diagnosis: CorsDiagnosis): CorsFixOptions {
  const isCredentialProblem = diagnosis.problems.some((problem) => problem.code === 'wildcardWithCredentials' || problem.code === 'credentialsNotAllowed');
  return {
    target: diagnosis.targetOrigin,
    allowedOrigin: '',
    allowCredentials: diagnosis.hasCredentials !== false || isCredentialProblem,
    answerPreflight: diagnosis.needsPreflight || diagnosis.problems.some((problem) => problem.isPreflight),
    addResponseHeaders: true,
    scope: getCorsFixScopeForDiagnosis(diagnosis),
  };
}
