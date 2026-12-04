/**
 * Regras puras do popup (sem DOM nem chrome.*): ciclo de ambientes, selo de cada regra, zerar
 * atrasos altos, regra rápida da aba e contagem da escuta. Testadas em tests/popup.test.ts.
 */
import { HIGH_DELAY_MS } from './rule-hazards';
import { createEmptyRule } from './storage';
import type { CapturedExchange, Environment, HitLogEntry, ListenState, Rule } from './types';

// ───────────── Ambientes ─────────────

/**
 * Próximo ambiente ao clicar na pílula: segue a ordem da lista e, depois do último, volta a
 * "nenhum" (undefined). Ativo que não existe mais conta como "nenhum".
 */
export function getNextEnvironmentId(environments: Environment[], activeId: string | undefined): string | undefined {
  const index = environments.findIndex((environment) => environment.id === activeId);
  if (index < 0) return environments[0]?.id;
  return environments[index + 1]?.id;
}

/** Texto curto da pílula: o nome em maiúsculas, cortado em 6 caracteres ("DEV", "HOMOL…"). */
export function getEnvironmentPillLabel(name: string): string {
  const label = name.trim().toUpperCase();
  return label.length > 6 ? `${label.slice(0, 5)}…` : label;
}

/** Ambiente de produção pelo nome ("prod", "Produção", "PRD-prod"): a pílula fica em vermelho. */
export function isProductionEnvironmentName(name: string): boolean {
  return /prod/i.test(name);
}

// ───────────── Regras ─────────────

/** Maior atraso da regra, contando os passos da sequência. */
export function getRuleMaxDelayMs(rule: Pick<Rule, 'delayMs' | 'sequence'>): number {
  return Math.max(rule.delayMs, ...(rule.sequence?.steps ?? []).map((step) => step.delayMs));
}

export type RuleHeadlineBadge =
  | { kind: 'delay'; delayMs: number }
  | { kind: 'fail' }
  | { kind: 'mock' }
  | { kind: 'json' }
  | { kind: 'modify' };

/**
 * O selo único que a linha da regra mostra no popup. O atraso alto vence (é o que deixa a
 * navegação "estranha"); depois falha, mock e JSON patch; o resto é "altera".
 */
export function getRuleHeadlineBadge(rule: Rule): RuleHeadlineBadge {
  const delayMs = getRuleMaxDelayMs(rule);
  if (delayMs >= HIGH_DELAY_MS) return { kind: 'delay', delayMs };
  if (rule.mode === 'fail') return { kind: 'fail' };
  if (rule.mode === 'mock') return { kind: 'mock' };
  if (rule.response.body.type === 'jsonPatch') return { kind: 'json' };
  return { kind: 'modify' };
}

/** Atrasos a partir de `HIGH_DELAY_MS` (na regra e nos passos da sequência) viram 0; os menores ficam. */
export function removeHighDelaysFromRule(rule: Rule): Rule {
  const clearDelay = (delayMs: number) => (delayMs >= HIGH_DELAY_MS ? 0 : delayMs);
  return {
    ...rule,
    delayMs: clearDelay(rule.delayMs),
    ...(rule.sequence
      ? { sequence: { ...rule.sequence, steps: rule.sequence.steps.map((step) => ({ ...step, delayMs: clearDelay(step.delayMs) })) } }
      : {}),
  };
}

/** Método da linha da regra: o primeiro escolhido ("GET+1" quando há mais), ou "*" = qualquer. */
export function getRuleMethodLabel(methods: string[]): string {
  if (methods.length === 0) return '*';
  return methods.length > 1 ? `${methods[0]}+${methods.length - 1}` : methods[0];
}

/** Caminho curto de uma URL ou padrão: sem esquema e host quando é URL completa. */
export function getShortUrlPath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}` || url;
  } catch {
    return url;
  }
}

// ───────────── Regra rápida da aba ─────────────

export const QUICK_RULE_STATUSES = [200, 401, 429, 500] as const;
export const QUICK_RULE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export interface QuickTabRuleInput {
  /** Vazio = qualquer método. */
  method: string;
  /** Trecho da URL (padrão "contém"). */
  path: string;
  status: number;
  delayMs: number;
  tab: { id: number; title?: string; url?: string };
}

/** Body JSON do mock rápido: `{}` no 2xx, `{"status":N}` nos erros (a tela costuma ler o status). */
function getQuickMockBody(status: number): string {
  return status < 300 ? '{}' : JSON.stringify({ status });
}

/** Regra mock que vale só na aba, pelo motor página, já ativa. */
export function createQuickTabRule(input: QuickTabRuleInput): Rule {
  const path = input.path.trim();
  const methods = input.method ? [input.method] : [];
  return createEmptyRule({
    name: `${getRuleMethodLabel(methods)} ${path} → ${input.status}`,
    scope: { type: 'tab', tabId: input.tab.id, tabTitle: input.tab.title, tabUrl: input.tab.url },
    engine: 'page',
    mode: 'mock',
    match: { url: path, matchType: 'contains', methods },
    response: {
      status: input.status,
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: { type: 'replace', content: getQuickMockBody(input.status) },
    },
    delayMs: Math.max(0, Math.round(input.delayMs) || 0),
  });
}

// ───────────── Escuta e log ─────────────

/** Tempo de gravação como relógio: "04:07" (minutos passam de 59 em gravações longas). */
export function formatElapsedClock(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** A troca gravada pertence à escuta atual? (mesma aba do escopo e depois do início). */
export function isExchangeInListenSession(exchange: Pick<CapturedExchange, 'tabId' | 'startedAt'>, state: ListenState): boolean {
  if (!state.active) return false;
  if (state.scope.type === 'tab' && exchange.tabId !== state.scope.tabId) return false;
  return exchange.startedAt >= (state.startedAt ?? 0);
}

/** Últimas entradas do log da sessão nesta aba, da mais nova para a mais antiga. */
export function getRecentTabHits(hits: HitLogEntry[], tabId: number, limit: number): HitLogEntry[] {
  return hits.filter((hit) => hit.tabId === tabId).slice(-limit).reverse();
}

/** Página onde a extensão age (http, https, file). chrome://, Web Store e afins não aceitam extensões. */
export function isExtensionAllowedOnUrl(url: string | undefined): boolean {
  return /^(https?|file):/i.test(url ?? '') && !/^https:\/\/chromewebstore\.google\.com\//i.test(url ?? '')
    && !/^https:\/\/chrome\.google\.com\/webstore/i.test(url ?? '');
}
