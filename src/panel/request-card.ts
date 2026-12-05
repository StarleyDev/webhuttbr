/**
 * Card "Requisição" no estilo Postman: barra método + URL + Enviar + Importar cURL,
 * abas Params / Headers / Body da requisição de teste, e o painel de resposta.
 * Logo abaixo da barra fica o padrão de interceptação, que acompanha a URL da barra
 * (origem + caminho) até o usuário editá-lo à mão.
 */
import { applyBodyAction, buildMockBody } from '../shared/body-transform';
import { getUrlWithoutQuery } from '../shared/capture-to-rule';
import { describeFileBody } from '../shared/file-body';
import { CurlParseError, buildCurlCommand, parseCurlCommand } from '../shared/curl-parser';
import { createElement, showToast } from '../shared/dom';
import { maskCurlRequest } from '../shared/sensitive-data';
import { createIcon } from '../shared/icons';
import { isDefaultRuleName, t, type TranslationKey } from '../shared/i18n';
import { getQueryEntries, isNameValueConditionMatching, isUrlMatching } from '../shared/match';
import { isRequestBodyConditionMatching, isRuleNeedingRequestBody } from '../shared/request-transform';
import { HIT_LIMIT_MAX } from '../shared/rule-validation';
import type { ScriptArgumentsInput } from '../shared/script-action';
import { renderRuleTemplates } from '../shared/template';
import { isResponseStatusAccepted, resolveRuleForHit } from '../shared/response-sequence';
import { type DiffLine, diffLines } from '../shared/hit-change';
import type { CurlExecutionResult, CurlRequest, HeaderEntry, Rule, RuntimeMessage, UrlMatchType } from '../shared/types';
import { createKvScrollArea, getKvRowAttributes, scrollKvAreaToEndOnNextRender } from './kv-scroll';
import { getMaskedToastSuffix, isSensitiveDataMaskEnabled } from './privacy-mask';
import { renderNameValueListEditor } from './list-editors';
import { getScriptPreviewState } from './script-sandbox';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

/** Guarda a chave, não o texto: o idioma pode mudar com o painel aberto. */
const MATCH_TYPE_LABEL_KEYS: Record<UrlMatchType, TranslationKey> = {
  contains: 'match.contains',
  startsWith: 'match.startsWith',
  equals: 'match.equals',
  wildcard: 'match.wildcard',
  regex: 'match.regex',
};

type RequestTab = 'params' | 'headers' | 'body' | 'test';
type ResponseTab = 'body' | 'headers' | 'preview';

/** Estado visual por regra, preservado entre redesenhos do editor. */
interface RequestCardUiState {
  requestTab: RequestTab;
  responseTab: ResponseTab;
  isImportOpen: boolean;
  /** Padrão de interceptação acompanha a URL da barra? */
  isPatternLinked?: boolean;
  isSending: boolean;
  result?: CurlExecutionResult;
  /** "Comparar" pediu a prévia: rola até ela quando a resposta aparecer. */
  shouldScrollToResponse?: boolean;
}
const uiStateByRule = new Map<string, RequestCardUiState>();

/**
 * Body em texto da última resposta do "Enviar" desta regra (undefined = ainda não enviou, falhou,
 * é binária ou veio cortada). Serve de amostra para testar regex e escolher campos JSON.
 */
export function getTestResponseBody(ruleId: string): string | undefined {
  const result = uiStateByRule.get(ruleId)?.result;
  return result?.ok && !result.isBinary && !result.isTruncated ? result.body : undefined;
}

/**
 * Dados para testar o código JS na chamada N (1 = a própria regra; 2+ = passos da sequência):
 * a requisição de teste e, fora do mock, a resposta do Enviar. undefined = ainda sem resposta.
 */
export function getScriptTestInput(draft: Rule, hitCount: number, attachRuntimeVariables: (rule: Rule) => Rule): ScriptArgumentsInput | undefined {
  const rule = resolveRuleForHit(attachRuntimeVariables(draft), hitCount);
  const curl = draft.curl;
  const request = { url: curl?.url || draft.match.url, method: curl?.method ?? 'GET', headers: curl?.headers ?? [], bodyText: curl?.body };
  if (rule.mode === 'mock') return { request, hitCount, rule };
  const result = uiStateByRule.get(draft.id)?.result;
  const body = getTestResponseBody(draft.id);
  if (!result || body === undefined) return undefined;
  return { request, response: { status: result.status, headers: result.headers, bodyText: body }, hitCount, rule };
}

