/** Selos do que a regra faz, iguais na lista do painel e no popup. */
import { createElement } from './dom';
import { t } from './i18n';
import { hasRequestChanges } from './request-transform';
import type { Rule } from './types';

export function createRuleBehaviorBadges(rule: Rule): HTMLElement[] {
  const badges: HTMLElement[] = [];
  if (rule.engine === 'cdp') badges.push(createElement('span', { class: 'badge badge-cdp' }, 'cdp'));
  if (rule.mode === 'mock') badges.push(createElement('span', { class: 'badge badge-mock' }, 'mock'));
  if (rule.mode === 'fail') badges.push(createElement('span', { class: 'badge badge-fail' }, t('badge.fail')));
  if (rule.mode === 'modify' && hasRequestChanges(rule.request)) {
    badges.push(createElement('span', { class: 'badge badge-request', title: t('badge.requestTitle') }, t('badge.request')));
  }
  if (rule.match.graphqlOperation) {
    badges.push(createElement('span', { class: 'badge badge-graphql', title: t('badge.graphqlTitle') }, `gql ${rule.match.graphqlOperation}`));
  }
  if (rule.match.hitLimit) {
    badges.push(createElement('span', { class: 'badge', title: t('badge.hitLimitTitle', { count: rule.match.hitLimit }) }, `${rule.match.hitLimit}×`));
  }
  return badges;
}
