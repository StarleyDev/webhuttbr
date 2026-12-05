/**
 * Editor da regra: card "Pausar para editar" (breakpoint, só no motor CDP) e o campo
 * "Limite de banda" (conexão lenta, nos dois motores).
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

/** Campo "Limite de banda (kbps)" com os presets (modify/mock). */
export function renderThrottleField(draft: Rule, { commitDraftChange, onValueChanged }: DraftEditCallbacks): HTMLElement {
  const current = draft.response.throttleKbps;
  const setThrottle = (kbps: number | undefined) => {
    if (kbps && kbps > 0) draft.response.throttleKbps = kbps;
    else delete draft.response.throttleKbps;
  };
  return createElement('div', { class: 'field throttle-field' },
    createElement('span', {}, t('throttle.label')),
    createElement('div', { class: 'throttle-controls' },
      createElement('input', {
        type: 'number', class: 'mono throttle-input', min: 1, max: THROTTLE_KBPS_MAX, value: current ?? '',
        placeholder: t('throttle.placeholder'), 'data-field': 'throttle-kbps',
        oninput: (e: Event) => { setThrottle(Number((e.target as HTMLInputElement).value) || undefined); onValueChanged(); },
      }),
      createElement('div', { class: 'segmented throttle-presets' },
        ...THROTTLE_PRESETS.map((preset) => createElement('button', {
          type: 'button', class: current === preset.kbps ? 'active' : '', 'aria-pressed': String(current === preset.kbps), 'data-throttle-preset': preset.kbps,
          title: t('throttle.presetTitle', { kbps: preset.kbps }),
          onclick: () => { setThrottle(preset.kbps); commitDraftChange(); },
        }, t(THROTTLE_PRESET_LABEL_KEYS[preset.id]))),
        createElement('button', {
          type: 'button', class: current === undefined ? 'active' : '', 'aria-pressed': String(current === undefined),
          onclick: () => { setThrottle(undefined); commitDraftChange(); },
        }, t('throttle.presetNone')),
      ),
    ),
    createElement('span', { class: 'help' }, draft.engine === 'cdp' ? t('throttle.cdpHelp') : t('throttle.pageHelp')),
  );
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
