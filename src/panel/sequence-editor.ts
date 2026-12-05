/**
 * Card "Respostas em sequência": a 1ª chamada usa a resposta da regra; cada passo daqui define a
 * 2ª, 3ª… chamada (modo, status, body e atraso). Os headers da resposta vêm da regra.
 */
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { NETWORK_FAILURE_REASONS, SEQUENCE_STEPS_MAX } from '../shared/rule-validation';
import type { NetworkFailureReason, ResponseSequenceStep, Rule, RuleMode } from '../shared/types';
import type { ScriptArgumentsInput } from '../shared/script-action';
import { renderBodyActionEditor } from './body-action-editor';

/** Modos de um passo (WebSocket/SSE não tem sequência). */
const MODE_LABEL_KEYS: Record<Exclude<RuleMode, 'stream'>, TranslationKey> = {
  modify: 'sequence.modeModify',
  mock: 'sequence.modeMock',
  fail: 'sequence.modeFail',
};

const FAILURE_LABEL_KEYS: Record<NetworkFailureReason, TranslationKey> = {
  failed: 'editor.failureFailed',
  offline: 'editor.failureOffline',
  timeout: 'editor.failureTimeout',
  refused: 'editor.failureRefused',
  blocked: 'editor.failureBlocked',
  hang: 'editor.failureHang',
};

/** Aberto/fechado por regra, preservado entre redesenhos. */
const openStateByRuleId = new Map<string, boolean>();

export interface SequenceEditorCallbacks {
  commitDraftChange: () => void;
  onValueChanged: () => void;
  getSampleText: () => string | undefined;
  sampleLabel: string;
  /** Dados do "Testar" do código JS para a chamada N (o passo i é a chamada i + 2). */
  getScriptTestInput?: (hitCount: number) => ScriptArgumentsInput | undefined;
}

function createStep(draft: Rule): ResponseSequenceStep {
  // Começa igual à resposta da regra: o usuário só muda o que difere.
  return {
    mode: draft.mode,
    ...(draft.mode === 'fail' ? { failureReason: draft.failureReason ?? 'failed' } : {}),
    ...(draft.response.status !== undefined ? { status: draft.response.status } : {}),
    body: structuredClone(draft.response.body),
    delayMs: draft.delayMs,
  };
}

