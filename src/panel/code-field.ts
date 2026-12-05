/**
 * Campo de código do painel (body, código JS, regex, injeções, body da requisição).
 *
 * Começa como um textarea comum e, assim que o bundle code-editor.js (CodeMirror 6) carrega, vira o
 * editor de verdade no mesmo lugar, com o mesmo valor e a mesma API (valor, onChange, inserir no
 * cursor). O bundle só é baixado na primeira vez que um campo de código aparece; depois disso os
 * campos já nascem como editor. Se o bundle falhar, o textarea continua funcionando.
 */
import { getLoadedCodeEditor, type CodeCompletion, type CodeEditorGlobal, type CodeEditorHandle, type CodeLanguage } from '../code-editor/code-editor-api';
import { BRAZILIAN_VARIABLE_NAMES } from '../shared/br-data';
import { createElement } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { getEnvironments, STORAGE_KEYS } from '../shared/storage';
import { TEMPLATE_VARIABLES } from '../shared/template';

export interface CodeFieldOptions {
  value: string;
  language: CodeLanguage;
  /** Nome acessível (leitor de tela) do campo. */
  ariaLabel: string;
  placeholder?: string;
  minLines?: number;
  maxLines?: number;
  isSingleLine?: boolean;
  /** Autocompletar das variáveis {{…}} (dados BR e env.* inclusos). */
  hasTemplateCompletions?: boolean;
  /** Só leitura (body da biblioteca usado por referência). */
  isReadOnly?: boolean;
  /** Classe extra do contêiner e do textarea provisório (ex.: `script-code`). */
  className?: string;
  /** Identifica o campo (atributo data-code-field), para estilos e testes. */
  name: string;
  onChange: (value: string) => void;
}

export interface CodeField {
  element: HTMLElement;
  getValue(): string;
  /** Troca o texto inteiro (não chama onChange). */
  setValue(value: string): void;
  /** Insere no cursor (ou troca a seleção), foca e chama onChange. */
  insertTextAtCursor(text: string): void;
  focus(): void;
  /** Põe o cursor na posição (índice no texto) e foca. */
  setCursorPosition(position: number): void;
  setLanguage(language: CodeLanguage): void;
}

/** Propriedade do contêiner com a API do campo (os testes e2e usam para trocar o valor). */
export const CODE_FIELD_PROPERTY = 'webHuttBrCodeField';

let editorLoading: Promise<CodeEditorGlobal> | undefined;

/** Carrega code-editor.js uma vez por página. */
export function loadCodeEditor(): Promise<CodeEditorGlobal> {
  const loaded = getLoadedCodeEditor();
  if (loaded) return Promise.resolve(loaded);
  editorLoading ??= new Promise((resolve, reject) => {
    const script = createElement('script', { src: 'code-editor.js' });
    script.addEventListener('load', () => {
      const editor = getLoadedCodeEditor();
      if (editor) resolve(editor);
      else reject(new Error('code-editor.js'));
    });
    script.addEventListener('error', () => {
      editorLoading = undefined;
      reject(new Error('code-editor.js'));
    });
    document.head.append(script);
  });
  return editorLoading;
}

/** Nomes das variáveis de todos os ambientes (para sugerir `{{env.nome}}`), atualizados quando mudam. */
let environmentVariableNames: string[] = [];
let isEnvironmentWatchInstalled = false;

function watchEnvironmentVariableNames(): void {
  if (isEnvironmentWatchInstalled || typeof chrome === 'undefined' || !chrome.storage?.local) return;
  isEnvironmentWatchInstalled = true;
  const refresh = () => void getEnvironments().then((environments) => {
    environmentVariableNames = [...new Set(environments.flatMap((environment) => environment.variables.map((variable) => variable.name.trim())))]
      .filter(Boolean).sort();
  }).catch(() => undefined);
  refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.environments in changes) refresh();
  });
}

/** Sugestões do `{{`: variáveis gerais, dados brasileiros e as variáveis dos ambientes. */
export function getTemplateCompletions(environmentNames: readonly string[] = environmentVariableNames): CodeCompletion[] {
  const general = TEMPLATE_VARIABLES
    .map((variable) => variable.slice(2, -2))
    .filter((name) => !name.startsWith('env.') || environmentNames.length === 0)
    .map((label) => ({ label, detail: t('codeEditor.detailTemplate') }));
  const brazilian = BRAZILIAN_VARIABLE_NAMES.map((name) => ({ label: name, detail: t('codeEditor.detailBrazilian') }));
  const environment = environmentNames.map((name) => ({ label: `env.${name}`, detail: t('codeEditor.detailEnvironment') }));
  return [...general, ...brazilian, ...environment];
}

