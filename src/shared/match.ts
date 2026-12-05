import { compileDomainScopePattern, isPageUrlInDomainScope, parseScopePageLocation, type ScopePageLocation } from './domain-scope';
import { getGraphqlOperationNames, isRequestBodyConditionMatching } from './request-transform';
import type { HeaderEntry, NameValueCondition, Rule, RuleEngine, UrlMatchType } from './types';

/** Tipos de casamento de URL aceitos (ordem do select do editor). */
export const URL_MATCH_TYPES: readonly UrlMatchType[] = ['contains', 'startsWith', 'equals', 'wildcard', 'regex'];

/** O valor (lido de um JSON importado, por exemplo) é um tipo de casamento conhecido? */
export function isUrlMatchType(value: unknown): value is UrlMatchType {
  return URL_MATCH_TYPES.includes(value as UrlMatchType);
}

const regexCache = new Map<string, RegExp | null>();

function getCachedRegex(source: string): RegExp | null {
  if (!regexCache.has(source)) {
    try {
      regexCache.set(source, new RegExp(source));
    } catch {
      regexCache.set(source, null);
    }
  }
  return regexCache.get(source) ?? null;
}

function escapeRegex(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** `*` = qualquer sequência; o padrão precisa cobrir a URL inteira. */
export function convertWildcardToRegex(pattern: string): string {
  return '^' + pattern.split('*').map(escapeRegex).join('.*') + '$';
}

/** Regex do curinga já compilada (a conversão em texto também custa a cada requisição). */
const wildcardRegexCache = new Map<string, RegExp | null>();

function getCachedWildcardRegex(pattern: string): RegExp | null {
  let regex = wildcardRegexCache.get(pattern);
  if (regex === undefined) {
    regex = getCachedRegex(convertWildcardToRegex(pattern));
    wildcardRegexCache.set(pattern, regex);
  }
  return regex;
}

export function isUrlMatching(url: string, pattern: string, matchType: UrlMatchType): boolean {
  if (!pattern) return false;
  switch (matchType) {
    case 'contains':
      return url.includes(pattern);
    case 'startsWith':
      return url.startsWith(pattern);
    case 'equals':
      return url === pattern;
    case 'wildcard':
      return getCachedWildcardRegex(pattern)?.test(url) ?? false;
    case 'regex':
      return getCachedRegex(pattern)?.test(url) ?? false;
  }
}

/**
 * A regra vale na aba? `pageUrl` é a URL da página de topo da aba, usada só no escopo por domínio:
 * sem ela, regra de domínio não vale.
 */
export function isRuleApplicableToTab(rule: Pick<Rule, 'scope'>, tabId: number, pageUrl?: string): boolean {
  switch (rule.scope.type) {
    case 'global': return true;
    case 'tab': return rule.scope.tabId === tabId;
    case 'domain': return isPageUrlInDomainScope(pageUrl, rule.scope.pattern);
    default: return false;
  }
}

/** Valor da condição: vazio = qualquer; com `*` = curinga; senão, igual. */
function isConditionValueMatching(actual: string, expected: string): boolean {
  if (expected === '') return true;
  if (!expected.includes('*')) return actual === expected;
  return getCachedWildcardRegex(expected)?.test(actual) ?? false;
}

/**
 * Todas as condições casam com a lista? Nome sem caixa nos headers (`ignoreCase`); cada condição
 * precisa de pelo menos uma entrada com o nome e o valor pedidos. Condição sem nome é ignorada.
 */
export function isNameValueConditionMatching(
  entries: HeaderEntry[],
  conditions: NameValueCondition[] | undefined,
  ignoreCase: boolean,
): boolean {
  if (!conditions) return true;
  const normalize = (name: string) => (ignoreCase ? name.trim().toLowerCase() : name.trim());
  return conditions.every((condition) => {
    const name = normalize(condition.name);
    if (!name) return true;
    return entries.some((entry) => normalize(entry.name) === name && isConditionValueMatching(entry.value, condition.value));
  });
}

/** Query params da URL como lista nome/valor (URL inválida = nenhum). */
export function getQueryEntries(url: string): HeaderEntry[] {
  try {
    return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

/** Condições de header e query da regra. */
export function isRequestEntryConditionMatching(
  rule: Pick<Rule, 'match'>,
  request: { url: string; headers?: HeaderEntry[] },
): boolean {
  return isNameValueConditionMatching(request.headers ?? [], rule.match.requestHeaders, true)
    && isNameValueConditionMatching(getQueryEntries(request.url), rule.match.queryParams, false);
}

/** A regra casa nesta chamada pelo sorteio? (sem `probability` = sempre) */
export function isProbabilityPassing(rule: Pick<Rule, 'match'>, random: () => number = Math.random): boolean {
  const probability = rule.match.probability;
  if (probability === undefined || probability >= 100) return true;
  return random() * 100 < probability;
}

export interface RequestToMatch {
  url: string;
  method: string;
  tabId: number;
  /** URL da página de topo da aba (escopo por domínio). Ausente = regras de domínio não valem. */
  pageUrl?: string;
  engine: RuleEngine;
  /** Body em texto, para as condições de body (GraphQL, "body contém"). */
  bodyText?: string;
  /** Headers da requisição, para as condições de header. Ausente = nenhum header. */
  headers?: HeaderEntry[];
  /** A regra ainda pode ser aplicada? (limite de chamadas). Ausente = sem limite. */
  isWithinHitLimit?: (rule: Pick<Rule, 'id' | 'updatedAt' | 'match'>) => boolean;
  /** Sorteio da chance de aplicar (0 ≤ n < 1). Ausente = Math.random. */
  random?: () => number;
}

type MatchableRule = Pick<Rule, 'id' | 'updatedAt' | 'enabled' | 'engine' | 'scope' | 'match'>;

/** A regra casa com a requisição? (`method` já em maiúsculas) */
function isRuleMatchingRequest(rule: MatchableRule, request: RequestToMatch, method: string): boolean {
  return rule.enabled &&
    rule.engine === request.engine &&
    isRuleApplicableToTab(rule, request.tabId, request.pageUrl) &&
    (rule.match.methods.length === 0 || rule.match.methods.includes(method)) &&
    isUrlMatching(request.url, rule.match.url, rule.match.matchType) &&
    isRequestBodyConditionMatching(rule, request) &&
    isRequestEntryConditionMatching(rule, request) &&
    (request.isWithinHitLimit?.(rule) ?? true) &&
    isProbabilityPassing(rule, request.random);
}

/**
 * Primeira regra ativa (na ordem da lista) que casa com a requisição. O sorteio da chance vem
 * por último: uma regra que não casa por outro motivo não gasta sorteio.
 * Os motores usam createRuleMatcher: mesmo resultado, com o trabalho por regra feito uma vez.
 */
export function findMatchingRule<T extends MatchableRule>(rules: T[], request: RequestToMatch): T | undefined {
  const method = request.method.toUpperCase();
  return rules.find((rule) => isRuleMatchingRequest(rule, request, method));
}

// ───────────────────────────── índice de regras ─────────────────────────────

/** Header ou query param com o nome já normalizado (para comparar com as condições). */
interface NormalizedEntry {
  name: string;
  value: string;
}

/**
 * Dados da requisição que várias regras consultam, calculados uma vez por requisição e só quando
 * alguma regra precisa: local da página, headers e query normalizados, operações GraphQL.
 */
class RequestFacts {
  private pageLocation?: ScopePageLocation;
  private isPageLocationRead = false;
  private headerEntries?: NormalizedEntry[];
  private queryEntries?: NormalizedEntry[];
  private graphqlOperationNames?: string[];

  constructor(readonly request: Omit<RequestToMatch, 'method'>, readonly method: string) {}

  getPageLocation(): ScopePageLocation | undefined {
    if (!this.isPageLocationRead) {
      this.pageLocation = parseScopePageLocation(this.request.pageUrl);
      this.isPageLocationRead = true;
    }
    return this.pageLocation;
  }

  /** Headers com o nome sem espaços e sem caixa (header não diferencia maiúsculas). */
  getHeaderEntries(): NormalizedEntry[] {
    this.headerEntries ??= (this.request.headers ?? []).map((entry) => ({ name: entry.name.trim().toLowerCase(), value: entry.value }));
    return this.headerEntries;
  }

  /** Query params com o nome sem espaços (com caixa). */
  getQueryEntries(): NormalizedEntry[] {
    this.queryEntries ??= getQueryEntries(this.request.url).map((entry) => ({ name: entry.name.trim(), value: entry.value }));
    return this.queryEntries;
  }

  getGraphqlOperationNames(): string[] {
    this.graphqlOperationNames ??= getGraphqlOperationNames(this.request.url, this.request.bodyText);
    return this.graphqlOperationNames;
  }
}

/** Como testar a URL (dados simples, sem closure por regra: o laço fica monomórfico e rápido). */
const enum UrlTestKind { Never, Contains, StartsWith, Equals, PrefixThenTest, Test }
const enum ScopeKind { Never, Global, Tab, Domain }

/** Regra com os testes já montados (regex compiladas, nomes normalizados). */
interface CompiledRule<T> {
  rule: T;
  /**
   * Regra que não deu para montar (malformada: campo ausente ou de outro tipo). Ela é testada
   * pelo caminho original, que lança o mesmo erro no mesmo ponto (quem chama trata).
   */
  isFallback: boolean;
  scopeKind: ScopeKind;
  scopeTabId: number;
  isInDomainScope?: (page: ScopePageLocation | undefined) => boolean;
  /** Vazio = qualquer método. */
  methods: string[];
  urlKind: UrlTestKind;
  urlPattern: string;
  /** Último caractere do prefixo (começa com, curinga): descarta sem chamar o startsWith. */
  urlLastIndex: number;
  urlLastCode: number;
  /** Curinga e regex. */
  urlTest?: (url: string) => boolean;
  isRequestBodyNeeded: boolean;
  graphqlOperation?: string;
  bodyContains?: string;
  isHeaderMatching?: (entries: NormalizedEntry[]) => boolean;
  isQueryMatching?: (entries: NormalizedEntry[]) => boolean;
}

/**
 * `startsWith` com um teste de um caractere antes (o último do prefixo), que já descarta quase
 * todas as regras sem a chamada.
 */
function compilePrefixTest(prefix: string): (text: string) => boolean {
  if (!prefix) return () => true;
  const lastIndex = prefix.length - 1;
  const lastCode = prefix.charCodeAt(lastIndex);
  return (text) => text.charCodeAt(lastIndex) === lastCode && text.startsWith(prefix);
}

/**
 * Curinga compilado: o texto precisa começar com o trecho antes do primeiro `*` e terminar com o
 * depois do último (a regex é ancorada nas duas pontas), o que descarta a maioria sem rodar a regex.
 */
function compileWildcardTest(pattern: string): (text: string) => boolean {
  const regex = getCachedWildcardRegex(pattern);
  if (!regex) return () => false;
  const isPrefixMatching = compilePrefixTest(pattern.slice(0, pattern.indexOf('*')));
  const suffix = pattern.slice(pattern.lastIndexOf('*') + 1);
  return (text) => isPrefixMatching(text) && text.endsWith(suffix) && regex.test(text);
}

/** Mesma regra de isUrlMatching, decidida uma vez. */
function compileUrlTest(pattern: string, matchType: UrlMatchType): Pick<CompiledRule<unknown>, 'urlKind' | 'urlPattern' | 'urlTest'> {
  if (!pattern) return { urlKind: UrlTestKind.Never, urlPattern: pattern };
  switch (matchType) {
    case 'contains': return { urlKind: UrlTestKind.Contains, urlPattern: pattern };
    case 'startsWith': return { urlKind: UrlTestKind.StartsWith, urlPattern: pattern };
    case 'equals': return { urlKind: UrlTestKind.Equals, urlPattern: pattern };
    case 'wildcard':
      // Sem `*`, o curinga é a URL inteira.
      if (!pattern.includes('*')) return { urlKind: UrlTestKind.Equals, urlPattern: pattern };
      if (!pattern.startsWith('*')) {
        // O trecho antes do 1º `*` é testado no laço (sem chamada); a regex só roda quando ele bate.
        return { urlKind: UrlTestKind.PrefixThenTest, urlPattern: pattern.slice(0, pattern.indexOf('*')), urlTest: compileWildcardTest(pattern) };
      }
      return { urlKind: UrlTestKind.Test, urlPattern: pattern, urlTest: compileWildcardTest(pattern) };
    case 'regex': {
      const regex = getCachedRegex(pattern);
      if (!regex) return { urlKind: UrlTestKind.Never, urlPattern: pattern };
      return { urlKind: UrlTestKind.Test, urlPattern: pattern, urlTest: (url) => regex.test(url) };
    }
    default: return { urlKind: UrlTestKind.Never, urlPattern: pattern };
  }
}

/** Mesma regra de isRuleApplicableToTab, decidida uma vez. */
function compileScopeTest(scope: Rule['scope']): Pick<CompiledRule<unknown>, 'scopeKind' | 'scopeTabId' | 'isInDomainScope'> {
  switch (scope.type) {
    case 'global': return { scopeKind: ScopeKind.Global, scopeTabId: 0 };
    case 'tab': return { scopeKind: ScopeKind.Tab, scopeTabId: scope.tabId };
    case 'domain': return { scopeKind: ScopeKind.Domain, scopeTabId: 0, isInDomainScope: compileDomainScopePattern(scope.pattern) };
    default: return { scopeKind: ScopeKind.Never, scopeTabId: 0 };
  }
}

/** Mesma regra de isConditionValueMatching, com o curinga compilado uma vez. */
function compileConditionValueTest(expected: string): (actual: string) => boolean {
  if (expected === '') return () => true;
  if (!expected.includes('*')) return (actual) => actual === expected;
  return compileWildcardTest(expected);
}

/** Mesma regra de isNameValueConditionMatching; condição sem nome é ignorada. */
function compileConditionsTest(
  conditions: NameValueCondition[] | undefined,
  ignoreCase: boolean,
): ((entries: NormalizedEntry[]) => boolean) | undefined {
  if (!conditions) return undefined;
  const compiled = conditions
    .map((condition) => {
      const trimmed = condition.name.trim();
      return { name: ignoreCase ? trimmed.toLowerCase() : trimmed, isValueMatching: compileConditionValueTest(condition.value) };
    })
    .filter((condition) => condition.name);
  if (compiled.length === 0) return undefined;
  return (entries) => compiled.every((condition) =>
    entries.some((entry) => entry.name === condition.name && condition.isValueMatching(entry.value)));
}

function compileRule<T extends MatchableRule>(rule: T): CompiledRule<T> {
  const { match } = rule;
  const methods = match.methods;
  if (methods.length === undefined) throw new TypeError('match.methods');
  const graphqlOperation = match.graphqlOperation?.trim();
  const bodyContains = match.bodyContains;
  const url = compileUrlTest(match.url, match.matchType);
  const scope = compileScopeTest(rule.scope);
  // Todos os campos sempre presentes e na mesma ordem: um só formato de objeto, acesso rápido no laço.
  return {
    rule,
    isFallback: false,
    scopeKind: scope.scopeKind,
    scopeTabId: scope.scopeTabId,
    isInDomainScope: scope.isInDomainScope,
    methods,
    urlKind: url.urlKind,
    urlPattern: url.urlPattern,
    urlLastIndex: url.urlPattern.length - 1,
    urlLastCode: url.urlPattern.charCodeAt(url.urlPattern.length - 1),
    urlTest: url.urlTest,
    isRequestBodyNeeded: !!(graphqlOperation || bodyContains),
    graphqlOperation: graphqlOperation || undefined,
    bodyContains: bodyContains || undefined,
    isHeaderMatching: compileConditionsTest(match.requestHeaders, true),
    isQueryMatching: compileConditionsTest(match.queryParams, false),
  };
}

function createFallbackRule<T extends MatchableRule>(rule: T): CompiledRule<T> {
  return {
    rule, isFallback: true, scopeKind: ScopeKind.Never, scopeTabId: 0, isInDomainScope: undefined, methods: [],
    urlKind: UrlTestKind.Never, urlPattern: '', urlLastIndex: -1, urlLastCode: 0, urlTest: undefined, isRequestBodyNeeded: true,
    graphqlOperation: undefined, bodyContains: undefined, isHeaderMatching: undefined, isQueryMatching: undefined,
  };
}

/** Escopo, método e URL: o que é barato e não depende do body. */
function isCompiledRuleCandidate(compiled: CompiledRule<unknown>, facts: RequestFacts): boolean {
  switch (compiled.scopeKind) {
    case ScopeKind.Global: break;
    case ScopeKind.Tab: if (compiled.scopeTabId !== facts.request.tabId) return false; break;
    case ScopeKind.Domain: if (!compiled.isInDomainScope!(facts.getPageLocation())) return false; break;
    default: return false;
  }
  if (compiled.methods.length !== 0 && !compiled.methods.includes(facts.method)) return false;
  const url = facts.request.url;
  switch (compiled.urlKind) {
    case UrlTestKind.Contains: return url.includes(compiled.urlPattern);
    case UrlTestKind.StartsWith:
      return url.charCodeAt(compiled.urlLastIndex) === compiled.urlLastCode && url.startsWith(compiled.urlPattern);
    case UrlTestKind.Equals: return url === compiled.urlPattern;
    case UrlTestKind.PrefixThenTest:
      return url.charCodeAt(compiled.urlLastIndex) === compiled.urlLastCode && url.startsWith(compiled.urlPattern) && compiled.urlTest!(url);
    case UrlTestKind.Test: return compiled.urlTest!(url);
    default: return false;
  }
}

/** Condições de body (GraphQL e "body contém"). */
function isCompiledRuleBodyMatching(compiled: CompiledRule<unknown>, facts: RequestFacts): boolean {
  if (compiled.graphqlOperation && !facts.getGraphqlOperationNames().includes(compiled.graphqlOperation)) return false;
  if (compiled.bodyContains && !(facts.request.bodyText ?? '').includes(compiled.bodyContains)) return false;
  return true;
}

/** Condições de header e query. */
function isCompiledRuleEntryMatching(compiled: CompiledRule<unknown>, facts: RequestFacts): boolean {
  return (!compiled.isHeaderMatching || compiled.isHeaderMatching(facts.getHeaderEntries()))
    && (!compiled.isQueryMatching || compiled.isQueryMatching(facts.getQueryEntries()));
}

/** Casamento com as regras pré-processadas; o resultado é sempre o mesmo de findMatchingRule. */
export interface RuleMatcher<T> {
  /** Primeira regra que casa (como findMatchingRule com a lista usada para montar o índice). */
  findMatchingRule(request: RequestToMatch): T | undefined;
  /**
   * Alguma regra que pode casar (escopo, método, URL, headers e query) olha o body? Se nenhuma
   * olha, o body não muda o resultado e não precisa ser lido.
   */
  isRequestBodyNeeded(request: Omit<RequestToMatch, 'bodyText'>): boolean;
}

/**
 * Monta o índice uma vez por lista de regras (payload do motor página, cache do CDP): regras
 * ativas separadas por motor, na ordem da lista (a primeira que casa vence), com regex, curingas,
 * escopo por domínio e condições já compilados. Os dados da requisição usados por várias regras
 * (query, headers, GraphQL, página) são lidos uma vez por requisição. As regras não podem mudar
 * depois de montado o índice.
 */
export function createRuleMatcher<T extends MatchableRule>(rules: T[]): RuleMatcher<T> {
  const indexed: Array<{ position: number; engine?: RuleEngine; compiled: CompiledRule<T> }> = [];
  rules.forEach((rule, position) => {
    let engine: RuleEngine;
    try {
      if (!rule.enabled) return;
      engine = rule.engine;
    } catch {
      // Sem como ler o motor: entra em todos e o caminho original decide (e lança o erro).
      indexed.push({ position, compiled: createFallbackRule(rule) });
      return;
    }
    let compiled: CompiledRule<T>;
    try {
      compiled = compileRule(rule);
    } catch {
      compiled = createFallbackRule(rule);
    }
    indexed.push({ position, engine, compiled });
  });
  const rulesByEngine = new Map<RuleEngine, CompiledRule<T>[]>();
  const getEngineRules = (engine: RuleEngine): CompiledRule<T>[] => {
    let list = rulesByEngine.get(engine);
    if (!list) {
      list = indexed.filter((item) => item.engine === undefined || item.engine === engine).map((item) => item.compiled);
      rulesByEngine.set(engine, list);
    }
    return list;
  };

  return {
    findMatchingRule(request) {
      const method = request.method.toUpperCase();
      const facts = new RequestFacts(request, method);
      for (const compiled of getEngineRules(request.engine)) {
        if (compiled.isFallback) {
          if (isRuleMatchingRequest(compiled.rule, request, method)) return compiled.rule;
          continue;
        }
        if (
          isCompiledRuleCandidate(compiled, facts)
          && isCompiledRuleBodyMatching(compiled, facts)
          && isCompiledRuleEntryMatching(compiled, facts)
          && (request.isWithinHitLimit?.(compiled.rule) ?? true)
          && isProbabilityPassing(compiled.rule, request.random)
        ) return compiled.rule;
      }
      return undefined;
    },
    isRequestBodyNeeded(request) {
      const facts = new RequestFacts(request, request.method.toUpperCase());
      return getEngineRules(request.engine).some((compiled) =>
        compiled.isFallback
        || (compiled.isRequestBodyNeeded && isCompiledRuleCandidate(compiled, facts) && isCompiledRuleEntryMatching(compiled, facts)));
    },
  };
}

/**
 * Padrão de URL do CDP (`Fetch.enable`) só aceita `*` e `?`. Serve como pré-filtro
 * para não pausar toda requisição da aba; o casamento exato é refeito em findMatchingRule.
 */
export function convertRuleToCdpUrlPattern(rule: Rule): string {
  const url = rule.match.url;
  switch (rule.match.matchType) {
    case 'contains':
      return `*${url.replace(/[*?\\]/g, (c) => '\\' + c)}*`;
    case 'startsWith':
      return `${url.replace(/[*?\\]/g, (c) => '\\' + c)}*`;
    case 'equals':
      return url.replace(/[*?\\]/g, (c) => '\\' + c);
    case 'wildcard':
      return url;
    case 'regex':
      return '*';
  }
}
