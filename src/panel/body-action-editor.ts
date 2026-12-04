/**
 * Seletor de ação de body (manter / substituir / alterar campos JSON / regex) e o campo de cada
 * uma. Serve ao body da resposta e ao body da requisição.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import type { BodyAction } from '../shared/types';
import { type ListEditorCallbacks, renderJsonPatchEditor } from './list-editors';

export interface BodyActionEditorOptions extends ListEditorCallbacks {
  action: BodyAction;
  /** Rótulo do "não mexer" (no mock é "Vazio"). */
  noneLabel: string;
  setAction: (action: BodyAction) => void;
  /** Chave da lista de operações JSON (rolagem preservada entre redesenhos). */
  scrollKey: string;
}

/** Ação nova do tipo escolhido; o texto do "Substituir" é mantido ao ir e voltar. */
function createDefaultBodyAction(type: BodyAction['type'], previous: BodyAction): BodyAction {
  switch (type) {
    case 'none':
      return { type: 'none' };
    case 'replace':
      return { type: 'replace', content: previous.type === 'replace' ? previous.content : '' };
    case 'jsonPatch':
      return { type: 'jsonPatch', operations: [{ op: 'set', path: '', value: '' }] };
    case 'regex':
      return { type: 'regex', pattern: '', flags: 'g', replacement: '' };
  }
}

function renderSegmentedBodyTypes(options: BodyActionEditorOptions): HTMLElement {
  const types: Array<{ value: BodyAction['type']; label: string }> = [
    { value: 'none', label: options.noneLabel },
    { value: 'replace', label: t('editor.bodyReplace') },
    { value: 'jsonPatch', label: t('editor.bodyJsonPatch') },
    { value: 'regex', label: 'Regex' },
  ];
  return createElement('div', { class: 'segmented' },
    ...types.map((type) =>
      createElement('button', {
        type: 'button',
        class: type.value === options.action.type ? 'active' : '',
        onclick: () => {
          options.setAction(createDefaultBodyAction(type.value, options.action));
          options.onStructureChanged();
        },
      }, type.label),
    ),
  );
}

function renderReplaceEditor(action: Extract<BodyAction, { type: 'replace' }>, onValueChanged: () => void): HTMLElement {
  const textarea = createElement('textarea', {
    rows: 14, spellcheck: 'false',
    placeholder: t('editor.bodyReplacePlaceholder'),
    oninput: (e: Event) => { action.content = (e.target as HTMLTextAreaElement).value; onValueChanged(); },
  });
  textarea.value = action.content;
  const jsonStatus = createElement('span', { class: 'small' });
  const formatJson = () => {
    try {
      action.content = JSON.stringify(JSON.parse(action.content), null, 2);
      textarea.value = action.content;
      jsonStatus.textContent = t('editor.jsonValid');
      jsonStatus.className = 'small status-ok';
      onValueChanged();
    } catch (error) {
      jsonStatus.textContent = t('editor.jsonInvalid', { error: (error as Error).message });
      jsonStatus.className = 'small status-error';
    }
  };
  return createElement('div', { class: 'stack' },
    textarea,
    createElement('div', { class: 'row' },
      createElement('button', { class: 'btn', onclick: formatJson }, t('editor.formatJson')),
      jsonStatus,
    ),
  );
}

function renderRegexEditor(action: Extract<BodyAction, { type: 'regex' }>, onValueChanged: () => void): HTMLElement {
  const field = (label: string, input: HTMLElement) => createElement('label', { class: 'field' }, label, input);
  return createElement('div', { class: 'grid-3' },
    field(t('editor.regexPattern'), createElement('input', {
      type: 'text', class: 'mono', value: action.pattern, placeholder: '"status":\\s*"\\w+"',
      oninput: (e: Event) => { action.pattern = (e.target as HTMLInputElement).value; onValueChanged(); },
    })),
    field('Flags', createElement('input', {
      type: 'text', class: 'mono', value: action.flags, placeholder: 'g, gi, gm…',
      oninput: (e: Event) => { action.flags = (e.target as HTMLInputElement).value; onValueChanged(); },
    })),
    field(t('editor.regexReplacement'), createElement('input', {
      type: 'text', class: 'mono', value: action.replacement, placeholder: t('editor.regexReplacementPlaceholder'),
      oninput: (e: Event) => { action.replacement = (e.target as HTMLInputElement).value; onValueChanged(); },
    })),
  );
}

export function renderBodyActionEditor(options: BodyActionEditorOptions): HTMLElement {
  const { action, onValueChanged } = options;
  let content: HTMLElement | null = null;
  if (action.type === 'replace') content = renderReplaceEditor(action, onValueChanged);
  else if (action.type === 'jsonPatch') content = renderJsonPatchEditor(action.operations, options.scrollKey, options);
  else if (action.type === 'regex') content = renderRegexEditor(action, onValueChanged);
  return createElement('div', { class: 'stack' }, createElement('div', {}, renderSegmentedBodyTypes(options)), content);
}
