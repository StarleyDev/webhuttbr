/**
 * Partes comuns dos importadores de outros apps (Requestly, ModHeader, Charles, Postman): o
 * resultado da conversão, os motivos do que não deu para mapear e os ajudantes de URL.
 */
import { createEmptyRequestChanges } from '../request-transform';
import { getRuleValidationErrors } from '../rule-validation';
import { createEmptyRule, createGroup } from '../storage';
import type { ApiCollection, Rule, RuleGroup } from '../types';

export type ExternalImportFormat = 'requestly' | 'modheader' | 'charles' | 'postman' | 'openapi' | 'insomnia';

/**
 * Por que um item do arquivo não virou regra (ou virou só em parte). É um código, não um texto:
 * o painel traduz ao mostrar (chave `importer.skip.<código>`).
 */
export type ImportSkipReason =
  | 'unsupportedType' // tipo de regra sem equivalente (Script, User-Agent, Map Local…)
  | 'codeResponse' // resposta/body gerado por código JavaScript
  | 'responseHeaderRemoval' // remover header da RESPOSTA (o WebHuttBr só define headers de resposta)
  | 'removeAllParams' // "remover todos os query params"
  | 'redirectToFile' // redirecionar para arquivo local / mock hospedado
  | 'excludeFilter' // filtro de exclusão de URL
  | 'conflict' // segunda alteração do mesmo tipo na mesma regra (só cabe uma)
  | 'regexHeaderName' // header escolhido por regex
  | 'partialValue' // troca de parte do valor de um header/param
  | 'formDataBody' // body multipart/form-data ou arquivo do Postman
  | 'extraExample' // exemplos de resposta além do primeiro (Postman)
  | 'pageFilter' // filtro pela página/aba/recurso (fica de fora; a regra vale para todas)
  | 'invalidRule' // regra montada não passou na validação
  | 'noSuccessResponse' // operação OpenAPI sem resposta 2xx/default (entrou com 200 e sem body)
  | 'externalRef' // $ref para outro arquivo (o exemplo gerado ficou sem essa parte)
  | 'formDataFile' // campo de arquivo num form-data (Postman/Insomnia): os campos de texto entram
  | 'unsupportedBody' // body binário/arquivo (Postman/Insomnia)
  | 'unsupportedAuth' // autenticação sem equivalente (OAuth, Digest, AWS…)
  | 'basicAuthVariable' // Basic auth com variável de ambiente: não dá para codificar sem o valor
  | 'scripts' // scripts de pré-requisição/teste (Postman)
  | 'unsupportedVariable' // variável dinâmica ({{$guid}}) ou com nome inválido
  | 'nestedVariable' // variável com objeto aninhado (Insomnia)
  | 'subEnvironment' // sub-ambiente do Insomnia (cadastre em Configurações → Ambientes)
  | 'templateTag'; // template tag do Insomnia ({% response … %}, {% faker … %})

export interface ImportSkippedItem {
  /** Nome do item no app de origem (regra, perfil, conjunto, requisição). */
  name: string;
  reason: ImportSkipReason;
  /** Detalhe técnico curto (tipo de regra, mensagem da validação). */
  detail?: string;
}

export interface ExternalImportResult {
  format: ExternalImportFormat;
  /** Grupos novos, todos DESLIGADOS (como na importação de HAR). */
  groups: RuleGroup[];
  rules: Rule[];
  /** Coleções de API novas (requisições do Postman sem exemplo de resposta). */
  collections: ApiCollection[];
  skipped: ImportSkippedItem[];
}

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : fallback;
}

/** Grupo novo DESLIGADO: ligar regras de outro app é uma decisão do usuário. */
export function createImportedGroup(name: string): RuleGroup {
  return { ...createGroup(name.trim() || 'Import'), enabled: false };
}

/** Regra nova no motor página (o padrão do editor), já com o lugar das alterações de requisição. */
export function createImportedRule(partial: Partial<Rule>): Rule {
  return createEmptyRule({ request: createEmptyRequestChanges(), ...partial });
}

/**
 * Tira as listas vazias (como o painel faz ao salvar) e confere a regra como o editor: a que não
 * passa vai para a lista do que não foi importado, com o motivo.
 */
export function addValidatedRule(rule: Rule, result: Pick<ExternalImportResult, 'rules' | 'skipped'>): void {
  const request = rule.request;
  if (request && rule.mode === 'modify') {
    request.headers = request.headers.filter((op) => op.name.trim());
    request.queryParams = request.queryParams.filter((op) => op.name.trim());
  }
  if (rule.mode !== 'modify') delete rule.request;
  const errors = getRuleValidationErrors(rule);
  if (errors.length > 0) {
    result.skipped.push({ name: rule.name, reason: 'invalidRule', detail: errors.join(' ') });
    return;
  }
  result.rules.push(rule);
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Curinga (`*` = qualquer sequência, `?` opcional) em regex, com um grupo de captura por `*`
 * (para o destino usar $1, $2… como no Requestly e no Charles).
 */
export function convertWildcardToCapturingRegex(pattern: string, { questionMarkIsWildcard = false } = {}): string {
  let regex = '';
  for (const char of pattern) {
    if (char === '*') regex += '(.*)';
    else if (char === '?' && questionMarkIsWildcard) regex += '.';
    else regex += escapeRegex(char);
  }
  return regex;
}

/** `$` literal num texto de substituição (String.replace) precisa virar `$$`. */
export function escapeReplacement(text: string): string {
  return text.replace(/\$/g, '$$$$');
}

/** Corpo de regex escrito como `/padrão/flags` (Requestly) → só o padrão. */
export function stripRegexLiteral(text: string): string {
  const literal = /^\/(.*)\/([a-z]*)$/s.exec(text.trim());
  return literal ? literal[1] : text.trim();
}
