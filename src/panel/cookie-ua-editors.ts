/**
 * Editores de cookies e User-Agent: cookies enviados e User-Agent (em "Alterar a requisição") e
 * cookies gravados pela resposta (no bloco da resposta). Cada um diz o que vale em cada motor.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { CookieSameSite, RequestChanges, ResponseCookie, Rule } from '../shared/types';
import { USER_AGENT_PRESETS, getUserAgentPresetId } from '../shared/user-agent';
import { createKvScrollArea, getKvRowAttributes, scrollKvAreaToEndOnNextRender } from './kv-scroll';
import { type ListEditorCallbacks, renderNameValueOperationsEditor } from './list-editors';

/** Nota de motor: aviso (amarelo) quando a opção não vale ou vale pela metade no motor da regra. */
function renderEngineNote(text: string, isWarning: boolean): HTMLElement {
  return isWarning
    ? createElement('div', { class: 'help status-warn engine-note' }, createIcon('warning', { tone: 'shelf' }), ` ${text}`)
    : createElement('div', { class: 'help engine-note' }, text);
}

/** Cookies enviados (set/remove). `changes.cookies` nasce aqui quando ainda não existe. */
export function renderRequestCookiesEditor(draft: Rule, changes: RequestChanges, callbacks: ListEditorCallbacks): HTMLElement {
  changes.cookies ??= [];
  return createElement('div', { class: 'stack' },
    createElement('span', { class: 'muted small' }, t('requestChanges.cookies')),
    renderNameValueOperationsEditor(changes.cookies, 'request-change-cookies', {
      add: t('requestChanges.addCookie'), namePlaceholder: 'session_id', valuePlaceholder: t('request.valuePlaceholder'),
    }, callbacks),
    draft.engine === 'page'
      ? renderEngineNote(t('requestChanges.cookiesPageNote'), true)
      : renderEngineNote(t('requestChanges.cookiesCdpNote'), false),
  );
}

/** Regras com "Personalizado" escolhido e o campo ainda vazio (o texto vazio sozinho seria "do navegador"). */
const customUserAgentRuleIds = new Set<string>();

/** User-Agent: do navegador, um preset ou personalizado. */
export function renderUserAgentEditor(draft: Rule, changes: RequestChanges, callbacks: ListEditorCallbacks): HTMLElement {
  const presetId = getUserAgentPresetId(changes.userAgent);
  const selected = presetId === 'none' && customUserAgentRuleIds.has(draft.id) ? 'custom' : presetId;
  const select = createElement('select', {
    class: 'user-agent-select',
    onchange: () => {
      const value = select.value;
      customUserAgentRuleIds.delete(draft.id);
      if (value === 'none') delete changes.userAgent;
      else if (value === 'custom') customUserAgentRuleIds.add(draft.id);
      else changes.userAgent = USER_AGENT_PRESETS.find((preset) => preset.id === value)?.userAgent;
      callbacks.onStructureChanged();
    },
  },
    createElement('option', { value: 'none', selected: selected === 'none' }, t('requestChanges.userAgentBrowser')),
    ...USER_AGENT_PRESETS.map((preset) => createElement('option', { value: preset.id, selected: selected === preset.id }, preset.label)),
    createElement('option', { value: 'custom', selected: selected === 'custom' }, t('requestChanges.userAgentCustom')),
  );
  const customInput = selected === 'none'
    ? null
    : createElement('input', {
        type: 'text', class: 'mono', value: changes.userAgent ?? '', spellcheck: 'false',
        placeholder: 'Mozilla/5.0 (…)',
        // Editar o texto de um preset vira "Personalizado" no próximo redesenho.
        oninput: (e: Event) => {
          const value = (e.target as HTMLInputElement).value;
          if (value.trim()) changes.userAgent = value;
          else delete changes.userAgent;
          customUserAgentRuleIds.add(draft.id);
          callbacks.onValueChanged();
        },
      });
  return createElement('div', { class: 'stack' },
    createElement('span', { class: 'muted small' }, 'User-Agent'),
    select,
    customInput,
    draft.engine === 'page'
      ? renderEngineNote(t('requestChanges.userAgentPageNote'), true)
      : renderEngineNote(t('requestChanges.userAgentCdpNote'), false),
  );
}

