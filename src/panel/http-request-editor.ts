/**
 * Partes do editor de requisição que não dependem de regra: tabela chave/valor, abas Params /
 * Headers / Body de uma `CurlRequest`, envio pelo service worker e o conteúdo da resposta.
 * Usadas pelo card da regra (request-card.ts) e pelo editor das Coleções (collections-view.ts).
 */
import { createElement } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t } from '../shared/i18n';
import type { CurlExecutionResult, CurlRequest, HeaderEntry, RuntimeMessage } from '../shared/types';
import { createKvScrollArea, getKvRowAttributes, scrollKvAreaToEndOnNextRender } from './kv-scroll';
import { renderCodeField } from './code-field';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

export type RequestPartTab = 'params' | 'headers' | 'body';
export type ResponsePartTab = 'body' | 'headers';

export function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function renderTabs<T extends string>(tabs: Array<{ value: T; label: string }>, current: T, onSelect: (tab: T) => void): HTMLElement {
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
export function renderKeyValueTable(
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

export function getQueryParams(url: string): HeaderEntry[] {
  try {
    return [...new URL(url).searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

export function setQueryParams(url: string, params: HeaderEntry[]): string {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    for (const param of params) if (param.name) parsed.searchParams.append(param.name, param.value);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Rótulos das abas da requisição, com a contagem de params e headers. */
export function getRequestPartTabs(request: CurlRequest): Array<{ value: RequestPartTab; label: string }> {
  const paramCount = getQueryParams(request.url).length;
  return [
    { value: 'params', label: `Params${paramCount ? ` (${paramCount})` : ''}` },
    { value: 'headers', label: `Headers${request.headers.length ? ` (${request.headers.length})` : ''}` },
    { value: 'body', label: 'Body' },
  ];
}

export interface RequestPartCallbacks {
  /** A URL mudou pela aba Params (o card da regra acompanha o padrão de interceptação). */
  onUrlChanged?: () => void;
  /** Mudou a estrutura (linha nova/removida): redesenha. */
  commitChange: () => void;
  /** Mudou o texto de um campo (sem redesenhar, para não perder o foco). */
  onValueChanged: () => void;
}

/** Conteúdo da aba Params, Headers ou Body de uma requisição. */
export function renderRequestPartContent(request: CurlRequest, tab: RequestPartTab, callbacks: RequestPartCallbacks): HTMLElement {
  const { commitChange, onValueChanged } = callbacks;
  switch (tab) {
    case 'params': {
      if (!isHttpUrl(request.url)) return createElement('div', { class: 'help' }, t('request.paramsNeedUrl'));
      const params = getQueryParams(request.url);
      const applyParamsToUrl = () => { request.url = setQueryParams(request.url, params); callbacks.onUrlChanged?.(); };
      return renderKeyValueTable(params, 'request-params', { name: t('request.paramPlaceholder'), value: t('request.valuePlaceholder') },
        () => { applyParamsToUrl(); onValueChanged(); },
        () => { applyParamsToUrl(); commitChange(); });
    }
    case 'headers':
      return createElement('div', { class: 'stack' },
        createElement('div', { class: 'help' }, t('request.headersHelp')),
        renderKeyValueTable(request.headers, 'request-headers', { name: 'Authorization', value: 'Bearer …' }, onValueChanged, commitChange),
      );
    case 'body': {
      const codeField = renderCodeField({
        name: 'request-body', language: 'auto', value: request.body ?? '', minLines: 8, hasTemplateCompletions: true,
        ariaLabel: t('codeEditor.requestBodyLabel'), placeholder: t('request.bodyPlaceholder'),
        onChange: (value) => {
          request.body = value === '' ? undefined : value;
          onValueChanged();
        },
      });
      return createElement('div', { class: 'stack' },
        ['GET', 'HEAD'].includes(request.method)
          ? createElement('div', { class: 'help' }, t('request.methodHasNoBody', { method: request.method }))
          : null,
        codeField.element,
      );
    }
  }
}

/** Envia a requisição pelo service worker (sem CORS, com Cookie/User-Agent do comando). */
export async function executeCurlRequest(request: CurlRequest): Promise<CurlExecutionResult> {
  const message: RuntimeMessage = { type: 'executeCurlRequest', request };
  return (await chrome.runtime.sendMessage(message)) as CurlExecutionResult;
}

/** Body (formatado) ou headers da resposta. */
export function renderResponsePartContent(result: CurlExecutionResult, tab: ResponsePartTab): HTMLElement {
  if (tab === 'headers') return createElement('pre', { class: 'code' }, result.headers.map((h) => `${h.name}: ${h.value}`).join('\n'));
  if (result.isBinary) {
    return createElement('div', { class: 'muted small' },
      t('request.binaryResponse', { size: formatSize(result.totalBytes), type: result.contentType || t('listen.noContentType') }));
  }
  return createElement('pre', { class: 'code', style: 'max-height: 360px' }, tryFormatJson(result.body));
}

/** Linha de status da resposta: status, tempo e tamanho. */
export function renderResponseSummary(result: CurlExecutionResult): HTMLElement[] {
  return [
    createElement('strong', {}, t('request.response')),
    createElement('span', { class: result.status < 400 ? 'status-ok' : 'status-error' }, `${result.status} ${result.statusText}`),
    createElement('span', { class: 'muted small' }, `${result.durationMs} ms`),
    createElement('span', { class: 'muted small' }, formatSize(result.totalBytes)),
  ];
}