function getUiState(draft: Rule): RequestCardUiState {
  let state = uiStateByRule.get(draft.id);
  if (!state) {
    state = { requestTab: 'params', responseTab: 'body', isImportOpen: false, isSending: false };
    uiStateByRule.set(draft.id, state);
  }
  if (state.isPatternLinked === undefined) {
    // Regra já salva: só fica vinculada se o padrão é exatamente o derivado da URL.
    state.isPatternLinked = !draft.match.url || (!!draft.curl
      && draft.match.matchType === 'contains'
      && draft.match.url === getUrlWithoutQuery(draft.curl.url));
  }
  return state;
}

function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** Requisição de teste da regra (cria a partir do padrão quando ainda não existe). */
function ensureCurlRequest(draft: Rule): CurlRequest {
  draft.curl ??= {
    url: /^https?:\/\//i.test(draft.match.url) ? draft.match.url : '',
    method: draft.match.methods[0] ?? 'GET',
    headers: [],
  };
  return draft.curl;
}

/** URL da barra mudou: atualiza o padrão (se vinculado) e o nome padrão da regra. */
function syncPatternFromRequest(draft: Rule, state: RequestCardUiState): void {
  const request = ensureCurlRequest(draft);
  if (state.isPatternLinked) {
    draft.match.matchType = 'contains';
    draft.match.url = getUrlWithoutQuery(request.url);
    if (draft.match.methods.length <= 1) draft.match.methods = [request.method];
  }
  if (!draft.name.trim() || isDefaultRuleName(draft.name) || /^[A-Z]+ \//.test(draft.name)) {
    try {
      draft.name = `${request.method} ${new URL(request.url).pathname}`;
    } catch {
      // URL ainda incompleta: mantém o nome.
    }
  }
}

function renderTabs<T extends string>(tabs: Array<{ value: T; label: string }>, current: T, onSelect: (tab: T) => void): HTMLElement {
  return createElement('div', { class: 'pm-tabs' },
    ...tabs.map((tab) =>
      createElement('button', {
        type: 'button',
        class: tab.value === current ? 'active' : '',
        onclick: () => onSelect(tab.value),
      }, tab.label),
    ),
  );
}

/** Tabela chave/valor no estilo Postman (usada em Params e Headers). */
function renderKeyValueTable(
  entries: HeaderEntry[],
  scrollKey: string,
  placeholders: { name: string; value: string },
  onValueChanged: () => void,
  onStructureChanged: () => void,
): HTMLElement {
  const rows = entries.map((entry, index) =>
    createElement('tr', getKvRowAttributes(),
      createElement('td', {}, createElement('input', {
        type: 'text', class: 'mono', value: entry.name, placeholder: placeholders.name,
        oninput: (e: Event) => { entry.name = (e.target as HTMLInputElement).value; onValueChanged(); },
      })),
      createElement('td', {}, createElement('input', {
        type: 'text', class: 'mono', value: entry.value, placeholder: placeholders.value,
        oninput: (e: Event) => { entry.value = (e.target as HTMLInputElement).value; onValueChanged(); },
      })),
      createElement('td', { class: 'pm-kv-remove-cell' }, createElement('button', {
        class: 'btn btn-icon btn-danger kv-remove-button', title: t('request.remove'),
        onclick: () => { entries.splice(index, 1); onStructureChanged(); },
      }, createIcon('x'))),
    ),
  );
  return createElement('div', {},
    createKvScrollArea(scrollKey,
      createElement('table', { class: 'pm-kv' },
        createElement('thead', {}, createElement('tr', {},
          createElement('th', { class: 'pm-kv-name' }, t('request.key')), createElement('th', {}, t('request.value')), createElement('th', { class: 'pm-kv-remove-cell' }),
        )),
        createElement('tbody', {}, ...rows),
      ),
    ),
    createElement('button', {
      class: 'btn kv-add-button',
      onclick: () => { entries.push({ name: '', value: '' }); scrollKvAreaToEndOnNextRender(scrollKey); onStructureChanged(); },
    }, createIcon('plus'), ` ${t('request.add')}`),
  );
}

