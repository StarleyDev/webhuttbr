import type { Rule } from './types';

type CountedRule = Pick<Rule, 'id' | 'updatedAt' | 'match'>;

/**
 * Conta quantas vezes cada regra foi aplicada, para o limite "só nas N primeiras chamadas".
 * A chave leva o `updatedAt`: salvar a regra zera a contagem sem precisar avisar ninguém.
 * `scope` separa contagens (o motor CDP usa a aba; o motor página já é um por página).
 */
export class RuleHitCounter {
  private readonly counts = new Map<string, number>();

  private getKey(rule: CountedRule, scope: string): string {
    return `${scope}|${rule.id}|${rule.updatedAt}`;
  }

  getHitCount(rule: CountedRule, scope = ''): number {
    return this.counts.get(this.getKey(rule, scope)) ?? 0;
  }

  /** A regra ainda pode ser aplicada? (sem limite = sempre) */
  isWithinHitLimit(rule: CountedRule, scope = ''): boolean {
    const limit = rule.match.hitLimit;
    return !limit || this.getHitCount(rule, scope) < limit;
  }

  /** Marca uma aplicação e devolve o número dela (1 = primeira). */
  registerHit(rule: CountedRule, scope = ''): number {
    const key = this.getKey(rule, scope);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count;
  }

  /** Zera as contagens de um escopo (ex.: aba recarregada). */
  clearScope(scope: string): void {
    for (const key of [...this.counts.keys()]) if (key.startsWith(`${scope}|`)) this.counts.delete(key);
  }
}
