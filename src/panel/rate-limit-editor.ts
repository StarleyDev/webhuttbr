/**
 * Editor da regra: card "Limite de chamadas (429)". Depois de N chamadas na janela, a regra responde
 * 429 com Retry-After até a janela liberar; antes disso, faz o que já fazia. Fora do modo stream.
 * Também o selo "429 limite" das entradas do Log geradas pelo limite.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MAX_SECONDS } from '../shared/rate-limit';
import type { HitLogEntry, Rule, RuleRateLimit } from '../shared/types';
import type { DraftEditCallbacks } from './breakpoint-editor';

const DEFAULT_RATE_LIMIT: RuleRateLimit = { maxRequests: 5, windowSeconds: 60 };

/** Lê um inteiro do campo; vazio ou inválido = NaN (a validação avisa ao salvar). */
function readInteger(input: HTMLInputElement): number {
  return input.value.trim() === '' ? Number.NaN : Number(input.value);
}

function renderNumberField(label: string, field: string, value: number | undefined, max: number, onInput: (input: HTMLInputElement) => void, placeholder?: string): HTMLElement {
  return createElement('label', { class: 'field' }, label,
    createElement('input', {
      type: 'number', class: 'mono', min: field === 'retry-after' ? 0 : 1, max, step: 1, 'data-field': `rate-limit-${field}`,
      value: value === undefined || Number.isNaN(value) ? '' : value, placeholder,
      oninput: (e: Event) => onInput(e.target as HTMLInputElement),
    }));
}

/** Aviso em uma frase do que o limite faz (muda com os números digitados). */
function describeRateLimit(draft: Rule, limit: RuleRateLimit): string {
  const max = Number.isFinite(limit.maxRequests) ? limit.maxRequests : '?';
  const seconds = Number.isFinite(limit.windowSeconds) ? limit.windowSeconds : '?';
  const before = draft.mode === 'modify' ? t('rateLimit.beforeModify') : t('rateLimit.beforeRule');
  return t('rateLimit.summary', { max, seconds, before });
}

/** Card "Limite de chamadas (429)". */
export function renderRateLimitCard(draft: Rule, { commitDraftChange, onValueChanged }: DraftEditCallbacks): HTMLElement {
  const limit = draft.rateLimit;
  const head = createElement('div', { class: 'editor-card-head' },
    createElement('h3', {}, createIcon('gauge', { size: 12 }), ` ${t('rateLimit.title')}`),
  );
  const toggle = createElement('label', { class: 'check' },
    createElement('input', {
      type: 'checkbox', checked: !!limit, 'data-field': 'rate-limit-enabled',
      onchange: (e: Event) => {
        if ((e.target as HTMLInputElement).checked) draft.rateLimit = { ...DEFAULT_RATE_LIMIT };
        else delete draft.rateLimit;
        commitDraftChange();
      },
    }),
    createElement('span', {}, t('rateLimit.enable')),
  );
  if (!limit) {
    return createElement('div', { class: 'card stack rate-limit-card' }, head, toggle, createElement('span', { class: 'help' }, t('rateLimit.offHelp')));
  }

  const summary = createElement('div', { class: 'rate-limit-summary', role: 'status', 'aria-live': 'polite', 'data-field': 'rate-limit-summary' },
    createIcon('warning', { size: 12, tone: 'shelf' }), createElement('span', {}, describeRateLimit(draft, limit)));
  const updateSummary = () => {
    summary.lastChild!.textContent = describeRateLimit(draft, limit);
    onValueChanged();
  };

  return createElement('div', { class: 'card stack rate-limit-card' },
    head,
    toggle,
    summary,
    createElement('div', { class: 'grid-3 editor-field-grid' },
      renderNumberField(t('rateLimit.maxRequests'), 'max', limit.maxRequests, RATE_LIMIT_MAX_REQUESTS, (input) => {
        limit.maxRequests = readInteger(input);
        updateSummary();
      }),
      renderNumberField(t('rateLimit.windowSeconds'), 'window', limit.windowSeconds, RATE_LIMIT_WINDOW_MAX_SECONDS, (input) => {
        limit.windowSeconds = readInteger(input);
        updateSummary();
      }),
      renderNumberField(t('rateLimit.retryAfter'), 'retry-after', limit.retryAfterSeconds, RATE_LIMIT_WINDOW_MAX_SECONDS, (input) => {
        const value = readInteger(input);
        if (Number.isNaN(value)) delete limit.retryAfterSeconds;
        else limit.retryAfterSeconds = value;
        onValueChanged();
      }, t('rateLimit.retryAfterAuto')),
    ),
    createElement('label', { class: 'field' },
      t('rateLimit.body'),
      createElement('textarea', {
        class: 'mono rate-limit-body', rows: 3, spellcheck: 'false', 'data-field': 'rate-limit-body',
        placeholder: '{"error":"Too Many Requests"}', value: limit.body ?? '',
        oninput: (e: Event) => {
          const value = (e.target as HTMLTextAreaElement).value;
          if (value) limit.body = value;
          else delete limit.body;
          onValueChanged();
        },
      }),
    ),
    createElement('label', { class: 'check' },
      createElement('input', {
        type: 'checkbox', checked: !!limit.isPerOrigin, 'data-field': 'rate-limit-per-origin',
        onchange: (e: Event) => {
          if ((e.target as HTMLInputElement).checked) limit.isPerOrigin = true;
          else delete limit.isPerOrigin;
          onValueChanged();
        },
      }),
      createElement('span', {}, t('rateLimit.perOrigin')),
    ),
    createElement('span', { class: 'help' }, t('rateLimit.help')),
  );
}

/** Selo no status do Log quando o 429 veio do limite de chamadas (não da resposta da regra). */
export function renderRateLimitLogBadge(hit: HitLogEntry): HTMLElement | null {
  if (!hit.isRateLimited) return null;
  return createElement('span', { class: 'badge badge-rate-limit', title: t('rateLimit.logBadgeTitle') }, t('rateLimit.logBadge'));
}