function getQueryParams(url: string): HeaderEntry[] {
  try {
    return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function setQueryParams(url: string, params: HeaderEntry[]): string {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    for (const param of params) if (param.name) parsed.searchParams.append(param.name, param.value);
    return parsed.toString();
  } catch {
    return url;
  }
}

// ───────────────────────────── barra e importação ─────────────────────────────

function renderImportArea(draft: Rule, state: RequestCardUiState, { redrawEditor, commitDraftChange }: Pick<RequestCardCallbacks, 'redrawEditor' | 'commitDraftChange'>): HTMLElement {
  const textarea = createElement('textarea', {
    rows: 6, spellcheck: 'false',
    placeholder: t('request.curlPlaceholder'),
  });
  setTimeout(() => textarea.focus(), 0);

  const applyCurl = () => {
    let request: CurlRequest;
    try {
      request = parseCurlCommand(textarea.value);
    } catch (error) {
      showToast(error instanceof CurlParseError ? error.message : t('request.curlInvalid', { error: (error as Error).message }), 'error');
      return;
    }
    draft.curl = request;
    state.isPatternLinked = true;
    state.isImportOpen = false;
    state.result = undefined;
    state.requestTab = request.body !== undefined ? 'body' : 'headers';
    syncPatternFromRequest(draft, state);
    commitDraftChange();
    showToast(t('request.curlApplied', { method: request.method, url: request.url }));
  };
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) applyCurl();
  });

  return createElement('div', { class: 'stack pm-import' },
    createElement('div', { class: 'help' },
      t('request.curlHelp')),
    textarea,
    createElement('div', { class: 'row' },
      createElement('button', { class: 'btn btn-primary', onclick: applyCurl }, t('panel.import')),
      createElement('button', { class: 'btn', 'data-shortcut': 'cancel-import', onclick: () => { state.isImportOpen = false; redrawEditor(); } }, t('common.cancel')),
    ),
  );
}

async function sendTestRequest(
  draft: Rule,
  state: RequestCardUiState,
  redrawEditor: () => void,
  responseTab: ResponseTab = 'body',
): Promise<void> {
  const request = ensureCurlRequest(draft);
  if (!/^https?:\/\//i.test(request.url)) {
    showToast(t('request.sendNeedsUrl'), 'error');
    return;
  }
  state.isSending = true;
  redrawEditor();
  try {
    const message: RuntimeMessage = { type: 'executeCurlRequest', request };
    state.result = (await chrome.runtime.sendMessage(message)) as CurlExecutionResult;
    state.responseTab = responseTab;
  } finally {
    state.isSending = false;
    redrawEditor();
  }
}

function renderRequestBar(
  draft: Rule,
  state: RequestCardUiState,
  { redrawEditor, commitDraftChange }: Pick<RequestCardCallbacks, 'redrawEditor' | 'commitDraftChange'>,
  onValueChanged: () => void,
): HTMLElement {
  const request = ensureCurlRequest(draft);
  const methodSelect = createElement('select', {
    class: `pm-method method-${request.method.toLowerCase()}`,
    onchange: (e: Event) => {
      request.method = (e.target as HTMLSelectElement).value;
      syncPatternFromRequest(draft, state);
      commitDraftChange();
    },
  }, ...HTTP_METHODS.map((m) => createElement('option', { value: m, selected: m === request.method }, m)));

  const urlInput = createElement('input', {
    type: 'text', class: 'pm-url mono', value: request.url, spellcheck: 'false',
    placeholder: t('request.urlPlaceholder'),
    oninput: (e: Event) => {
      request.url = (e.target as HTMLInputElement).value.trim();
      syncPatternFromRequest(draft, state);
      onValueChanged();
    },
    // Ao sair do campo, redesenha (padrão, params e nome refletem a URL nova).
    onchange: () => commitDraftChange(),
    onkeydown: (e: Event) => {
      if ((e as KeyboardEvent).key === 'Enter') void sendTestRequest(draft, state, redrawEditor);
    },
  });

  return createElement('div', { class: 'pm-bar' },
    methodSelect,
    urlInput,
    createElement('button', {
      class: 'btn btn-primary pm-send', disabled: state.isSending, 'data-shortcut': 'send', title: t('request.sendTitle'),
      onclick: () => void sendTestRequest(draft, state, redrawEditor),
    }, createIcon(state.isSending ? 'reload' : 'send'), ` ${state.isSending ? t('request.sending') : t('request.send')}`),
    createElement('button', {
      class: `btn ${state.isImportOpen ? 'active' : ''}`,
      title: t('request.importCurlTitle'),
      onclick: () => { state.isImportOpen = !state.isImportOpen; redrawEditor(); },
    }, createIcon('clipboard-paste', { tone: 'incoming' }), createElement('span', { class: 'pm-bar-label' }, t('request.importCurl'))),
    createElement('button', {
      class: 'btn btn-icon', title: t('request.copyCurl'),
      onclick: async () => {
        const isMaskEnabled = isSensitiveDataMaskEnabled();
        await navigator.clipboard.writeText(buildCurlCommand(isMaskEnabled ? maskCurlRequest(request) : request));
        showToast(t('request.curlCopied') + (isMaskEnabled ? getMaskedToastSuffix() : ''));
      },
    }, createIcon('copy')),
  );
}

