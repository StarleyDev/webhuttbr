/**
 * Janela "Comparar ambientes": envia a mesma requisição (da Escuta ou de uma coleção) para dois ou
 * mais ambientes cadastrados e mostra as respostas lado a lado, com as diferenças de status, tempo,
 * headers e body JSON campo a campo. Envia pelo executor de cURL das Coleções (service worker).
 * Montagem e comparação: src/shared/environment-compare.ts.
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { getEnvironmentTone } from '../shared/environments';
import {
  buildRequestForEnvironment, compareEnvironmentResponses, getEnvironmentVariableNames, getUnresolvedEnvironmentTokens,
  type EnvironmentResponse, type EnvironmentValueDiff,
} from '../shared/environment-compare';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { maskSensitiveText, maskSensitiveUrl } from '../shared/sensitive-data';
import { getEnvironments } from '../shared/storage';
import type { CurlRequest, Environment } from '../shared/types';
import { executeCurlRequest, isHttpUrl, tryFormatJson } from './http-request-editor';
import { createMaskedDataNotice, isSensitiveDataMaskEnabled } from './privacy-mask';

/** Body mostrado em cada coluna (o resto fica de fora da tela; a comparação usa o body inteiro). */
const BODY_PREVIEW_LIMIT = 20_000;
/** Colunas lado a lado (mais que isso não cabe). */
const ENVIRONMENTS_MAX = 4;
const NO_ORIGIN_VARIABLE = '';

/** Última escolha de "trocar a origem por" (só nesta sessão do painel). */
let lastOriginVariable: string | undefined;

function maskIfEnabled(text: string): string {
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(text) : text;
}

function renderValueCell(value: string | undefined): HTMLElement {
  return createElement('td', { class: `mono ${value === undefined ? 'muted' : ''}` }, value === undefined ? '—' : maskIfEnabled(value));
}

function renderDiffTable(captionText: string, nameHeader: string, diffs: EnvironmentValueDiff[], names: string[], kind: string): HTMLElement {
  return createElement('table', { class: 'env-compare-table', 'data-diff-table': kind, 'data-diff-count': String(diffs.length) },
    createElement('caption', {}, captionText),
    createElement('thead', {},
      createElement('tr', {},
        createElement('th', { scope: 'col' }, nameHeader),
        ...names.map((name) => createElement('th', { scope: 'col' }, name)),
      ),
    ),
    createElement('tbody', {},
      ...diffs.map((diff) => createElement('tr', { 'data-diff-name': diff.name },
        createElement('th', { scope: 'row', class: 'mono' }, diff.name),
        ...diff.values.map(renderValueCell),
      )),
    ),
  );
}

function renderResponseColumn(environment: Environment, response: EnvironmentResponse, request: CurlRequest): HTMLElement {
  const { result } = response;
  const statusTone = !result.ok ? 'error' : result.status >= 400 ? 'error' : result.status >= 300 ? 'warn' : 'ok';
  const body = result.ok ? (result.isBinary ? t('envCompare.binaryBody') : tryFormatJson(result.body)) : (result.error ?? t('request.unknownError'));
  return createElement('section', { class: 'env-compare-column', 'data-environment-name': environment.name },
    createElement('div', { class: 'row env-compare-column-head' },
      createElement('span', { class: `environment-dot environment-dot-${getEnvironmentTone(environment.name)}`, 'aria-hidden': 'true' }),
      createElement('h4', { class: 'grow' }, environment.name),
      createElement('span', { class: `listen-status-pill is-${statusTone}`, 'data-field': 'status' }, result.ok ? String(result.status) : t('envCompare.failed')),
      createElement('span', { class: 'muted small', 'data-field': 'duration' }, `${result.durationMs} ms`),
    ),
    createElement('div', { class: 'mono small env-compare-url', title: request.url },
      `${request.method} ${isSensitiveDataMaskEnabled() ? maskSensitiveUrl(request.url) : request.url}`),
    createElement('pre', { class: 'code env-compare-body', tabindex: '0', 'aria-label': t('envCompare.bodyLabel', { name: environment.name }) },
      maskIfEnabled(body.length > BODY_PREVIEW_LIMIT ? `${body.slice(0, BODY_PREVIEW_LIMIT)}\n…` : body)),
  );
}

