/**
 * Bundle do editor de código (code-editor.js): CodeMirror 6 empacotado, sem CDN. O painel carrega
 * este arquivo só quando um campo de código aparece (src/panel/code-field.ts) e usa o global.
 *
 * Destaque de sintaxe (JSON, JS, HTML, CSS, regex), numeração, dobrar, indentação automática,
 * busca (Ctrl+F), lint de JSON com a linha do erro e autocompletar das variáveis {{…}}.
 * Cores vêm das variáveis CSS da paleta ativa (claro/escuro), então trocar a paleta muda o editor.
 * Tab indenta; Esc e depois Tab sai do campo (modo de foco do próprio CodeMirror).
 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { type Diagnostic, linter, lintGutter, lintKeymap } from '@codemirror/lint';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension, type TransactionSpec } from '@codemirror/state';
import {
  Decoration, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap,
  lineNumbers, MatchDecorator, placeholder, ViewPlugin, type DecorationSet, type ViewUpdate,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { getJsonSyntaxError, isJsonLikeText } from '../shared/json-syntax';
import { CODE_EDITOR_GLOBAL_NAME, type CodeCompletion, type CodeEditorGlobal, type CodeEditorHandle, type CodeEditorOptions, type CodeLanguage } from './code-editor-api';

/** Cores do destaque: variáveis da paleta (definidas em styles.css para todas as paletas). */
const highlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--code-number)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--code-property)' },
  { tag: [tags.definition(tags.variableName), tags.function(tags.variableName), tags.className], color: 'var(--code-function)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: [tags.tagName, tags.typeName], color: 'var(--code-tag)' },
  { tag: [tags.escape, tags.operator, tags.punctuation, tags.bracket], color: 'var(--code-punctuation)' },
  { tag: tags.invalid, color: 'var(--danger)' },
]);

const editorTheme = EditorView.theme({
  '&': { color: 'var(--text)', backgroundColor: 'var(--code-bg)', fontSize: '12px' },
  '.cm-content': { fontFamily: 'var(--mono)', caretColor: 'var(--accent)', padding: '8px 0' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection-bg)',
  },
  '.cm-gutters': { backgroundColor: 'var(--code-gutter-bg)', color: 'var(--text-faint)', border: 'none', borderRight: '1px solid var(--border)' },
  '.cm-activeLine': { backgroundColor: 'var(--code-active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--code-active-line)', color: 'var(--text-muted)' },
  '.cm-placeholder': { color: 'var(--text-faint)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--selection-bg)', outline: '1px solid var(--accent)' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 30%, transparent)', outline: '1px solid var(--warn)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--badge-bg)', border: '1px solid var(--border)', color: 'var(--text-muted)' },
  '.cm-tooltip': { backgroundColor: 'var(--bg-elevated)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '6px' },
  '.cm-tooltip-autocomplete > ul > li': { fontFamily: 'var(--mono)', padding: '2px 8px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' },
  '.cm-completionDetail': { color: 'var(--text-muted)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-panels': { backgroundColor: 'var(--bg-elevated)', color: 'var(--text)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-textfield': { backgroundColor: 'var(--bg-input)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '4px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--bg-input)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '4px' },
  '.cm-diagnostic-error': { borderLeftColor: 'var(--danger)' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--danger)' },
  '.cm-template-var': { color: 'var(--accent-text)', backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)', borderRadius: '3px' },
});

/** Destaca as variáveis {{…}} em qualquer linguagem. */
const templateVariableMatcher = new MatchDecorator({
  regexp: /\{\{[^{}\n]*\}\}/g,
  decoration: Decoration.mark({ class: 'cm-template-var' }),
});
const templateVariableHighlight = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = templateVariableMatcher.createDeco(view); }
  update(update: ViewUpdate) { this.decorations = templateVariableMatcher.updateDeco(update, this.decorations); }
}, { decorations: (plugin) => plugin.decorations });

/** Destaque simples de expressão regular (não há pacote oficial): escapes, classes, grupos e quantificadores. */
const regexLanguage = StreamLanguage.define<{ inClass: boolean }>({
  startState: () => ({ inClass: false }),
  token(stream, state) {
    if (stream.match(/^\\./)) return 'escape';
    if (state.inClass) {
      if (stream.next() === ']') { state.inClass = false; return 'bracket'; }
      return 'string';
    }
    const char = stream.next();
    if (char === '[') { state.inClass = true; return 'bracket'; }
    if (char === '(' || char === ')') return 'bracket';
    if (char === '{' && stream.match(/^\d+(,\d*)?\}/)) return 'number';
    if (char === '*' || char === '+' || char === '?') return 'operator';
    if (char === '^' || char === '$' || char === '|' || char === '.') return 'keyword';
    return null;
  },
});

/** Linguagem efetiva: `auto` vira JSON (começa com { ou [), HTML (começa com <) ou texto. */
function getEffectiveLanguage(language: CodeLanguage, text: string): Exclude<CodeLanguage, 'auto'> {
  if (language !== 'auto') return language;
  if (isJsonLikeText(text)) return 'json';
  if (/^\s*</.test(text)) return 'html';
  return 'text';
}

function getLanguageExtension(language: Exclude<CodeLanguage, 'auto'>): Extension {
  switch (language) {
    case 'json': return json();
    case 'javascript': return javascript();
    case 'html': return html();
    case 'css': return css();
    case 'regex': return regexLanguage;
    default: return [];
  }
}