// ───────────────────────────── padrão de interceptação ─────────────────────────────

function renderInterceptPattern(draft: Rule, state: RequestCardUiState, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const typeSelect = createElement('select', {
    class: 'pm-intercept-type',
    onchange: (e: Event) => {
      draft.match.matchType = (e.target as HTMLSelectElement).value as UrlMatchType;
      state.isPatternLinked = false;
      commitDraftChange();
    },
  }, ...(Object.keys(MATCH_TYPE_LABEL_KEYS) as UrlMatchType[]).map((type) =>
    createElement('option', { value: type, selected: draft.match.matchType === type }, t(MATCH_TYPE_LABEL_KEYS[type])),
  ));

  const patternInput = createElement('input', {
    type: 'text', class: 'mono grow', value: draft.match.url, spellcheck: 'false',
    placeholder: t('request.patternPlaceholder'),
    oninput: (e: Event) => {
      draft.match.url = (e.target as HTMLInputElement).value;
      state.isPatternLinked = false;
      linkLabel.textContent = '';
      onValueChanged();
    },
  });

  const isAnyMethod = draft.match.methods.length === 0;
  const methodsSelect = createElement('select', {
    class: 'pm-intercept-methods',
    title: t('request.methodsTitle'),
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      draft.match.methods = value === '*' ? [] : [value];
      onValueChanged();
    },
  },
    createElement('option', { value: '*', selected: isAnyMethod }, t('request.anyMethod')),
    ...HTTP_METHODS.map((m) => createElement('option', {
      value: m, selected: draft.match.methods.length === 1 && draft.match.methods[0] === m,
    }, t('request.onlyMethod', { method: m }))),
    draft.match.methods.length > 1
      ? createElement('option', { value: draft.match.methods[0], selected: true }, t('request.severalMethods', { methods: draft.match.methods.join(', ') }))
      : null,
  );

  const linkLabel = createElement('span', { class: 'help pm-intercept-link', title: t('request.patternLinkedTitle') },
    ...(state.isPatternLinked ? [createIcon('link', { tone: 'ref' }), ` ${t('request.patternLinked')}`] : []));

  return createElement('div', { class: 'pm-intercept' },
    createElement('span', { class: 'pm-intercept-label' }, t('request.interceptWhen')),
    typeSelect,
    patternInput,
    methodsSelect,
    linkLabel,
    !state.isPatternLinked && draft.curl?.url
      ? createElement('button', {
          class: 'icon-button', title: t('request.relinkPattern'),
          onclick: () => { state.isPatternLinked = true; syncPatternFromRequest(draft, state); commitDraftChange(); },
        }, createIcon('link', { tone: 'ref' }))
      : null,
  );
}

/** Aberto/fechado por regra, preservado entre redesenhos. */
const conditionsOpenByRuleId = new Map<string, boolean>();

function countActiveConditions(match: Rule['match']): number {
  return [
    match.graphqlOperation?.trim(), match.bodyContains, match.hitLimit, match.probability,
    match.requestHeaders?.some((c) => c.name.trim()), match.queryParams?.some((c) => c.name.trim()),
  ].filter(Boolean).length;
}

/**
 * Condições além da URL/método: operação GraphQL, texto no body, limite de chamadas, chance,
 * headers e query params da requisição.
 */