/** Textos da interface do CodeMirror (busca, lint, dobrar) no idioma do painel. */
function getEditorPhrases(): Record<string, string> {
  if (getCurrentLanguage() !== 'pt-BR') return { 'Invalid JSON': 'Invalid JSON' };
  return {
    'Invalid JSON': 'JSON inválido',
    Find: 'Buscar', Replace: 'Substituir', next: 'próximo', previous: 'anterior', all: 'todos',
    'match case': 'diferenciar maiúsculas', 'by word': 'palavra inteira', regexp: 'regex',
    replace: 'substituir', 'replace all': 'substituir todos', close: 'fechar',
    'current match': 'ocorrência atual', 'replaced match on line $': 'trocada a ocorrência da linha $',
    'replaced $ matches': '$ ocorrências trocadas', 'on line': 'na linha',
    'Go to line': 'Ir para a linha', go: 'ir',
    'Folded lines': 'Linhas dobradas', 'Unfolded lines': 'Linhas desdobradas', 'Fold line': 'Dobrar linha', 'Unfold line': 'Desdobrar linha',
    'folded code': 'código dobrado', unfold: 'desdobrar',
    Diagnostics: 'Problemas', 'No diagnostics': 'Nenhum problema',
    'Control character': 'Caractere de controle', Completions: 'Sugestões',
  };
}

/** Linhas do textarea provisório (o editor depois respeita a mesma altura). */
function getFallbackRows(options: CodeFieldOptions): number {
  return options.isSingleLine ? 1 : options.minLines ?? 6;
}

export function renderCodeField(options: CodeFieldOptions): CodeField {
  watchEnvironmentVariableNames();
  const hintId = `code-field-hint-${Math.random().toString(36).slice(2, 9)}`;
  const element = createElement('div', {
    class: `code-field${options.isSingleLine ? ' code-field-single' : ''}${options.className ? ` ${options.className}` : ''}`,
    'data-code-field': options.name,
  });
  const hint = createElement('span', { class: 'visually-hidden', id: hintId }, t('codeEditor.focusHint'));
  let value = options.value;
  let language = options.language;
  let handle: CodeEditorHandle | undefined;

  const fallback = createElement(options.isSingleLine ? 'input' : 'textarea', {
    class: `mono code-field-fallback${options.className ? ` ${options.className}` : ''}`,
    spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
    'aria-label': options.ariaLabel,
    placeholder: options.placeholder ?? '',
    readonly: options.isReadOnly ?? false,
    ...(options.isSingleLine ? { type: 'text' } : { rows: getFallbackRows(options) }),
    oninput: (e: Event) => {
      value = (e.target as HTMLTextAreaElement).value;
      options.onChange(value);
    },
  }) as HTMLTextAreaElement | HTMLInputElement;
  fallback.value = value;

  const mountEditor = (editor: CodeEditorGlobal) => {
    if (handle) return;
    const wasFocused = document.activeElement === fallback;
    value = fallback.value;
    const host = createElement('div', { class: 'code-field-editor' });
    handle = editor.createCodeEditor(host, {
      value,
      language,
      ariaLabel: options.ariaLabel,
      placeholder: options.placeholder,
      minLines: options.minLines,
      maxLines: options.maxLines,
      isSingleLine: options.isSingleLine,
      isReadOnly: options.isReadOnly,
      getTemplateCompletions: options.hasTemplateCompletions ? () => getTemplateCompletions() : undefined,
      phrases: getEditorPhrases(),
      onChange: (text) => {
        value = text;
        options.onChange(text);
      },
    });
    handle.contentElement.setAttribute('aria-describedby', hintId);
    fallback.replaceWith(host);
    if (wasFocused) handle.focus();
  };

  element.append(fallback, hint);
  const loaded = getLoadedCodeEditor();
  if (loaded) mountEditor(loaded);
  else void loadCodeEditor().then(mountEditor).catch(() => undefined);

  const field: CodeField = {
    element,
    getValue: () => handle?.getValue() ?? value,
    setValue(next: string) {
      value = next;
      if (handle) handle.setValue(next);
      else fallback.value = next;
    },
    insertTextAtCursor(text: string) {
      if (handle) {
        handle.insertText(text);
        return;
      }
      const start = fallback.selectionStart ?? fallback.value.length;
      const end = fallback.selectionEnd ?? start;
      fallback.setRangeText(text, start, end, 'end');
      fallback.focus();
      value = fallback.value;
      options.onChange(value);
    },
    focus: () => (handle ? handle.focus() : fallback.focus()),
    setCursorPosition(position: number) {
      if (handle) {
        handle.setCursorPosition(position);
        return;
      }
      fallback.focus();
      fallback.setSelectionRange(position, position);
    },
    setLanguage(next: CodeLanguage) {
      language = next;
      handle?.setLanguage(next);
    },
  };
  (element as unknown as Record<string, CodeField>)[CODE_FIELD_PROPERTY] = field;
  return field;
}