function renderStep(draft: Rule, step: ResponseSequenceStep, index: number, callbacks: SequenceEditorCallbacks): HTMLElement {
  const steps = draft.sequence!.steps;
  const { commitDraftChange, onValueChanged } = callbacks;
  const field = (label: string, input: HTMLElement) => createElement('label', { class: 'field' }, label, input);

  const modeSelect = createElement('select', {
    onchange: (e: Event) => {
      step.mode = (e.target as HTMLSelectElement).value as RuleMode;
      if (step.mode === 'fail') step.failureReason ??= 'failed';
      else delete step.failureReason;
      commitDraftChange();
    },
  }, ...(Object.keys(MODE_LABEL_KEYS) as Array<keyof typeof MODE_LABEL_KEYS>).map((mode) =>
    createElement('option', { value: mode, selected: mode === step.mode }, t(MODE_LABEL_KEYS[mode]))));

  const delayInput = createElement('input', {
    type: 'number', min: 0, max: 120000, value: step.delayMs,
    oninput: (e: Event) => { step.delayMs = Number((e.target as HTMLInputElement).value) || 0; onValueChanged(); },
  });

  const detail = step.mode === 'fail'
    ? field(t('editor.failureReason'), createElement('select', {
        onchange: (e: Event) => { step.failureReason = (e.target as HTMLSelectElement).value as NetworkFailureReason; onValueChanged(); },
      }, ...NETWORK_FAILURE_REASONS.map((reason) =>
        createElement('option', { value: reason, selected: reason === (step.failureReason ?? 'failed') }, t(FAILURE_LABEL_KEYS[reason])))))
    : field('Status', createElement('input', {
        type: 'number', min: 100, max: 599, value: step.status ?? '',
        placeholder: step.mode === 'mock' ? '200' : t('editor.statusOriginal'),
        oninput: (e: Event) => {
          const value = (e.target as HTMLInputElement).value;
          if (value === '') delete step.status;
          else step.status = Number(value);
          onValueChanged();
        },
      }));

  return createElement('div', { class: 'sequence-step stack' },
    createElement('div', { class: 'row' },
      createElement('strong', { class: 'grow' }, t('sequence.stepTitle', { position: index + 2 })),
      createElement('button', {
        class: 'icon-button', title: t('sequence.moveUp'), disabled: index === 0,
        onclick: () => { [steps[index - 1], steps[index]] = [steps[index], steps[index - 1]]; commitDraftChange(); },
      }, createIcon('chevron-up')),
      createElement('button', {
        class: 'icon-button', title: t('sequence.moveDown'), disabled: index === steps.length - 1,
        onclick: () => { [steps[index + 1], steps[index]] = [steps[index], steps[index + 1]]; commitDraftChange(); },
      }, createIcon('chevron-down')),
      createElement('button', {
        class: 'btn btn-icon btn-danger', title: t('sequence.remove'),
        onclick: () => {
          steps.splice(index, 1);
          if (steps.length === 0) delete draft.sequence;
          commitDraftChange();
        },
      }, createIcon('x')),
    ),
    createElement('div', { class: 'grid-3' },
      field(t('editor.mode'), modeSelect),
      detail,
      field(t('editor.delay'), delayInput),
    ),
    step.mode !== 'fail'
      ? renderBodyActionEditor({
          action: step.body,
          noneLabel: step.mode === 'mock' ? t('editor.bodyEmpty') : t('editor.bodyKeep'),
          setAction: (action) => { step.body = action; },
          scrollKey: `sequence-json-patch-${index}`,
          onStructureChanged: commitDraftChange,
          onValueChanged,
          getSampleText: callbacks.getSampleText,
          sampleLabel: callbacks.sampleLabel,
          areTemplatesEnabled: !!draft.templatesEnabled,
          isScriptAllowed: true,
          isGraphqlSchemaAllowed: step.mode === 'mock',
          getScriptTestInput: () => callbacks.getScriptTestInput?.(index + 2),
        })
      : null,
  );
}

export function renderSequenceCard(draft: Rule, callbacks: SequenceEditorCallbacks): HTMLElement {
  const steps = draft.sequence?.steps ?? [];
  const details = createElement('details', { class: 'card sequence' });
  details.open = openStateByRuleId.get(draft.id) ?? steps.length > 0;
  details.addEventListener('toggle', () => openStateByRuleId.set(draft.id, details.open));

  const addStep = () => {
    draft.sequence ??= { steps: [], loop: false };
    draft.sequence.steps.push(createStep(draft));
    openStateByRuleId.set(draft.id, true);
    callbacks.commitDraftChange();
  };

  details.append(
    createElement('summary', { class: 'request-changes-summary' },
      createElement('h3', {}, t('sequence.title')),
      steps.length > 0
        ? createElement('span', { class: 'badge badge-mock' }, t('sequence.count', { count: steps.length + 1 }))
        : createElement('span', { class: 'muted small' }, t('sequence.none')),
      createElement('span', { class: 'editor-summary-link' }, t('sequence.editHint')),
    ),
    createElement('div', { class: 'stack editor-collapsible-body' },
      createElement('div', { class: 'help' }, t('sequence.help')),
      ...steps.map((step, index) => renderStep(draft, step, index, callbacks)),
      createElement('div', { class: 'row wrap' },
        createElement('button', { class: 'btn kv-add-button', onclick: addStep, disabled: steps.length >= SEQUENCE_STEPS_MAX },
          createIcon('plus'), ` ${t('sequence.add', { position: steps.length + 2 })}`),
        steps.length > 0
          ? createElement('label', { class: 'check small' },
              createElement('input', {
                type: 'checkbox', checked: !!draft.sequence?.loop,
                onchange: (e: Event) => { draft.sequence!.loop = (e.target as HTMLInputElement).checked; callbacks.onValueChanged(); },
              }),
              t('sequence.loop'))
          : null,
      ),
    ),
  );
  return details;
}
