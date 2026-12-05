/**
 * Histórico das regras (versões anteriores, para comparar e restaurar no editor) e lixeira (regras
 * excluídas, que voltam com "Desfazer" ou pela lista "Lixeira"). Funções puras: a gravação fica em
 * storage.ts (`saveRule`, `moveRuleToTrash`…).
 */
import { stringifyWithSortedKeys } from './stable-json';
import type { Rule } from './types';

/** Versão anterior de uma regra: como ela estava antes de um salvamento. */
export interface RuleVersion {
  rule: Rule;
  /** Quando esta versão foi substituída (o salvamento que veio depois dela). */
  replacedAt: number;
}

/** Versões por id da regra, da mais antiga para a mais recente. */
export type RuleHistory = Record<string, RuleVersion[]>;

/** Regra excluída, guardada por `RULE_TRASH_RETENTION_MS`. */
export interface TrashedRule {
  rule: Rule;
  deletedAt: number;
  /** Posição na lista quando foi excluída (a ordem é a prioridade): volta para o mesmo lugar. */
  position: number;
}

/** Salvamentos da mesma regra a menos disso da última versão guardada viram uma versão só (o salvamento automático salva muito). */
export const RULE_HISTORY_GROUPING_MS = 60_000;
export const RULE_HISTORY_MAX_VERSIONS = 20;
/** Tamanho máximo do histórico inteiro (caracteres do JSON): o storage.local tem ~10 MB para tudo. */
export const RULE_HISTORY_MAX_CHARS = 1_500_000;
export const RULE_TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Conteúdo da regra sem o que não conta como mudança (hora de atualização e ordem das chaves). */
function getRuleContentSignature(rule: Rule): string {
  return stringifyWithSortedKeys({ ...rule, updatedAt: 0 });
}

/** Só o interruptor mudou (lista, popup): não vale uma versão nova. */
function isOnlyEnabledChanged(before: Rule, after: Rule): boolean {
  return getRuleContentSignature({ ...before, enabled: after.enabled }) === getRuleContentSignature(after);
}

/** Corta as versões mais antigas (de todas as regras) até o histórico caber em `maxChars`. */
export function limitRuleHistorySize(history: RuleHistory, maxChars = RULE_HISTORY_MAX_CHARS): RuleHistory {
  const sizes = new Map<RuleVersion, number>();
  let total = 0;
  for (const versions of Object.values(history)) {
    for (const version of versions) {
      const size = JSON.stringify(version).length;
      sizes.set(version, size);
      total += size;
    }
  }
  if (total <= maxChars) return history;
  const oldestFirst = [...sizes.keys()].sort((a, b) => a.replacedAt - b.replacedAt);
  const removed = new Set<RuleVersion>();
  for (const version of oldestFirst) {
    if (total <= maxChars) break;
    removed.add(version);
    total -= sizes.get(version) ?? 0;
  }
  const limited: RuleHistory = {};
  for (const [ruleId, versions] of Object.entries(history)) {
    const kept = versions.filter((version) => !removed.has(version));
    if (kept.length) limited[ruleId] = kept;
  }
  return limited;
}

/**
 * Guarda `before` (a regra antes do salvamento) como versão. Não guarda se nada mudou (fora o
 * interruptor) nem se a última versão desta regra tem menos de `RULE_HISTORY_GROUPING_MS`: os
 * salvamentos em sequência ficam juntos, e a versão guardada é a de antes da sequência.
 * `isForced`: guarda mesmo dentro da janela (restaurar uma versão não pode perder a atual).
 */
export function addRuleVersion(
  history: RuleHistory, before: Rule, after: Rule, now: number, options: { isForced?: boolean } = {},
): RuleHistory {
  if (isOnlyEnabledChanged(before, after)) return history;
  const versions = history[before.id] ?? [];
  const last = versions.at(-1);
  if (!options.isForced && last && now - last.replacedAt < RULE_HISTORY_GROUPING_MS) return history;
  if (last && getRuleContentSignature(last.rule) === getRuleContentSignature(before)) return history;
  const next = [...versions, { rule: before, replacedAt: now }].slice(-RULE_HISTORY_MAX_VERSIONS);
  return limitRuleHistorySize({ ...history, [before.id]: next });
}

