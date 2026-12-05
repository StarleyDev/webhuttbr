/** Número discreto de uso no item da lista de regras ("37×"), com hoje, total e a última vez no título. */
import { createElement } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { getRuleUsageToday, type RuleUsageCount } from '../shared/rule-usage';

/** "há 2 min", "há 3 h", "ontem" no idioma da interface. */
export function formatRelativeTimeFromNow(timestamp: number, now = Date.now()): string {
  const seconds = Math.round((timestamp - now) / 1000);
  const format = new Intl.RelativeTimeFormat(getCurrentLanguage(), { numeric: 'auto', style: 'short' });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return format.format(seconds, 'second');
}

/** "37 hoje · 120 no total · última há 2 min" (calculado na hora: o "há" não envelhece na tela). */
export function getRuleUsageTitle(count: RuleUsageCount, now = Date.now()): string {
  return t('usage.title', {
    today: getRuleUsageToday(count, now),
    total: count.total,
    last: formatRelativeTimeFromNow(count.lastAt, now),
  });
}

/**
 * Hoje com acertos: o número de hoje em destaque. Sem acertos hoje: o total, mais apagado.
 * Regra que nunca agiu: nada (o filtro "Nunca agiram" acha essas).
 */
export function createRuleUsageBadge(count: RuleUsageCount | undefined): HTMLElement | null {
  if (!count || count.total <= 0) return null;
  const today = getRuleUsageToday(count, Date.now());
  const badge = createElement('span', {
    class: `rule-usage ${today > 0 ? 'is-today' : ''}`,
    title: getRuleUsageTitle(count),
    'data-rule-usage': String(today > 0 ? today : count.total),
    onmouseenter: () => {
      badge.title = getRuleUsageTitle(count);
    },
  }, `${today > 0 ? today : count.total}×`);
  return badge;
}
