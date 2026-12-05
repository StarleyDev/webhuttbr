/**
 * Contrato do bundle code-editor.js (CodeMirror 6) com o painel: o painel não importa o
 * CodeMirror (só tipos) e carrega o bundle na primeira vez que um campo de código aparece; o bundle
 * se registra neste global.
 */

/** Linguagem do destaque. `auto` = decide pelo texto (JSON, HTML ou texto) a cada edição. */
export type CodeLanguage = 'auto' | 'json' | 'javascript' | 'html' | 'css' | 'regex' | 'text';

/** Sugestão do autocompletar de `{{`. `label` vai sem as chaves (`cpf`, `env.baseUrl`). */
export interface CodeCompletion {
  label: string;
  detail?: string;
}

export interface CodeEditorOptions {
  value: string;
  language: CodeLanguage;
  /** Nome acessível do campo (o CodeMirror põe no elemento editável). */
  ariaLabel: string;
  placeholder?: string;
  /** Altura mínima em linhas (o campo cresce até `maxLines` e depois rola). */
  minLines?: number;
  maxLines?: number;
  /** Uma linha só (Enter não quebra; sem numeração nem dobra). */
  isSingleLine?: boolean;
  /** Autocompletar das variáveis {{…}}: chamado quando o usuário digita `{{`. */
  getTemplateCompletions?: () => CodeCompletion[];
  /** Só leitura (ex.: body que vem da biblioteca por referência): dá para selecionar e buscar, não editar. */
  isReadOnly?: boolean;
  /** Textos da interface do editor (busca, lint), já traduzidos. */
  phrases?: Record<string, string>;
  onChange: (value: string) => void;
}

export interface CodeEditorHandle {
  getValue(): string;
  /** Troca o texto inteiro (não chama onChange). */
  setValue(value: string): void;
  /** Insere no cursor (ou troca a seleção) e chama onChange. */
  insertText(text: string): void;
  focus(): void;
  /** Põe o cursor na posição (índice no texto) e foca. */
  setCursorPosition(position: number): void;
  setLanguage(language: CodeLanguage): void;
  /** Elemento editável (contenteditable), para foco e testes. */
  readonly contentElement: HTMLElement;
  destroy(): void;
}

export interface CodeEditorGlobal {
  createCodeEditor(parent: HTMLElement, options: CodeEditorOptions): CodeEditorHandle;
}

export const CODE_EDITOR_GLOBAL_NAME = 'webHuttBrCodeEditor';

/** Bundle já carregado nesta página (undefined se ainda não). */
export function getLoadedCodeEditor(): CodeEditorGlobal | undefined {
  return (globalThis as unknown as Record<string, CodeEditorGlobal | undefined>)[CODE_EDITOR_GLOBAL_NAME];
}
