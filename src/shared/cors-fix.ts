/**
 * Atalho "Corrigir CORS": um grupo de regras do motor CDP que responde o preflight (OPTIONS) com 204
 * e acrescenta os headers CORS nas respostas de uma origem/domínio. Só dados e funções puras (os
 * testes conferem que as regras passam por `getRuleValidationErrors`).
 *
 * Por que só CDP: no motor página a chamada real sai pelo fetch do navegador, que bloqueia a resposta
 * antes de o JS da extensão ver qualquer coisa. O CDP pausa a requisição antes do navegador conferir
 * o CORS, então o preflight e os headers trocados valem (conferido no e2e).
 */
import { t } from './i18n';
import { createEmptyRule } from './storage';
import type { HeaderEntry, Rule, RuleScope, UrlMatchType } from './types';

export interface CorsFixOptions {
  /** Origem ou domínio da API: `https://api.exemplo.com`, `api.exemplo.com:8080` ou `*.exemplo.com`. */
  target: string;
  /** Origem liberada no Access-Control-Allow-Origin. Vazio = reflete a origem de quem chama (header Origin). */
  allowedOrigin: string;
  /** Acrescenta `Access-Control-Allow-Credentials: true` (cookies e Authorization de outra origem). */
  allowCredentials: boolean;
  /** Responde o preflight (OPTIONS) com 204 sem ir ao servidor, liberando o método e os headers pedidos. */
  answerPreflight: boolean;
  /** Acrescenta os headers CORS nas respostas reais (todas as outras chamadas da origem). */
  addResponseHeaders: boolean;
  scope: RuleScope;
}

/** Variáveis da regra: o motor troca pelo header da requisição em cada chamada (`templatesEnabled`). */
const REQUEST_ORIGIN = '{{header.origin}}';
const REQUESTED_METHOD = '{{header.access-control-request-method}}';
const REQUESTED_HEADERS = '{{header.access-control-request-headers}}';

const HOST_PATTERN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/i;

/** Texto do campo sem protocolo, caminho e barra final (`https://api.x.com/v1` → `api.x.com`). */
function getTargetHost(target: string): string {
  return target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '');
}

/**
 * Padrão de URL das regras: origem com protocolo = "começa com" a origem (`https://api.x.com/`);
 * só o host (ou `*.dominio`) = curinga em qualquer protocolo. undefined = texto que não é origem nem domínio.
 */
export function getCorsFixUrlMatch(target: string): { url: string; matchType: UrlMatchType } | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed) && !trimmed.includes('*')) {
    try {
      return { url: `${new URL(trimmed).origin}/`, matchType: 'startsWith' };
    } catch {
      return undefined;
    }
  }
  const host = getTargetHost(trimmed);
  if (!HOST_PATTERN.test(host)) return undefined;
  return { url: `*://${host.toLowerCase()}/*`, matchType: 'wildcard' };
}

/** Origem liberada fixa: `https://app.x.com` (sem caminho). Vazio vale (= refletir). */
export function isCorsAllowedOriginValid(allowedOrigin: string): boolean {
  const trimmed = allowedOrigin.trim();
  if (!trimmed || trimmed === '*') return true;
  try {
    const url = new URL(trimmed);
    return /^https?:$/.test(url.protocol) && url.origin === trimmed.replace(/\/$/, '');
  } catch {
    return false;
  }
}

/** Erros do formulário (já traduzidos); vazio = dá para criar. */
export function getCorsFixOptionsErrors(options: CorsFixOptions): string[] {
  const errors: string[] = [];
  if (!getCorsFixUrlMatch(options.target)) errors.push(t('corsFix.targetInvalid'));
  if (!isCorsAllowedOriginValid(options.allowedOrigin)) errors.push(t('corsFix.allowedOriginInvalid'));
  if (options.allowedOrigin.trim() === '*' && options.allowCredentials) errors.push(t('corsFix.wildcardWithCredentials'));
  if (!options.answerPreflight && !options.addResponseHeaders) errors.push(t('corsFix.nothingSelected'));
  return errors;
}

function getAllowOriginValue(options: CorsFixOptions): string {
  return options.allowedOrigin.trim().replace(/\/$/, '') || REQUEST_ORIGIN;
}

function buildCommonCorsHeaders(options: CorsFixOptions): HeaderEntry[] {
  return [
    { name: 'Access-Control-Allow-Origin', value: getAllowOriginValue(options) },
    ...(options.allowCredentials ? [{ name: 'Access-Control-Allow-Credentials', value: 'true' }] : []),
    // A origem muda a resposta: o cache do navegador não pode servir a de uma origem para outra.
    { name: 'Vary', value: 'Origin' },
  ];
}

/** Headers do 204 do preflight: libera o método e os headers que o navegador pediu, e a rede privada. */
export function buildCorsPreflightHeaders(options: CorsFixOptions): HeaderEntry[] {
  return [
    ...buildCommonCorsHeaders(options),
    { name: 'Access-Control-Allow-Methods', value: REQUESTED_METHOD },
    { name: 'Access-Control-Allow-Headers', value: REQUESTED_HEADERS },
    // Private Network Access: site público chamando localhost/rede interna.
    { name: 'Access-Control-Allow-Private-Network', value: 'true' },
  ];
}

/** Headers acrescentados nas respostas reais. Sem credenciais, expõe todos os headers ao JS (`*`). */
export function buildCorsResponseHeaders(options: CorsFixOptions): HeaderEntry[] {
  return [
    ...buildCommonCorsHeaders(options),
    ...(options.allowCredentials ? [] : [{ name: 'Access-Control-Expose-Headers', value: '*' }]),
  ];
}

/** Nome do grupo: "Corrigir CORS · api.exemplo.com". */
export function getCorsFixGroupName(target: string): string {
  const host = getTargetHost(target);
  return host ? `${t('corsFix.groupName')} · ${host}` : t('corsFix.groupName');
}

/**
 * Regras do grupo, na ordem em que valem: o preflight (só OPTIONS) vem antes, senão a regra das
 * respostas pegaria o OPTIONS também. Ligadas, no motor CDP, com variáveis ligadas.
 */
export function buildCorsFixRules(options: CorsFixOptions, groupId?: string): Rule[] {
  const match = getCorsFixUrlMatch(options.target);
  if (!match) return [];
  const base = { groupId, scope: options.scope, engine: 'cdp' as const, templatesEnabled: true };
  const rules: Rule[] = [];
  if (options.answerPreflight) {
    rules.push(createEmptyRule({
      ...base,
      name: t('corsFix.preflightRuleName'),
      match: { ...match, methods: ['OPTIONS'] },
      mode: 'mock',
      response: { status: 204, headers: buildCorsPreflightHeaders(options), body: { type: 'none' } },
    }));
  }
  if (options.addResponseHeaders) {
    rules.push(createEmptyRule({
      ...base,
      name: t('corsFix.responseRuleName'),
      match: { ...match, methods: [] },
      mode: 'modify',
      response: { headers: buildCorsResponseHeaders(options), body: { type: 'none' } },
    }));
  }
  return rules;
}