const SAME_SITE_VALUES: CookieSameSite[] = ['Lax', 'Strict', 'None'];

/** Cookies gravados pela resposta: nome, valor, path, validade e SameSite. */
export function renderResponseCookiesEditor(draft: Rule, { onStructureChanged, onValueChanged }: ListEditorCallbacks): HTMLElement {
  const scrollKey = 'response-set-cookies';
  const cookies = draft.response.setCookies ?? [];
  const attachCookies = () => { draft.response.setCookies = cookies; };
  const onInput = (apply: (value: string) => void) => (e: Event) => {
    apply((e.target as HTMLInputElement).value);
    attachCookies();
    onValueChanged();
  };
  const rows = cookies.map((cookie, index) =>
    createElement('div', { class: 'list-row set-cookie-row', ...getKvRowAttributes() },
      createElement('input', {
        type: 'text', class: 'mono', value: cookie.name, placeholder: t('editor.cookieName'), 'aria-label': t('editor.cookieName'),
        oninput: onInput((value) => { cookie.name = value; }),
      }),
      createElement('input', {
        type: 'text', class: 'mono', value: cookie.value, placeholder: t('editor.cookieValue'), 'aria-label': t('editor.cookieValue'),
        oninput: onInput((value) => { cookie.value = value; }),
      }),
      createElement('input', {
        type: 'text', class: 'mono', value: cookie.path ?? '', placeholder: '/', 'aria-label': 'Path',
        oninput: onInput((value) => { if (value.trim()) cookie.path = value; else delete cookie.path; }),
      }),
      createElement('input', {
        type: 'number', class: 'mono', min: 0, value: cookie.maxAge ?? '', placeholder: t('editor.cookieMaxAge'),
        title: t('editor.cookieMaxAgeHelp'), 'aria-label': t('editor.cookieMaxAge'),
        oninput: onInput((value) => { if (value === '') delete cookie.maxAge; else cookie.maxAge = Number(value); }),
      }),
      createElement('select', {
        'aria-label': 'SameSite',
        onchange: (e: Event) => {
          const value = (e.target as HTMLSelectElement).value as CookieSameSite | '';
          if (value) cookie.sameSite = value;
          else delete cookie.sameSite;
          attachCookies();
          onValueChanged();
        },
      },
        createElement('option', { value: '', selected: !cookie.sameSite }, 'SameSite'),
        ...SAME_SITE_VALUES.map((value) => createElement('option', { value, selected: cookie.sameSite === value }, value)),
      ),
      createElement('button', {
        class: 'btn btn-icon btn-danger kv-remove-button', title: t('editor.removeCookie'),
        onclick: () => {
          cookies.splice(index, 1);
          if (cookies.length) attachCookies();
          else delete draft.response.setCookies;
          onStructureChanged();
        },
      }, createIcon('x')),
    ),
  );
  const addCookie = () => {
    const cookie: ResponseCookie = { name: '', value: '' };
    cookies.push(cookie);
    attachCookies();
    scrollKvAreaToEndOnNextRender(scrollKey);
    onStructureChanged();
  };
  return createElement('div', { class: 'stack editor-subsection' },
    createElement('span', { class: 'editor-label' }, t('editor.setCookiesTitle')),
    createElement('div', {},
      rows.length ? createKvScrollArea(scrollKey, ...rows) : null,
      createElement('button', { class: 'btn kv-add-button', onclick: addCookie }, createIcon('plus'), ` ${t('editor.addCookie')}`),
    ),
    draft.engine === 'page'
      ? renderEngineNote(t('editor.setCookiesPageNote'), true)
      : renderEngineNote(t('editor.setCookiesCdpNote'), false),
  );
}