function renderMatchConditions(draft: Rule, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const activeCount = countActiveConditions(draft.match);
  const details = createElement('details', { class: 'pm-conditions' });
  details.open = conditionsOpenByRuleId.get(draft.id) ?? activeCount > 0;
  details.addEventListener('toggle', () => conditionsOpenByRuleId.set(draft.id, details.open));
  const countLabel = createElement('span', { class: 'muted small' }, activeCount ? t('conditions.activeCount', { count: activeCount }) : '');
  const updateCount = () => {
    const count = countActiveConditions(draft.match);
    countLabel.textContent = count ? t('conditions.activeCount', { count }) : '';
  };
  const setOptional = <K extends 'graphqlOperation' | 'bodyContains'>(key: K, value: string) => {
    if (value === '') delete draft.match[key];
    else draft.match[key] = value;
    updateCount();
    onValueChanged();
  };
  const setOptionalNumber = (key: 'hitLimit' | 'probability', value: string) => {
    if (value === '') delete draft.match[key];
    else draft.match[key] = Number(value);
    updateCount();
    onValueChanged();
  };
  const listCallbacks = {
    onStructureChanged: commitDraftChange,
    onValueChanged: () => { updateCount(); onValueChanged(); },
  };
  // A lista nasce quando o usuário adiciona a primeira linha; vazia, some ao salvar.
  draft.match.requestHeaders ??= [];
  draft.match.queryParams ??= [];

  const field = (label: string, input: HTMLElement) => createElement('label', { class: 'field' }, label, input);
  details.append(
    createElement('summary', { class: 'small' }, t('conditions.title'), ' ', countLabel),
    createElement('div', { class: 'stack pm-conditions-box' },
      createElement('div', { class: 'grid-3' },
        field(t('conditions.graphql'), createElement('input', {
          type: 'text', class: 'mono', value: draft.match.graphqlOperation ?? '', placeholder: 'GetProducts', spellcheck: 'false',
          oninput: (e: Event) => setOptional('graphqlOperation', (e.target as HTMLInputElement).value.trim()),
        })),
        field(t('conditions.bodyContains'), createElement('input', {
          type: 'text', class: 'mono', value: draft.match.bodyContains ?? '', placeholder: '"tipo":"pix"', spellcheck: 'false',
          oninput: (e: Event) => setOptional('bodyContains', (e.target as HTMLInputElement).value),
        })),
        field(t('conditions.hitLimit'), createElement('input', {
          type: 'number', min: 1, max: HIT_LIMIT_MAX, value: draft.match.hitLimit ?? '', placeholder: t('conditions.hitLimitAlways'),
          oninput: (e: Event) => setOptionalNumber('hitLimit', (e.target as HTMLInputElement).value),
        })),
        field(t('conditions.probability'), createElement('input', {
          type: 'number', min: 1, max: 99, value: draft.match.probability ?? '', placeholder: '100',
          oninput: (e: Event) => setOptionalNumber('probability', (e.target as HTMLInputElement).value),
        })),
      ),
      createElement('div', { class: 'help' }, t('conditions.help')),
      createElement('div', { class: 'stack' },
        createElement('span', { class: 'muted small' }, t('conditions.requestHeaders')),
        renderNameValueListEditor(draft.match.requestHeaders, 'condition-headers', {
          add: t('editor.addHeader'), namePlaceholder: 'X-Tenant', valuePlaceholder: t('conditions.valuePlaceholder'), remove: t('conditions.remove'),
        }, listCallbacks),
      ),
      createElement('div', { class: 'stack' },
        createElement('span', { class: 'muted small' }, t('conditions.queryParams')),
        renderNameValueListEditor(draft.match.queryParams, 'condition-query', {
          add: t('requestChanges.addParam'), namePlaceholder: 'page', valuePlaceholder: t('conditions.valuePlaceholder'), remove: t('conditions.remove'),
        }, listCallbacks),
      ),
      createElement('div', { class: 'help' }, t('conditions.entriesHelp')),
    ),
  );
  return details;
}

function renderMatchTester(draft: Rule): HTMLElement {
  const urlInput = createElement('input', { type: 'text', class: 'mono grow', placeholder: t('request.testUrlPlaceholder') });
  const methodSelect = createElement('select', { style: 'width: 110px' },
    ...HTTP_METHODS.map((m) => createElement('option', { value: m }, m)),
  );
  const resultLabel = createElement('span', { class: 'small', style: 'min-width: 110px' });
  // Só aparece quando a regra tem condição de body (GraphQL, "body contém").
  const needsBody = isRuleNeedingRequestBody(draft);
  const bodyInput = createElement('textarea', { rows: 4, spellcheck: 'false', placeholder: t('request.testBodyPlaceholder') });
  bodyInput.value = draft.curl?.body ?? '';
  const updateResult = () => {
    if (!urlInput.value) {
      resultLabel.textContent = '';
      return;
    }
    const urlMatches = isUrlMatching(urlInput.value, draft.match.url, draft.match.matchType);
    const methodMatches = draft.match.methods.length === 0 || draft.match.methods.includes(methodSelect.value);
    const bodyMatches = isRequestBodyConditionMatching(draft, { url: urlInput.value, bodyText: bodyInput.value || undefined });
    // Headers não entram no teste (não há como digitá-los aqui); a query vem da própria URL.
    const queryMatches = isNameValueConditionMatching(getQueryEntries(urlInput.value), draft.match.queryParams, false);
    const matches = urlMatches && methodMatches && bodyMatches && queryMatches;
    const message = matches ? t('request.testMatches')
      : !urlMatches ? t('request.testNoMatch')
        : !methodMatches ? t('request.testMethodMismatch')
          : !bodyMatches ? t('request.testBodyMismatch')
            : t('request.testQueryMismatch');
    resultLabel.replaceChildren(createIcon(matches ? 'circle-check' : 'circle-x'), ` ${message}`);
    resultLabel.className = `small ${matches ? 'status-ok' : 'status-error'}`;
  };
  urlInput.addEventListener('input', updateResult);
  methodSelect.addEventListener('change', updateResult);
  bodyInput.addEventListener('input', updateResult);
  return createElement('div', { class: 'stack' },
    createElement('div', { class: 'help' }, t('request.testHelp')),
    createElement('div', { class: 'row' }, methodSelect, urlInput, resultLabel),
    needsBody ? bodyInput : null,
  );
}