/** Tira o histórico das regras indicadas (excluídas de vez). */
export function removeRulesFromHistory(history: RuleHistory, ruleIds: Iterable<string>): RuleHistory {
  const ids = new Set(ruleIds);
  return Object.fromEntries(Object.entries(history).filter(([ruleId]) => !ids.has(ruleId)));
}

/** Partes da regra que o resumo do histórico mostra ("URL, corpo"). */
export type RuleChangeField =
  | 'name' | 'enabled' | 'group' | 'scope' | 'engine' | 'match' | 'mode' | 'status' | 'headers' | 'body'
  | 'request' | 'delay' | 'sequence' | 'stream' | 'breakpoint' | 'testRequest' | 'other';

/** Em que parte da regra cada campo aparece (campos de `response` são separados abaixo). */
const RULE_FIELD_GROUPS: Partial<Record<keyof Rule, RuleChangeField>> = {
  name: 'name', enabled: 'enabled', groupId: 'group', scope: 'scope', engine: 'engine', match: 'match',
  mode: 'mode', failureReason: 'mode', request: 'request', delayMs: 'delay', sequence: 'sequence',
  stream: 'stream', breakpoint: 'breakpoint', curl: 'testRequest',
};

const RESPONSE_FIELD_GROUPS: Record<string, RuleChangeField> = {
  status: 'status', whenStatus: 'status', headers: 'headers', setCookies: 'headers', body: 'body', throttleKbps: 'delay',
};

const IGNORED_RULE_FIELDS = new Set(['id', 'createdAt', 'updatedAt']);

/** O que mudou de `before` para `after`, sem repetir e na ordem do editor. */
export function getRuleChangeFields(before: Rule, after: Rule): RuleChangeField[] {
  const changed = new Set<RuleChangeField>();
  const isDifferent = (a: unknown, b: unknown) => stringifyWithSortedKeys(a ?? null) !== stringifyWithSortedKeys(b ?? null);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof Rule>;
  for (const key of keys) {
    if (IGNORED_RULE_FIELDS.has(key) || !isDifferent(before[key], after[key])) continue;
    if (key === 'response') {
      const responseKeys = new Set([...Object.keys(before.response ?? {}), ...Object.keys(after.response ?? {})]);
      for (const responseKey of responseKeys) {
        const beforeValue = (before.response as Record<string, unknown> | undefined)?.[responseKey];
        const afterValue = (after.response as Record<string, unknown> | undefined)?.[responseKey];
        if (isDifferent(beforeValue, afterValue)) changed.add(RESPONSE_FIELD_GROUPS[responseKey] ?? 'other');
      }
    } else {
      changed.add(RULE_FIELD_GROUPS[key] ?? 'other');
    }
  }
  const order: RuleChangeField[] = [
    'name', 'enabled', 'group', 'scope', 'engine', 'match', 'mode', 'status', 'headers', 'body', 'request', 'delay',
    'sequence', 'stream', 'breakpoint', 'testRequest', 'other',
  ];
  return order.filter((field) => changed.has(field));
}

/** JSON formatado da regra para a comparação (chaves em ordem; sem a hora de atualização). */
export function formatRuleForDiff(rule: Rule): string {
  const { updatedAt: _updatedAt, ...rest } = rule;
  return JSON.stringify(JSON.parse(stringifyWithSortedKeys(rest)), null, 2);
}

// ───────────────────────────── lixeira ─────────────────────────────

export function isTrashedRuleExpired(item: TrashedRule, now: number): boolean {
  return now - item.deletedAt >= RULE_TRASH_RETENTION_MS;
}

/** Até quando a regra fica na lixeira. */
export function getTrashedRuleExpiry(item: TrashedRule): number {
  return item.deletedAt + RULE_TRASH_RETENTION_MS;
}

/** Devolve a regra para a lista, na posição em que estava (ou no fim, se a lista encolheu). */
export function insertRuleAtPosition(rules: Rule[], rule: Rule, position: number): Rule[] {
  if (rules.some((r) => r.id === rule.id)) return rules;
  const index = Math.max(0, Math.min(position, rules.length));
  return [...rules.slice(0, index), rule, ...rules.slice(index)];
}