/** Resultado: colunas lado a lado e as tabelas de diferença. */
function renderComparison(environments: Environment[], requests: CurlRequest[], responses: EnvironmentResponse[]): HTMLElement[] {
  const comparison = compareEnvironmentResponses(responses);
  const names = environments.map((environment) => environment.name);
  const summary: string[] = [
    comparison.isStatusDifferent ? t('envCompare.statusDifferent') : t('envCompare.statusSame'),
    t('envCompare.durationSpread', { ms: comparison.durationSpreadMs }),
    t('envCompare.headerDiffCount', { count: comparison.headerDiffs.length }),
    comparison.isJsonBody
      ? t('envCompare.fieldDiffCount', { count: comparison.fieldDiffs.length + comparison.hiddenFieldDiffCount })
      : comparison.isTextBodyDifferent ? t('envCompare.textBodyDifferent') : t('envCompare.textBodySame'),
  ];
  const isAllEqual = !comparison.isStatusDifferent && comparison.headerDiffs.length === 0 && comparison.fieldDiffs.length === 0
    && !comparison.isTextBodyDifferent;
  return [
    createElement('p', { class: `env-compare-summary ${isAllEqual ? 'status-ok' : 'status-warn'}`, 'data-field': 'summary' }, summary.join(' · ')),
    isSensitiveDataMaskEnabled() ? createMaskedDataNotice() : null,
    createElement('div', { class: 'env-compare-columns', style: `--env-compare-count: ${environments.length}` },
      ...environments.map((environment, index) => renderResponseColumn(environment, responses[index], requests[index]))),
    comparison.headerDiffs.length
      ? renderDiffTable(t('envCompare.headerDiffCaption'), t('envCompare.headerColumn'), comparison.headerDiffs, names, 'headers')
      : null,
    comparison.fieldDiffs.length
      ? renderDiffTable(t('envCompare.fieldDiffCaption'), t('envCompare.fieldColumn'), comparison.fieldDiffs, names, 'fields')
      : null,
    comparison.hiddenFieldDiffCount
      ? createElement('p', { class: 'help' }, t('envCompare.hiddenFieldDiffs', { count: comparison.hiddenFieldDiffCount }))
      : null,
  ].filter((node): node is HTMLElement => node !== null);
}

