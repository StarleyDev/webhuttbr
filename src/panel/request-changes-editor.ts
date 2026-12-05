/**
 * Bloco "Alterar a requisição" do editor (só no modo modify): redirecionar, headers, query e
 * body da requisição antes de ela sair. Fica recolhido enquanto a regra não altera nada.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { createEmptyRequestChanges } from '../shared/request-transform';
import type { RequestChanges, Rule, UrlMatchType } from '../shared/types';
import { renderBodyActionEditor } from './body-action-editor';
import { renderRequestCookiesEditor, renderUserAgentEditor } from './cookie-ua-editors';
import { renderNameValueOperationsEditor } from './list-editors';

/** Aberto/fechado por regra, preservado entre redesenhos. */
const openStateByRuleId = new Map<string, boolean>();

function countRequestChanges(changes: RequestChanges | undefined): number {
  if (!changes) return 0;
  return (changes.redirectUrl.trim() ? 1 : 0)
    + changes.headers.filter((op) => op.name.trim()).length
    + changes.queryParams.filter((op) => op.name.trim()).length
    + (changes.body.type !== 'none' ? 1 : 0)
    + (changes.cookies?.filter((op) => op.name.trim()).length ?? 0)
    + (changes.userAgent?.trim() ? 1 : 0);
}

/** Ajuda do redirecionamento: com regex e "começa com" o destino troca só o trecho casado. */
function getRedirectHelp(matchType: UrlMatchType): string {
  if (matchType === 'regex') return t('requestChanges.redirectRegexHelp');
  if (matchType === 'startsWith') return t('requestChanges.redirectStartsWithHelp');
  return t('requestChanges.redirectHelp');
}

export interface RequestChangesEditorCallbacks {
  commitDraftChange: () => void;
  onValueChanged: () => void;
}

export function renderRequestChangesCard(draft: Rule, { commitDraftChange, onValueChanged }: RequestChangesEditorCallbacks): HTMLElement {
  // Criado só quando o usuário mexe: regra sem alteração de requisição não grava o bloco vazio.
  const changes = draft.request ?? createEmptyRequestChanges();
  const attachChanges = () => { draft.request = changes; };
  const callbacks = {
    onStructureChanged: () => { attachChanges(); commitDraftChange(); },
    onValueChanged: () => { attachChanges(); onValueChanged(); },
  };

  const changeCount = countRequestChanges(draft.request);
  const details = createElement('details', { class: 'card request-changes' });
  details.open = openStateByRuleId.get(draft.id) ?? changeCount > 0;
  details.addEventListener('toggle', () => openStateByRuleId.set(draft.id, details.open));

  const isRegex = draft.match.matchType === 'regex';
  const isPrefixSwap = isRegex || draft.match.matchType === 'startsWith';
  const redirectInput = createElement('input', {
    type: 'text', class: 'mono', value: changes.redirectUrl, spellcheck: 'false',
    placeholder: isPrefixSwap ? 'http://localhost:3000' : 'http://localhost:3000/api/produtos',
    oninput: (e: Event) => { changes.redirectUrl = (e.target as HTMLInputElement).value; callbacks.onValueChanged(); },
  });

  details.append(
    createElement('summary', { class: 'request-changes-summary' },
      createElement('h3', {}, t('requestChanges.title')),
      changeCount > 0
        ? createElement('span', { class: 'badge badge-mock' }, t('requestChanges.count', { count: changeCount }))
        : createElement('span', { class: 'muted small' }, t('requestChanges.none')),
      createElement('span', { class: 'editor-summary-link' }, t('requestChanges.editHint')),
    ),
    createElement('div', { class: 'stack editor-collapsible-body' },
      createElement('div', { class: 'help' }, t('requestChanges.help')),
      createElement('label', { class: 'field' },
        t('requestChanges.redirect'),
        redirectInput,
        createElement('span', { class: 'help' }, getRedirectHelp(draft.match.matchType)),
      ),
      createElement('div', { class: 'stack' },
        createElement('span', { class: 'muted small' }, t('requestChanges.headers')),
        renderNameValueOperationsEditor(changes.headers, 'request-change-headers', {
          add: t('editor.addHeader'), namePlaceholder: 'Authorization', valuePlaceholder: 'Bearer …',
        }, callbacks),
      ),
      createElement('div', { class: 'stack' },
        createElement('span', { class: 'muted small' }, t('requestChanges.query')),
        renderNameValueOperationsEditor(changes.queryParams, 'request-change-query', {
          add: t('requestChanges.addParam'), namePlaceholder: t('request.paramPlaceholder'), valuePlaceholder: t('request.valuePlaceholder'),
        }, callbacks),
      ),
      renderRequestCookiesEditor(draft, changes, callbacks),
      renderUserAgentEditor(draft, changes, callbacks),
      createElement('div', { class: 'stack' },
        createElement('span', { class: 'muted small' }, t('requestChanges.body')),
        renderBodyActionEditor({
          action: changes.body,
          noneLabel: t('editor.bodyKeep'),
          setAction: (action) => { changes.body = action; },
          scrollKey: 'request-change-json-patch',
          getSampleText: () => draft.curl?.body,
          sampleLabel: t('editor.sampleRequestBody'),
          areTemplatesEnabled: !!draft.templatesEnabled,
          isFileAllowed: false,
          ...callbacks,
        }),
      ),
      draft.engine === 'page'
        ? createElement('div', { class: 'help status-warn' }, createIcon('warning', { tone: 'shelf' }), ` ${t('requestChanges.pageEngineWarning')}`)
        : null,
    ),
  );
  return details;
}
