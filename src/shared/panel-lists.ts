/**
 * Busca e filtros das listas do painel (regras e escuta). Funções puras: o painel só lê o valor
 * dos campos e chama estas funções.
 */
import { isRuleNeverHit, type RuleUsage } from './rule-usage';
import type { BodyAction, Rule } from './types';

/** Valores do select `#scope-filter`. */
export type RuleListFilter = 'all' | 'global' | 'tab' | 'active' | 'mockOrFail' | 'delayed' | 'domain' | 'neverHit';

export const RULE_LIST_FILTERS: RuleListFilter[] = ['all', 'global', 'tab', 'active', 'mockOrFail', 'delayed', 'domain', 'neverHit'];

export function isRuleListFilter(value: string): value is RuleListFilter {
  return (RULE_LIST_FILTERS as string[]).includes(value);
}

/**
 * A regra passa no filtro da lista? `rule` precisa vir com o estado do grupo aplicado
 * (applyGroupStateToRules): "Só ativas" quer dizer ativa de fato, não só o interruptor da regra.
 * `ruleUsage`: contagem de uso, para "Nunca agiram" (sem ela, toda regra conta como nunca usada).
 */
export function isRuleMatchingListFilter(rule: Rule, filter: RuleListFilter, ruleUsage: RuleUsage = {}): boolean {
  const steps = rule.sequence?.steps ?? [];
  switch (filter) {
    case 'all': return true;
    case 'global': return rule.scope.type === 'global';
    case 'tab': return rule.scope.type === 'tab';
    case 'active': return rule.enabled;
    case 'mockOrFail':
      if (rule.mode === 'stream') return rule.stream?.behavior !== 'modify';
      return rule.mode !== 'modify' || steps.some((step) => step.mode !== 'modify');
    case 'delayed': return rule.delayMs > 0 || steps.some((step) => step.delayMs > 0);
    case 'domain': return rule.scope.type === 'domain';
    case 'neverHit': return isRuleNeverHit(ruleUsage, rule.id);
  }
}

/** Textos que o usuário digitou num body (substituir, regex, campos JSON ou código JS). */
function getBodyActionTexts(body: BodyAction): string[] {
  switch (body.type) {
    case 'replace': return [body.content];
    case 'regex': return [body.pattern, body.replacement];
    case 'file': return [body.name];
    case 'jsonPatch': return body.operations.flatMap((op) => [op.path, op.value ?? '']);
    case 'script': return [body.code];
    case 'graphqlSchema': return (body.overrides ?? []).flatMap((override) => [override.path, override.value]);
    default: return [];
  }
}

/**
 * Tudo da regra onde a busca procura: nome, URL, headers da resposta, bodies (inclusive da
 * sequência), operação GraphQL, "body contém" e as condições de header/query.
 */
export function getRuleSearchTexts(rule: Rule): string[] {
  const conditions = [...(rule.match.requestHeaders ?? []), ...(rule.match.queryParams ?? [])];
  return [
    rule.name,
    rule.match.url,
    rule.scope.type === 'domain' ? rule.scope.pattern : '',
    rule.match.graphqlOperation ?? '',
    rule.match.bodyContains ?? '',
    ...conditions.flatMap((c) => [c.name, c.value]),
    ...rule.response.headers.flatMap((h) => [h.name, h.value]),
    ...getBodyActionTexts(rule.response.body),
    ...(rule.sequence?.steps ?? []).flatMap((step) => getBodyActionTexts(step.body)),
    ...(rule.stream?.messages ?? []).flatMap((message) => [message.data, message.event ?? '']),
    ...(rule.stream?.incoming ? getBodyActionTexts(rule.stream.incoming) : []),
  ].filter(Boolean);
}

/** A regra tem o texto buscado (sem diferenciar maiúsculas)? Busca vazia = todas. */
export function isRuleMatchingSearch(rule: Rule, text: string): boolean {
  const search = text.trim().toLowerCase();
  if (!search) return true;
  return getRuleSearchTexts(rule).some((value) => value.toLowerCase().includes(search));
}

/** Requisição GraphQL pela URL (contém "graphql", sem diferenciar maiúsculas). Filtro e selo da Escuta. */
export function isGraphqlUrl(url: string): boolean {
  return /graphql/i.test(url);
}
