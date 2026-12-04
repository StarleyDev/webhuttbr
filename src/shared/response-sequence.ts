/**
 * Sequência de respostas numa regra só: a 1ª chamada usa a resposta da própria regra, a 2ª o
 * primeiro passo da sequência, e assim por diante. Também o filtro "só alterar quando o servidor
 * responder estes status". Usado pelos dois motores e pela prévia do editor.
 */
import type { Rule, RuleMode } from './types';

type SequencedRule = Pick<Rule, 'mode' | 'failureReason' | 'response' | 'delayMs' | 'sequence'>;

/** Quantas respostas diferentes a regra tem (a da própria regra + os passos). */
export function getSequenceLength(rule: Pick<Rule, 'sequence'>): number {
  return 1 + (rule.sequence?.steps.length ?? 0);
}

/**
 * Posição da resposta para a chamada N (1 = primeira): 0 = a da regra, 1 = primeiro passo…
 * Depois do fim, recomeça (loop) ou fica na última.
 */
export function getSequenceIndexForHit(rule: Pick<Rule, 'sequence'>, hitCount: number): number {
  const length = getSequenceLength(rule);
  const index = Math.max(0, hitCount - 1);
  if (index < length) return index;
  return rule.sequence?.loop ? index % length : length - 1;
}

/** A regra como vale na chamada N: modo, status, body e atraso do passo da vez. */
export function resolveRuleForHit<T extends SequencedRule>(rule: T, hitCount: number): T {
  const steps = rule.sequence?.steps ?? [];
  const index = getSequenceIndexForHit(rule, hitCount);
  if (steps.length === 0 || index === 0) return rule;
  const step = steps[index - 1];
  const resolved: T = {
    ...rule,
    mode: step.mode,
    delayMs: step.delayMs,
    response: { ...rule.response, status: step.status, body: step.body },
  };
  if (step.mode === 'fail') resolved.failureReason = step.failureReason ?? 'failed';
  else delete resolved.failureReason;
  return resolved;
}

/** Modos que a regra pode usar em alguma chamada (o CDP decide em que etapa pausar). */
export function getRuleModes(rule: Pick<Rule, 'mode' | 'sequence'>): RuleMode[] {
  return [rule.mode, ...(rule.sequence?.steps.map((step) => step.mode) ?? [])];
}

// ───────────────────────────── filtro de status ─────────────────────────────

interface StatusRange {
  min: number;
  max: number;
}

/**
 * `500, 502-504, 4xx` → faixas. undefined = texto inválido. Vazio = lista vazia (qualquer status).
 */
export function parseStatusFilter(text: string): StatusRange[] | undefined {
  const ranges: StatusRange[] = [];
  for (const rawPart of text.split(',')) {
    const part = rawPart.trim().toLowerCase();
    if (!part) continue;
    let range: StatusRange | undefined;
    const family = /^([1-5])xx$/.exec(part);
    const span = /^(\d{3})\s*-\s*(\d{3})$/.exec(part);
    if (family) range = { min: Number(family[1]) * 100, max: Number(family[1]) * 100 + 99 };
    else if (span) range = { min: Number(span[1]), max: Number(span[2]) };
    else if (/^\d{3}$/.test(part)) range = { min: Number(part), max: Number(part) };
    if (!range || range.min < 100 || range.max > 599 || range.min > range.max) return undefined;
    ranges.push(range);
  }
  return ranges;
}

/** O status casa com o filtro? Filtro vazio ou inválido = qualquer status. */
export function isStatusMatchingFilter(status: number, filter: string | undefined): boolean {
  const ranges = filter ? parseStatusFilter(filter) : [];
  if (!ranges || ranges.length === 0) return true;
  return ranges.some((range) => status >= range.min && status <= range.max);
}

/** No modify, a resposta real com este status deve ser alterada? */
export function isResponseStatusAccepted(rule: Pick<Rule, 'mode' | 'response'>, status: number): boolean {
  return rule.mode !== 'modify' || isStatusMatchingFilter(status, rule.response.whenStatus);
}
