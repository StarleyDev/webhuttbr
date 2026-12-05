/**
 * Janela "Bloquear rastreadores": lista editável (uma entrada por linha, a embutida já preenchida),
 * o que fazer (falha de rede ou resposta vazia), o motor e onde vale → grupo de regras (tracker-block.ts).
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import {
  type TrackerBlockBehavior, buildTrackerBlockRules, formatDefaultTrackerList, parseTrackerList,
} from '../shared/tracker-block';
import type { RuleEngine } from '../shared/types';
import { getRecentPageUrl, getSitePatternForScope, openQuickFixDialog, renderScopeSelect } from './quick-fix-dialog';

export async function openTrackerBlockDialog(): Promise<void> {
  const pageUrl = await getRecentPageUrl();
  const list = createElement('textarea', {
    id: 'tracker-block-list', rows: 8, spellcheck: 'false', class: 'mono', 'aria-describedby': 'tracker-block-list-help',
  });
  list.value = formatDefaultTrackerList();
  const restore = createElement('button', {
    type: 'button', class: 'btn btn-sm', id: 'tracker-block-restore',
    onclick: () => {
      list.value = formatDefaultTrackerList();
      list.dispatchEvent(new Event('input', { bubbles: true }));
      list.focus();
    },
  }, t('trackers.restoreList'));
  const behavior = createElement('select', { id: 'tracker-block-behavior' },
    createElement('option', { value: 'fail' }, t('trackers.behaviorFail')),
    createElement('option', { value: 'empty' }, t('trackers.behaviorEmpty')));
  const engine = createElement('select', { id: 'tracker-block-engine', 'aria-describedby': 'tracker-block-engine-help' },
    createElement('option', { value: 'cdp' }, t('trackers.engineCdp')),
    createElement('option', { value: 'page' }, t('trackers.enginePage')));
  const scope = renderScopeSelect('tracker-block-scope', getSitePatternForScope(pageUrl));

  await openQuickFixDialog({
    id: 'tracker-block-dialog',
    title: t('trackers.title'),
    subtitle: t('trackers.subtitle'),
    initialFocus: list,
    createLabel: t('trackers.create'),
    createdToast: t('trackers.created'),
    body: [
      createElement('div', { class: 'field' },
        createElement('div', { class: 'row' },
          createElement('label', { for: 'tracker-block-list', class: 'grow' }, t('trackers.listLabel')),
          restore),
        list,
        createElement('span', { class: 'help', id: 'tracker-block-list-help' }, t('trackers.listHelp'))),
      createElement('div', { class: 'row wrap quick-fix-grid' },
        createElement('label', { class: 'field grow' }, createElement('span', {}, t('trackers.behaviorLabel')), behavior),
        createElement('label', { class: 'field grow' }, createElement('span', {}, t('trackers.engineLabel')), engine)),
      createElement('p', { class: 'help', id: 'tracker-block-engine-help' }, t('trackers.engineHelp')),
      scope.element,
    ],
    getPlan: () => {
      const { entries, invalid } = parseTrackerList(list.value);
      return {
        groupName: t('trackers.groupName'),
        buildRules: (groupId) => buildTrackerBlockRules({
          entries, behavior: behavior.value as TrackerBlockBehavior, engine: engine.value as RuleEngine, scope: scope.getScope(),
        }, groupId),
        errors: invalid.length ? [t('trackers.invalidEntry', { entry: invalid[0] })] : entries.length ? [] : [t('trackers.emptyList')],
      };
    },
  });
}