/** Abre a janela para a requisição. Com menos de dois ambientes cadastrados, explica como cadastrar. */
export function openEnvironmentCompareDialog(request: CurlRequest, options: { onOpenEnvironmentSettings?: () => void } = {}): Promise<void> {
  return runInDialogQueue(async () => {
    const environments = await getEnvironments();
    await new Promise<void>((resolve) => {
      const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      const titleId = `env-compare-title-${Date.now()}`;
      const variableNames = getEnvironmentVariableNames(environments);
      const usesEnvTokens = getUnresolvedEnvironmentTokens(request).length > 0;
      // Sem {{env.*}} na URL (requisição da Escuta), sugere trocar a origem por baseUrl.
      const suggestedVariable = lastOriginVariable ?? (!usesEnvTokens && variableNames.includes('baseUrl') ? 'baseUrl' : NO_ORIGIN_VARIABLE);
      const checkboxes = environments.map((environment, index) => createElement('input', {
        type: 'checkbox', value: environment.id, checked: index < ENVIRONMENTS_MAX, 'data-environment-id': environment.id,
      }));
      const originSelect = createElement('select', { 'data-field': 'origin-variable' },
        createElement('option', { value: NO_ORIGIN_VARIABLE, selected: suggestedVariable === NO_ORIGIN_VARIABLE }, t('envCompare.originKeep')),
        ...variableNames.map((name) => createElement('option', { value: name, selected: name === suggestedVariable }, `{{env.${name}}}`)),
      );
      const results = createElement('div', { class: 'env-compare-results stack', 'aria-live': 'polite', 'data-field': 'results' });
      const runButton = createElement('button', {
        type: 'button', class: 'btn btn-primary', 'data-action': 'run-environment-compare', onclick: () => void runComparison(),
      }, createIcon('columns'), ` ${t('envCompare.run')}`);

      async function runComparison(): Promise<void> {
        const chosen = environments.filter((environment) => checkboxes.find((box) => box.value === environment.id)?.checked);
        if (chosen.length < 2 || chosen.length > ENVIRONMENTS_MAX) {
          showToast(t('envCompare.chooseEnvironments', { max: ENVIRONMENTS_MAX }), 'error');
          return;
        }
        lastOriginVariable = originSelect.value;
        const requests = chosen.map((environment) => buildRequestForEnvironment(request, environment, originSelect.value || undefined));
        const invalid = requests.findIndex((item) => !isHttpUrl(item.url));
        if (invalid >= 0) {
          showToast(t('envCompare.invalidUrl', { name: chosen[invalid].name, url: requests[invalid].url }), 'error');
          return;
        }
        runButton.disabled = true;
        results.replaceChildren(createElement('p', { class: 'muted' }, t('envCompare.sending', { count: chosen.length })));
        try {
          const responses: EnvironmentResponse[] = [];
          for (const [index, environment] of chosen.entries()) {
            responses.push({ environmentName: environment.name, result: await executeCurlRequest(requests[index]) });
          }
          const unresolved = [...new Set(requests.flatMap(getUnresolvedEnvironmentTokens))];
          results.replaceChildren(
            unresolved.length ? createElement('p', { class: 'status-warn small' }, t('envCompare.unresolved', { names: unresolved.join(', ') })) : '',
            ...renderComparison(chosen, requests, responses),
          );
        } finally {
          runButton.disabled = false;
        }
      }

      const hasEnoughEnvironments = environments.length >= 2;
      const dialog = createElement('dialog', { class: 'env-compare-dialog', 'aria-labelledby': titleId, 'data-dialog': 'environment-compare' },
        createElement('div', { class: 'stack env-compare-content' },
          createElement('div', { class: 'row' },
            createElement('h3', { class: 'grow', id: titleId }, t('envCompare.title')),
            createElement('button', {
              type: 'button', class: 'icon-button', title: t('contract.close'), 'aria-label': t('contract.close'), onclick: () => dialog.close(),
            }, createIcon('x', { size: 16 })),
          ),
          createElement('p', { class: 'mono small env-compare-request' },
            `${request.method} ${isSensitiveDataMaskEnabled() ? maskSensitiveUrl(request.url) : request.url}`),
          hasEnoughEnvironments
            ? createElement('div', { class: 'stack' },
                createElement('fieldset', { class: 'env-compare-environments' },
                  createElement('legend', {}, t('envCompare.environmentsLegend', { max: ENVIRONMENTS_MAX })),
                  ...environments.map((environment, index) => createElement('label', { class: 'row env-compare-environment' },
                    checkboxes[index],
                    createElement('span', { class: `environment-dot environment-dot-${getEnvironmentTone(environment.name)}`, 'aria-hidden': 'true' }),
                    environment.name)),
                ),
                createElement('label', { class: 'field' }, t('envCompare.originLabel'), originSelect,
                  createElement('span', { class: 'help' }, t('envCompare.originHelp'))),
                createElement('div', { class: 'row' }, runButton),
              )
            : createElement('div', { class: 'stack' },
                createElement('p', { class: 'help', 'data-field': 'needs-environments' }, t('envCompare.needsEnvironments')),
                options.onOpenEnvironmentSettings && createElement('div', { class: 'row' },
                  createElement('button', {
                    type: 'button', class: 'btn',
                    onclick: () => { dialog.close(); options.onOpenEnvironmentSettings?.(); },
                  }, createIcon('settings'), ` ${t('envCompare.openSettings')}`)),
              ),
          results,
          createElement('div', { class: 'app-dialog-actions' },
            createElement('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, t('contract.close')),
          ),
        ),
      );
      // Atalhos do painel (Ctrl+S…) não valem com a janela aberta.
      dialog.addEventListener('keydown', (e) => e.stopPropagation());
      dialog.addEventListener('keyup', (e) => e.stopPropagation());
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        resolve();
      });
      document.body.append(dialog);
      dialog.showModal();
      (hasEnoughEnvironments ? runButton : dialog.querySelector<HTMLElement>('button'))?.focus();
    });
  });
}
