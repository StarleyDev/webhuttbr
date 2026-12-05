/**
 * Editor da regra: card "Pausar para editar" (breakpoint, só no motor CDP, etapa Avançado) e o
 * campo "Banda" (limite de banda, conexão lenta, nos dois motores, na grade da etapa Resposta).
 */
import { BREAKPOINT_DEFAULT_TIMEOUT_SECONDS, BREAKPOINT_TIMEOUT_MAX_SECONDS } from '../shared/breakpoint-edit';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { THROTTLE_KBPS_MAX, THROTTLE_PRESETS } from '../shared/throttle';
import type { Rule } from '../shared/types';

export interface DraftEditCallbacks {
  /** Mudança que redesenha o editor (checkbox, preset). */
  commitDraftChange: () => void;
  /** Texto digitado: não redesenha. */
  onValueChanged: () => void;
}

const THROTTLE_PRESET_LABEL_KEYS: Record<(typeof THROTTLE_PRESETS)[number]['id'], TranslationKey> = {
  slow3g: 'throttle.presetSlow3g',
  '3g': 'throttle.preset3g',
  '4g': 'throttle.preset4g',
};

/** Regras com "Personalizado…" escolhido e o campo de kbps ainda vazio. */
const customThrottleRuleIds = new Set<string>();
const CUSTOM_THROTTLE_VALUE = 'custom';

/**
 * Campo "Banda" (modify/mock): lista com Sem limite, os presets (3G lento, 3G, 4G) e
 * "Personalizado…", que mostra o campo em kbps. Cabe numa coluna da grade Status | Atraso | Banda.
 */
export function renderThrottleField(draft: Rule, { commitDraftChange, onValueChanged }: DraftEditCallbacks): HTMLElement {
  const current = draft.response.throttleKbps;
  const setThrottle = (kbps: number | undefined) => {
    if (kbps && kbps > 0) draft.response.throttleKbps = kbps;
    else delete draft.response.throttleKbps;
  };
  const preset = THROTTLE_PRESETS.find((item) => item.kbps === current);
  const isCustom = (current !== undefined && !preset) || customThrottleRuleIds.has(draft.id);
  const selected = isCustom ? CUSTOM_THROTTLE_VALUE : preset ? String(preset.kbps) : '';
  const select = createElement('select', {
    class: 'throttle-select', 'aria-label': t('throttle.label'),
    onchange: (e: Event) => {
      const value = (e.target as HTMLSelectElement).value;
      if (value === CUSTOM_THROTTLE_VALUE) {
        customThrottleRuleIds.add(draft.id);
      } else {
        customThrottleRuleIds.delete(draft.id);
        setThrottle(Number(value) || undefined);
      }
      commitDraftChange();
    },
  },
    createElement('option', { value: '', selected: selected === '' }, t('throttle.presetNone')),
    ...THROTTLE_PRESETS.map((item) => createElement('option', {
      value: String(item.kbps), selected: selected === String(item.kbps), 'data-throttle-preset': item.kbps,
    }, `${t(THROTTLE_PRESET_LABEL_KEYS[item.id])} · ${t('throttle.presetTitle', { kbps: item.kbps })}`)),
    createElement('option', { value: CUSTOM_THROTTLE_VALUE, selected: isCustom }, t('throttle.presetCustom')),
  );
  return createElement('div', { class: 'field throttle-field' },
    createElement('span', {}, t('throttle.shortLabel')),
    select,
    isCustom
      ? createElement('input', {
          type: 'number', class: 'mono throttle-input', min: 1, max: THROTTLE_KBPS_MAX, value: current ?? '',
          placeholder: t('throttle.placeholder'), 'data-field': 'throttle-kbps', 'aria-label': t('throttle.label'),
          oninput: (e: Event) => { setThrottle(Number((e.target as HTMLInputElement).value) || undefined); onValueChanged(); },
        })
      : null,
  );
}

/** Explicação do limite de banda no motor da regra (fica embaixo da grade Status | Atraso | Banda). */
export function getThrottleHelp(draft: Rule): string {
  return draft.engine === 'cdp' ? t('throttle.cdpHelp') : t('throttle.pageHelp');
}

function renderBreakpointCheck(label: string, isChecked: boolean, field: string, onToggle: (checked: boolean) => void): HTMLElement {
  return createElement('label', { class: 'check' },
    createElement('input', {
      type: 'checkbox', checked: isChecked, 'data-breakpoint-option': field,
      onchange: (e: Event) => onToggle((e.target as HTMLInputElement).checked),
    }),
    createElement('span', {}, label),
  );
}

/** Card "Pausar para editar": na ida, na volta e o tempo até seguir sozinha. */
export function renderBreakpointCard(draft: Rule, { commitDraftChange, onValueChanged }: DraftEditCallbacks): HTMLElement {
  const breakpoint = draft.breakpoint ?? { onRequest: false, onResponse: false };
  const setBreakpointOption = (key: 'onRequest' | 'onResponse', checked: boolean) => {
    const next = { ...breakpoint, [key]: checked };
    if (next.onRequest || next.onResponse) draft.breakpoint = next;
    else delete draft.breakpoint;
    commitDraftChange();
  };
  const isActive = breakpoint.onRequest || breakpoint.onResponse;
  const notes: string[] = [];
  if (isActive && draft.engine === 'page') notes.push(t('breakpoint.editorPageEngineWarning'));
  if (isActive && draft.mode === 'fail') notes.push(t('breakpoint.editorFailNote'));
  if (breakpoint.onRequest && draft.mode === 'mock') notes.push(t('breakpoint.editorMockNote'));

  return createElement('div', { class: 'card stack breakpoint-rule-card' },
    createElement('div', { class: 'editor-card-head' },
      createElement('h3', {}, createIcon('pause', { size: 12 }), ` ${t('breakpoint.editorTitle')}`),
    ),
    createElement('div', { class: 'row breakpoint-rule-options' },
      renderBreakpointCheck(t('breakpoint.editorOnRequest'), breakpoint.onRequest, 'onRequest', (checked) => setBreakpointOption('onRequest', checked)),
      renderBreakpointCheck(t('breakpoint.editorOnResponse'), breakpoint.onResponse, 'onResponse', (checked) => setBreakpointOption('onResponse', checked)),
      isActive
        ? createElement('label', { class: 'field breakpoint-timeout-field' },
            t('breakpoint.editorTimeout'),
            createElement('input', {
              type: 'number', class: 'mono', min: 1, max: BREAKPOINT_TIMEOUT_MAX_SECONDS,
              value: breakpoint.timeoutSeconds ?? '', placeholder: String(BREAKPOINT_DEFAULT_TIMEOUT_SECONDS),
              oninput: (e: Event) => {
                const seconds = Number((e.target as HTMLInputElement).value);
                if (!draft.breakpoint) return;
                if (seconds > 0) draft.breakpoint.timeoutSeconds = seconds;
                else delete draft.breakpoint.timeoutSeconds;
                onValueChanged();
              },
            }))
        : null,
    ),
    createElement('span', { class: 'help' }, t('breakpoint.editorHelp')),
    ...notes.map((note) => createElement('span', { class: 'help status-warn breakpoint-rule-note' }, note)),
  );
}