// ───────────────────────────── abas da requisição ─────────────────────────────

function renderRequestTabContent(draft: Rule, state: RequestCardUiState, commitDraftChange: () => void, onValueChanged: () => void): HTMLElement {
  const request = ensureCurlRequest(draft);
  switch (state.requestTab) {
    case 'params': {
      const params = getQueryParams(request.url);
      const applyParamsToUrl = () => { request.url = setQueryParams(request.url, params); syncPatternFromRequest(draft, state); };
      if (!/^https?:\/\//i.test(request.url)) {
        return createElement('div', { class: 'help' }, t('request.paramsNeedUrl'));
      }
      return renderKeyValueTable(params, 'request-params', { name: t('request.paramPlaceholder'), value: t('request.valuePlaceholder') },
        () => { applyParamsToUrl(); onValueChanged(); },
        () => { applyParamsToUrl(); commitDraftChange(); });
    }
    case 'headers':
      return createElement('div', { class: 'stack' },
        createElement('div', { class: 'help' },
          t('request.headersHelp')),
        renderKeyValueTable(request.headers, 'request-headers', { name: 'Authorization', value: 'Bearer …' }, onValueChanged, commitDraftChange),
      );
    case 'body': {
      const textarea = createElement('textarea', {
        rows: 8, spellcheck: 'false', placeholder: t('request.bodyPlaceholder'),
        oninput: (e: Event) => {
          const value = (e.target as HTMLTextAreaElement).value;
          request.body = value === '' ? undefined : value;
          onValueChanged();
        },
      });
      textarea.value = request.body ?? '';
      return createElement('div', { class: 'stack' },
        ['GET', 'HEAD'].includes(request.method)
          ? createElement('div', { class: 'help' }, t('request.methodHasNoBody', { method: request.method }))
          : null,
        textarea,
      );
    }
    case 'test':
      return renderMatchTester(draft);
  }
}

// ───────────────────────────── resposta ─────────────────────────────

/** Destaca o "▶ Enviar" da dica, como o botão. */
function renderTextWithSendHighlight(text: string): Node[] {
  return text.split(/(▶\s*\S+)/).filter(Boolean).map((part) =>
    part.startsWith('▶') ? createElement('span', { class: 'pm-send-hint' }, part) : document.createTextNode(part));
}

/** Linhas do antes × depois, com o mesmo visual do log. */
function renderDiffBlock(lines: DiffLine[]): HTMLElement {
  return createElement('pre', { class: 'code diff' },
    ...lines.map((line) => createElement('div', { class: `diff-${line.kind}` },
      `${line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}${line.text}`)));
}

/**
 * Aba "Com a regra aplicada": compara a resposta real do Enviar com o que a página receberia na
 * 1ª chamada (1ª resposta da sequência), com status original → novo, atraso e o body linha a linha.
 */
