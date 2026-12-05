/**
 * Cartão "Por que deu erro de CORS?" do inspetor da Escuta: o diagnóstico (cors-diagnosis.ts) em
 * linguagem simples, o limite do motor página e o botão que cria a regra certa para o caso.
 */
import { type CorsDiagnosis, type CorsProblem, buildCorsFixOptionsForDiagnosis, getCorsDiagnosis, getNonSafelistedHeaderNames } from '../shared/cors-diagnosis';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { CapturedExchange } from '../shared/types';
import { openCorsFixDialog } from './cors-fix-dialog';

const BASIS_KEYS: Record<CorsDiagnosis['basis'], TranslationKey> = {
  browser: 'cors.basisBrowser',
  headers: 'cors.basisHeaders',
  pageEngine: 'cors.basisPageEngine',
};

function renderProblem(problem: CorsProblem, diagnosis: CorsDiagnosis): HTMLElement {
  const values = { origin: diagnosis.pageOrigin ?? t('cors.unknownOrigin'), target: diagnosis.targetOrigin, detail: problem.detail ?? '' };
  const titleKey = `cors.problem.${problem.code}` as TranslationKey;
  const explanationKey = `cors.explain.${problem.code}` as TranslationKey;
  return createElement('li', { class: 'cors-problem', 'data-cors-problem': problem.code },
    createElement('div', { class: 'cors-problem-title' },
      problem.isPreflight && problem.code !== 'preflightStatus' && problem.code !== 'preflightRedirect'
        ? createElement('span', { class: 'badge cors-preflight-badge' }, t('cors.preflightBadge'))
        : null,
      createElement('strong', {}, t(titleKey, values))),
    createElement('div', { class: 'help' }, t(explanationKey, values)),
    problem.code === 'otherBrowserError' || !problem.detail ? null
      : createElement('div', { class: 'small muted mono' }, t('cors.detail', { detail: problem.detail })));
}

/** Por que a chamada pede preflight (método ou headers fora da lista simples). */
function renderPreflightReason(exchange: CapturedExchange, diagnosis: CorsDiagnosis): HTMLElement | null {
  if (!diagnosis.needsPreflight || diagnosis.isPreflightExchange) return null;
  const headers = getNonSafelistedHeaderNames(exchange.request.headers);
  return createElement('p', { class: 'help' }, t('cors.needsPreflight', {
    method: exchange.request.method.toUpperCase(),
    headers: headers.length ? headers.join(', ') : '—',
  }));
}

/** Cartão do diagnóstico, ou nada quando o CORS não se aplica à troca. */
export function renderCorsDiagnosisCard(exchange: CapturedExchange): HTMLElement[] {
  const diagnosis = getCorsDiagnosis(exchange);
  if (!diagnosis) return [];
  const fixButton = createElement('button', {
    type: 'button', class: 'listen-action-button listen-action-button-primary', 'data-action': 'cors-fix',
    title: t('cors.fixTitle'),
    onclick: () => void openCorsFixDialog({ options: buildCorsFixOptionsForDiagnosis(diagnosis), pageUrl: diagnosis.pageOrigin }),
  }, createIcon('wand', { tone: 'outgoing' }), ` ${t('cors.fix')}`);
  return [createElement('section', { class: 'listen-card cors-diagnosis-card', 'aria-labelledby': 'cors-diagnosis-title' },
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title', id: 'cors-diagnosis-title' }, t('cors.title')),
      createElement('span', { class: 'listen-card-aside' }, t(BASIS_KEYS[diagnosis.basis]))),
    createElement('p', { class: 'small' }, diagnosis.isPreflightExchange
      ? t('cors.summaryPreflight', { target: diagnosis.targetOrigin })
      : t('cors.summary', { origin: diagnosis.pageOrigin ?? t('cors.unknownOrigin'), target: diagnosis.targetOrigin })),
    createElement('ul', { class: 'cors-problems' }, ...diagnosis.problems.map((problem) => renderProblem(problem, diagnosis))),
    renderPreflightReason(exchange, diagnosis),
    diagnosis.basis === 'pageEngine' ? createElement('p', { class: 'help cors-engine-limit' }, t('cors.pageEngineLimit')) : null,
    createElement('div', { class: 'listen-actions' }, fixButton),
    createElement('p', { class: 'help' }, t('cors.fixHelp')),
  )];
}
