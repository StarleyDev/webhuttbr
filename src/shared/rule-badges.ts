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
  if (rule.mode === 'stream') {
    const isSse = rule.stream?.protocol === 'sse';
    const isMock = rule.stream?.behavior !== 'modify';
    badges.push(createElement('span', {
      class: `badge badge-stream${isMock ? ' badge-mock' : ''}`,
      title: t(isMock ? 'badge.streamMockTitle' : 'badge.streamModifyTitle'),
    }, `${isSse ? 'sse' : 'ws'}${isMock ? ' mock' : ''}`));
  }
  if (rule.mode === 'modify' && hasRequestChanges(rule.request)) {
    badges.push(createElement('span', { class: 'badge badge-request', title: t('badge.requestTitle') }, t('badge.request')));
  }
  if (rule.match.graphqlOperation) {
    badges.push(createElement('span', { class: 'badge badge-graphql', title: t('badge.graphqlTitle') }, `gql ${rule.match.graphqlOperation}`));
  }
  if (rule.match.hitLimit) {
    badges.push(createElement('span', { class: 'badge', title: t('badge.hitLimitTitle', { count: rule.match.hitLimit }) }, `${rule.match.hitLimit}×`));
  }
  if (rule.match.probability) {
    badges.push(createElement('span', { class: 'badge', title: t('badge.probabilityTitle', { percent: rule.match.probability }) }, `${rule.match.probability}%`));
  }
  if (rule.sequence?.steps.length) {
    badges.push(createElement('span', { class: 'badge badge-mock', title: t('badge.sequenceTitle', { count: rule.sequence.steps.length + 1 }) },
      `1→${rule.sequence.steps.length + 1}${rule.sequence.loop ? ' ↻' : ''}`));
  }
  if (rule.response.whenStatus && rule.mode === 'modify') {
    badges.push(createElement('span', { class: 'badge', title: t('badge.whenStatusTitle', { status: rule.response.whenStatus }) }, t('badge.whenStatus', { status: rule.response.whenStatus })));
  }
  if (rule.match.requestHeaders?.length || rule.match.queryParams?.length) {
    const count = (rule.match.requestHeaders?.length ?? 0) + (rule.match.queryParams?.length ?? 0);
    badges.push(createElement('span', { class: 'badge', title: t('badge.entryConditionsTitle', { count }) }, t('badge.entryConditions', { count })));
  }
  if (rule.breakpoint && (rule.breakpoint.onRequest || rule.breakpoint.onResponse)) {
    badges.push(createElement('span', { class: 'badge badge-breakpoint', title: t('badge.breakpointTitle') }, '⏸'));
  }
  if ((rule.mode === 'modify' || rule.mode === 'mock') && rule.response.throttleKbps) {
    badges.push(createElement('span', { class: 'badge', title: t('badge.throttleTitle', { kbps: rule.response.throttleKbps }) }, `${rule.response.throttleKbps} kbps`));
  }
  if (rule.mode === 'mock' && rule.crud) {
    badges.push(createElement('span', { class: 'badge badge-mock', title: t('badge.crudTitle', { path: rule.crud.basePath }) }, 'crud'));
  }
  if (rule.mode !== 'stream' && rule.rateLimit) {
    badges.push(createElement('span', { class: 'badge', title: t('badge.rateLimitTitle', { max: rule.rateLimit.maxRequests, seconds: rule.rateLimit.windowSeconds }) },
      `429 ${rule.rateLimit.maxRequests}/${rule.rateLimit.windowSeconds}s`));
  }
  return badges;
}