function renderRulePreview(
  draft: Rule,
  result: CurlExecutionResult,
  attachRuntimeVariables: (rule: Rule) => Rule,
  redrawEditor: () => void,
): HTMLElement {
  const parts: HTMLElement[] = [createElement('div', { class: 'help' }, t('request.previewHelp'))];
  try {
    const request = ensureCurlRequest(draft);
    // Mostra as variáveis {{…}} já trocadas, como na primeira chamada desta requisição de teste.
    // Com as variáveis do grupo ({{vars.*}}) e do ambiente ativo ({{env.*}}), como os motores aplicam.
    const rule = renderRuleTemplates(resolveRuleForHit(attachRuntimeVariables(draft), 1), {
      url: request.url, method: request.method, headers: request.headers, bodyText: request.body, hitCount: 1,
    });
    if ((draft.sequence?.steps.length ?? 0) > 0) {
      parts.push(createElement('div', { class: 'muted small' }, t('request.previewFirstOfSequence')));
    }
    if (rule.mode === 'fail') {
      parts.push(createElement('div', { class: 'status-warn small' }, t('request.previewFail')));
      return createElement('div', { class: 'stack rule-preview' }, ...parts);
    }
    if (rule.mode === 'stream') {
      parts.push(createElement('div', { class: 'status-warn small' }, t('request.previewStream')));
      return createElement('div', { class: 'stack rule-preview' }, ...parts);
    }
    if (!isResponseStatusAccepted(rule, result.status)) {
      parts.push(createElement('div', { class: 'status-warn small' },
        t('request.previewStatusNotAccepted', { status: result.status, filter: rule.response.whenStatus ?? '' })));
      return createElement('div', { class: 'stack rule-preview' }, ...parts);
    }
    let body: string;
    let status = rule.response.status ?? (rule.mode === 'mock' ? 200 : result.status);
    if (rule.response.body.type === 'script') {
      // Código JS roda na sandbox (assíncrono): mostra "rodando" e redesenha quando terminar.
      const input = getScriptTestInput(draft, 1, attachRuntimeVariables);
      const state = input ? getScriptPreviewState(rule.response.body.code, input, redrawEditor) : undefined;
      if (!state || state.status === 'running') {
        parts.push(createElement('div', { class: 'muted small' }, t('request.previewScriptRunning')));
        return createElement('div', { class: 'stack rule-preview' }, ...parts);
      }
      const originalBody = rule.mode === 'mock' ? '' : result.body;
      if (state.status === 'failed') {
        parts.push(createElement('div', { class: 'status-warn small' }, t('request.previewScriptError', { error: state.error })));
        body = originalBody;
      } else {
        body = state.result.body ?? originalBody;
        status = state.result.status ?? status;
      }
    } else if (rule.response.body.type === 'file') {
      // Arquivo local binário não vira texto: a prévia mostra nome, tamanho e tipo.
      body = describeFileBody(rule.response.body);
    } else {
      body = rule.mode === 'mock' ? buildMockBody(rule.response.body) : applyBodyAction(result.body, rule.response.body);
    }
    parts.push(createElement('div', { class: 'row wrap small rule-preview-summary' },
      createElement('span', {}, status === result.status
        ? t('request.previewStatusSame', { status })
        : t('request.previewStatusChanged', { from: result.status, to: status })),
      rule.delayMs > 0 ? createElement('span', { class: 'muted' }, t('request.previewDelay', { ms: rule.delayMs })) : null,
    ));
    // Resposta binária não vira texto comparável: mostra só o que a página receberia.
    const lines = result.isBinary
      ? tryFormatJson(body).split('\n').map((text) => ({ kind: 'added' as const, text }))
      : diffLines(tryFormatJson(result.body), tryFormatJson(body));
    const hasChanges = lines.some((line) => line.kind !== 'same');
    parts.push(
      createElement('div', { class: 'muted small' }, hasChanges ? t('request.previewBodyDiff') : t('request.previewBodyUnchanged')),
      renderDiffBlock(lines),
    );
  } catch (error) {
    parts.push(createElement('div', { class: 'status-error small' }, t('request.previewError', { error: (error as Error).message })));
  }
  return createElement('div', { class: 'stack rule-preview' }, ...parts);
}

function renderResponsePanel(
  draft: Rule,
  state: RequestCardUiState,
  { redrawEditor, commitDraftChange, attachRuntimeVariables }: Pick<RequestCardCallbacks, 'redrawEditor' | 'commitDraftChange' | 'attachRuntimeVariables'>,
): HTMLElement {
  const result = state.result;
  if (state.isSending) return createElement('div', { class: 'pm-response muted' }, t('request.sending'));
  if (!result) {
    return createElement('div', { class: 'pm-response pm-response-empty muted small' },
      ...renderTextWithSendHighlight(t('request.responseEmpty')));
  }
  if (!result.ok) {
    return createElement('div', { class: 'pm-response status-error' }, t('request.sendFailed', { error: result.error ?? t('request.unknownError') }));
  }

  let content: HTMLElement;
  if (state.responseTab === 'headers') {
    content = createElement('pre', { class: 'code' }, result.headers.map((h) => `${h.name}: ${h.value}`).join('\n'));
  } else if (state.responseTab === 'preview') {
    content = renderRulePreview(draft, result, attachRuntimeVariables, redrawEditor);
  } else if (result.isBinary) {
    content = createElement('div', { class: 'muted small' },
      t('request.binaryResponse', { size: formatSize(result.totalBytes), type: result.contentType || t('listen.noContentType') }));
  } else {
    content = createElement('pre', { class: 'code', style: 'max-height: 360px' }, tryFormatJson(result.body));
  }
  // Resposta cortada não vira body da regra: a regra entregaria só o começo do JSON.
  const canUseAsBody = !result.isBinary && !result.isTruncated;

  const statusClass = result.status < 400 ? 'status-ok' : 'status-error';
  return createElement('div', { class: 'pm-response stack' },
    createElement('div', { class: 'row wrap' },
      createElement('strong', {}, t('request.response')),
      createElement('span', { class: statusClass }, `${result.status} ${result.statusText}`),
      createElement('span', { class: 'muted small' }, `${result.durationMs} ms`),
      createElement('span', { class: 'muted small' }, formatSize(result.totalBytes)),
      createElement('div', { class: 'grow' }),
      createElement('button', {
        class: 'btn btn-primary', disabled: !canUseAsBody,
        title: canUseAsBody ? t('request.useAsBodyTitle') : t('request.cannotUseAsBodyTitle'),
        onclick: () => {
          draft.response.body = { type: 'replace', content: tryFormatJson(result.body) };
          commitDraftChange();
          showToast(t('request.usedAsBody'));
        },
      }, createIcon('file-json', { tone: 'incoming' }), ` ${t('request.useAsBody')}`),
    ),
    renderTabs<ResponseTab>(
      [{ value: 'body', label: 'Body' }, { value: 'headers', label: `Headers (${result.headers.length})` }, { value: 'preview', label: t('request.tabPreview') }],
      state.responseTab,
      (tab) => { state.responseTab = tab; redrawEditor(); },
    ),
    result.isTruncated && createElement('div', { class: 'status-warn small' },
      t('request.truncatedNotice', { size: formatSize(result.totalBytes) })),
    content,
  );
}