/** Autocompletar de `{{`: troca o `{{texto` digitado pela variável inteira (e engole o `}}` que já houver). */
function createTemplateCompletionSource(getCompletions: () => CodeCompletion[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const typed = context.matchBefore(/\{\{[\w.#-]*$/);
    if (!typed) return null;
    const options: Completion[] = getCompletions().map((completion) => ({
      label: `{{${completion.label}}}`,
      detail: completion.detail,
      type: 'variable',
      // Nomes mais curtos primeiro: {{cp → {{cpf}} antes de {{cpf.formatado}}.
      boost: Math.max(-99, -completion.label.length),
      apply: (view, applied, from, to) => {
        const after = view.state.sliceDoc(to, to + 2);
        const end = after === '}}' ? to + 2 : after.startsWith('}') ? to + 1 : to;
        view.dispatch({ changes: { from, to: end, insert: applied.label }, selection: { anchor: from + applied.label.length } });
      },
    }));
    return { from: typed.from, options, validFor: /^\{\{[\w.#-]*$/ };
  };
}

/** Lint de JSON (as {{…}} não contam): sublinha o caractere do erro e marca a linha. */
function createJsonLinter(getLanguage: () => CodeLanguage) {
  return linter((view): Diagnostic[] => {
    const text = view.state.doc.toString();
    if (getEffectiveLanguage(getLanguage(), text) !== 'json') return [];
    const error = getJsonSyntaxError(text);
    if (!error) return [];
    return [{ from: error.from, to: error.to, severity: 'error', message: `${view.state.phrase('Invalid JSON')}: ${error.message}` }];
  }, { delay: 250 });
}

/** Uma linha só: quebra de linha (Enter ou colar) vira espaço. */
const singleLineFilter = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.newDoc.lines <= 1) return transaction;
  const flattened = transaction.newDoc.toString().replace(/[\r\n]/g, ' ');
  const spec: TransactionSpec = {
    changes: { from: 0, to: transaction.startState.doc.length, insert: flattened },
    selection: { anchor: Math.min(transaction.newSelection.main.head, flattened.length) },
  };
  return spec;
});

function createCodeEditor(parent: HTMLElement, options: CodeEditorOptions): CodeEditorHandle {
  const languageCompartment = new Compartment();
  let language = options.language;
  let effectiveLanguage = getEffectiveLanguage(language, options.value);
  let isSettingValue = false;

  const minLines = options.isSingleLine ? 1 : options.minLines ?? 6;
  const maxLines = options.isSingleLine ? 1 : options.maxLines ?? 30;
  const sizeTheme = EditorView.theme({
    '.cm-content, .cm-gutter': { minHeight: `${minLines * 1.55}em` },
    '.cm-scroller': { maxHeight: options.isSingleLine ? 'none' : `calc(${maxLines * 1.55}em + 16px)`, overflow: options.isSingleLine ? 'hidden' : 'auto' },
  });

  const extensions: Extension[] = [
    editorTheme,
    sizeTheme,
    syntaxHighlighting(highlightStyle),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    EditorState.allowMultipleSelections.of(false),
    closeBrackets(),
    bracketMatching(),
    highlightSelectionMatches(),
    templateVariableHighlight,
    languageCompartment.of(getLanguageExtension(effectiveLanguage)),
    EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
    EditorState.phrases.of(options.phrases ?? {}),
    autocompletion({
      override: options.getTemplateCompletions ? [createTemplateCompletionSource(options.getTemplateCompletions)] : [],
      icons: false,
    }),
    keymap.of([
      ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap,
      ...(options.isSingleLine ? [] : [...foldKeymap, ...lintKeymap, indentWithTab]),
    ]),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      const text = update.state.doc.toString();
      if (language === 'auto') {
        const next = getEffectiveLanguage(language, text);
        if (next !== effectiveLanguage) {
          effectiveLanguage = next;
          // Fora do ciclo de atualização: reconfigurar dentro do listener não é permitido.
          queueMicrotask(() => view.dispatch({ effects: languageCompartment.reconfigure(getLanguageExtension(next)) }));
        }
      }
      if (!isSettingValue) options.onChange(text);
    }),
  ];
  if (options.placeholder) extensions.push(placeholder(options.placeholder));
  if (options.isReadOnly) extensions.push(EditorState.readOnly.of(true), EditorView.contentAttributes.of({ 'aria-readonly': 'true' }));
  if (options.isSingleLine) {
    extensions.push(singleLineFilter);
  } else {
    extensions.push(
      lineNumbers(), foldGutter(), highlightActiveLine(), highlightActiveLineGutter(), indentOnInput(),
      EditorView.lineWrapping,
      createJsonLinter(() => language), lintGutter(),
    );
  }

  const view = new EditorView({ parent, state: EditorState.create({ doc: options.value, extensions }) });

  return {
    getValue: () => view.state.doc.toString(),
    setValue(value: string) {
      if (value === view.state.doc.toString()) return;
      isSettingValue = true;
      try {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
      } finally {
        isSettingValue = false;
      }
    },
    insertText(text: string) {
      const selection = view.state.selection.main;
      view.dispatch({
        changes: { from: selection.from, to: selection.to, insert: text },
        selection: { anchor: selection.from + text.length },
        scrollIntoView: true,
      });
      view.focus();
    },
    focus: () => view.focus(),
    setCursorPosition(position: number) {
      view.dispatch({ selection: { anchor: Math.max(0, Math.min(position, view.state.doc.length)) }, scrollIntoView: true });
      view.focus();
    },
    setLanguage(next: CodeLanguage) {
      language = next;
      effectiveLanguage = getEffectiveLanguage(next, view.state.doc.toString());
      view.dispatch({ effects: languageCompartment.reconfigure(getLanguageExtension(effectiveLanguage)) });
    },
    get contentElement() { return view.contentDOM; },
    destroy: () => view.destroy(),
  };
}

const api: CodeEditorGlobal = { createCodeEditor };
(globalThis as unknown as Record<string, CodeEditorGlobal>)[CODE_EDITOR_GLOBAL_NAME] = api;