export interface RequestCardCallbacks {
  /** Só redesenha (troca de aba, abrir importação…): não marca a regra como alterada. */
  redrawEditor: () => void;
  /** A regra mudou e o editor precisa ser redesenhado. */
  commitDraftChange: () => void;
  /** A regra mudou num campo de texto (sem redesenhar, para não perder o foco). */
  onValueChanged: () => void;
  /** Cópia da regra com as variáveis do grupo e do ambiente ativo, para a prévia. */
  attachRuntimeVariables: (rule: Rule) => Rule;
}

export interface RequestCardDisplay {
  /** Posição da regra na lista, mostrada como "Prioridade #N" (sem valor: não aparece). */
  priority?: number;
}

/**
 * Abre a aba "Com a regra aplicada" (antes × depois) e rola até ela. Sem resposta ainda, envia a
 * requisição de teste primeiro (sem URL, o envio avisa o que falta).
 */
export function openRulePreview(draft: Rule, redrawEditor: () => void): void {
  const state = getUiState(draft);
  state.responseTab = 'preview';
  state.shouldScrollToResponse = true;
  if (state.isSending) return;
  if (!state.result?.ok) void sendTestRequest(draft, state, redrawEditor, 'preview');
  else redrawEditor();
}

/** Card completo: barra, padrão de interceptação, abas da requisição e resposta. */
export function renderRequestCard(draft: Rule, callbacks: RequestCardCallbacks, display: RequestCardDisplay = {}): HTMLElement {
  const { redrawEditor, commitDraftChange, onValueChanged } = callbacks;
  const state = getUiState(draft);
  const request = ensureCurlRequest(draft);
  const requestTabs: Array<{ value: RequestTab; label: string }> = [
    { value: 'params', label: `Params${getQueryParams(request.url).length ? ` (${getQueryParams(request.url).length})` : ''}` },
    { value: 'headers', label: `Headers${request.headers.length ? ` (${request.headers.length})` : ''}` },
    { value: 'body', label: 'Body' },
    { value: 'test', label: t('request.tabTest') },
  ];

  const responsePanel = renderResponsePanel(draft, state, { redrawEditor, commitDraftChange, attachRuntimeVariables: callbacks.attachRuntimeVariables });
  if (state.shouldScrollToResponse && state.result && !state.isSending) {
    state.shouldScrollToResponse = false;
    requestAnimationFrame(() => responsePanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
  return createElement('div', { class: 'card stack' },
    createElement('div', { class: 'editor-card-head' },
      createElement('h3', {}, t('request.title')),
      display.priority ? createElement('span', { class: 'editor-priority mono' }, t('editor.priority', { position: display.priority })) : null,
    ),
    renderRequestBar(draft, state, { redrawEditor, commitDraftChange }, onValueChanged),
    state.isImportOpen ? renderImportArea(draft, state, { redrawEditor, commitDraftChange }) : null,
    renderInterceptPattern(draft, state, commitDraftChange, onValueChanged),
    renderMatchConditions(draft, commitDraftChange, onValueChanged),
    renderTabs(requestTabs, state.requestTab, (tab) => { state.requestTab = tab; redrawEditor(); }),
    renderRequestTabContent(draft, state, commitDraftChange, onValueChanged),
    responsePanel,
  );
}
