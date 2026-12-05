/**
 * Seletor de ação de body (manter / substituir / alterar campos JSON / regex / código JS) e o campo
 * de cada uma. Serve ao body da resposta e ao body da requisição (este sem o código JS).
 */
import { encodeBytesToBase64 } from '../shared/base64';
import { switchBodyActionType } from '../shared/body-action-switch';
import { createElement } from '../shared/dom';
import { FILE_BODY_MAX_BYTES, type FileBodyAction, formatByteSize, getBase64ByteLength, getFileBodyContentType } from '../shared/file-body';
import { showConfirmDialog } from '../shared/app-dialog';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { type ScriptArgumentsInput, SCRIPT_EXAMPLE, SCRIPT_TIMEOUT_MS } from '../shared/script-action';
import { getCachedOptionalPermission, requestOptionalPermission } from '../shared/optional-permissions';
import { isJsonTextIgnoringTemplates, TEMPLATE_VARIABLES } from '../shared/template';
import type { BodyAction, HeaderEntry, ScriptResult } from '../shared/types';
import { renderAiMockButton } from './ai-mock-dialog';
import { renderBrazilianDataMenu } from './br-data-menu';
import { renderGraphqlSchemaEditor } from './graphql-schema-editor';
import { renderJsonPathPicker } from './json-path-picker';
import { renderPermissionNotice } from './permission-notice';
import { type ListEditorCallbacks, renderJsonPatchEditor } from './list-editors';
import { runScriptInPanelSandbox } from './script-sandbox';
import { type CodeField, renderCodeField } from './code-field';
import { renderLibraryMenu, renderLibraryReferenceBanner } from './response-library-menu';
import { renderLiveFileSection } from './live-file-editor';
import { addLibraryChangeListener, getCachedLibraryEntries } from './response-library-view';

/** Abertura do seletor de campos JSON por editor, preservada entre redesenhos. */
const isJsonPickerOpenByScrollKey = new Map<string, boolean>();
/** Tamanho máximo da prévia do regex (o resto vira "…"). */
const REGEX_PREVIEW_LIMIT = 3000;

export interface BodyActionEditorOptions extends ListEditorCallbacks {
  action: BodyAction;
  /** Rótulo do "não mexer" (no mock é "Vazio"). */
  noneLabel: string;
  setAction: (action: BodyAction) => void;
  /** Chave da lista de operações JSON (rolagem preservada entre redesenhos). */
  scrollKey: string;
  /**
   * Texto de amostra para testar o regex e escolher campos JSON (a resposta do "Enviar" ou o
   * body da requisição de teste). undefined = sem amostra: os testes não aparecem.
   */
  getSampleText?: () => string | undefined;
  /** Onde a amostra foi pega, para o texto do teste ("na resposta do Enviar"). */
  sampleLabel?: string;
  /** A regra tem "Usar variáveis" ligado? Desligado = os atalhos de variável mostram uma dica. */
  areTemplatesEnabled?: boolean;
  /** Mostra a opção "Código JS" (só no body da resposta e nos passos da sequência). */
  isScriptAllowed?: boolean;
  /**
   * Dados para o "Testar" do código JS (requisição e resposta do Enviar). undefined = ainda sem
   * resposta: o botão fica desligado com a dica.
   */
  getScriptTestInput?: () => ScriptArgumentsInput | undefined;
  /** Mostra a opção "Arquivo" (arquivo local como body). Só no body da resposta; padrão: sim. */
  isFileAllowed?: boolean;
  /** Mostra a opção "Mock GraphQL" (dados falsos a partir do schema). Só no mock. */
  isGraphqlSchemaAllowed?: boolean;
  /** Status e headers da regra, guardados junto no "Salvar na biblioteca" (só no body da resposta). */
  getLibrarySaveFields?: () => { status?: number; headers?: HeaderEntry[] };
}

function renderSegmentedBodyTypes(options: BodyActionEditorOptions): HTMLElement {
  const types: Array<{ value: BodyAction['type']; label: string }> = [
    { value: 'none', label: options.noneLabel },
    { value: 'replace', label: t('editor.bodyReplace') },
    { value: 'jsonPatch', label: t('editor.bodyJsonPatch') },
    { value: 'regex', label: 'Regex' },
    ...(options.isScriptAllowed || options.action.type === 'script'
      ? [{ value: 'script' as const, label: t('editor.bodyScript') }]
      : []),
    ...(options.isFileAllowed !== false || options.action.type === 'file'
      ? [{ value: 'file' as const, label: t('editor.bodyFile') }]
      : []),
    ...(options.isGraphqlSchemaAllowed || options.action.type === 'graphqlSchema'
      ? [{ value: 'graphqlSchema' as const, label: t('editor.bodyGraphqlSchema') }]
      : []),
  ];
  // Chips que quebram linha (6 opções não cabem na coluna estreita); mantém `.segmented`/`button.active`.
  return createElement('div', { class: 'segmented body-type-chips', role: 'group', 'aria-label': t('editor.bodyTypeGroup') },
    ...types.map((type) =>
      createElement('button', {
        type: 'button',
        class: type.value === options.action.type ? 'active' : '',
        'aria-pressed': String(type.value === options.action.type),
        onclick: () => {
          if (type.value === options.action.type) return;
          options.setAction(switchBodyActionType(type.value, options.action));
          options.onStructureChanged();
        },
      }, type.label),
    ),
  );
}

/** Selo "JSON válido/inválido" ao vivo; {{…}} não contam como erro. Sem selo para texto vazio ou não-JSON. */
function setLiveJsonBadge(badge: HTMLElement, text: string): void {
  const isValid = isJsonTextIgnoringTemplates(text);
  // `.badge` define display, então o atributo hidden não bastaria.
  badge.style.display = isValid === undefined ? 'none' : '';
  if (isValid === undefined) return;
  badge.className = `badge json-live-badge ${isValid ? 'json-live-valid' : 'json-live-invalid'}`;
  badge.textContent = isValid ? `✓ ${t('editor.jsonLiveValid')}` : `✕ ${t('editor.jsonLiveInvalid')}`;
}

/** Atalhos das variáveis {{…}}: cada chip insere a variável no cursor do editor. */
function renderTemplateVariableChips(
  codeField: CodeField,
  areTemplatesEnabled: boolean,
): HTMLElement {
  return createElement('div', { class: 'stack template-chips-area' },
    createElement('div', { class: 'row wrap template-chips' },
      createElement('span', { class: 'muted small' }, t('editor.templateChipsLabel')),
      ...TEMPLATE_VARIABLES.map((variable) =>
        createElement('button', {
          type: 'button', class: 'template-chip mono', title: t('editor.templateChipTitle'),
          // mousedown sem foco: o editor não perde a posição do cursor antes do clique.
          onmousedown: (e: Event) => e.preventDefault(),
          onclick: () => codeField.insertTextAtCursor(variable),
        }, variable)),
    ),
    areTemplatesEnabled ? null : createElement('div', { class: 'help status-warn' }, t('editor.templateChipsDisabledHint')),
  );
}

function renderReplaceEditor(action: Extract<BodyAction, { type: 'replace' }>, options: BodyActionEditorOptions): HTMLElement {
  const { onValueChanged } = options;
  // Body ligado à biblioteca: mostra o texto atual da entrada, só leitura (edita-se na biblioteca).
  const linkedEntry = action.libraryEntryId ? getCachedLibraryEntries().find((entry) => entry.id === action.libraryEntryId) : undefined;
  const isLinked = !!action.libraryEntryId;
  if (linkedEntry) action.content = linkedEntry.body;
  const liveBadge = createElement('span', { class: 'badge json-live-badge' });
  const codeField = renderCodeField({
    name: 'body-replace', language: 'auto', value: action.content, minLines: 8, isReadOnly: isLinked,
    ariaLabel: t('codeEditor.bodyLabel'), placeholder: t('editor.bodyReplacePlaceholder'), hasTemplateCompletions: true,
    onChange: (value) => {
      action.content = value;
      setLiveJsonBadge(liveBadge, action.content);
      onValueChanged();
    },
  });
  setLiveJsonBadge(liveBadge, action.content);
  const libraryOptions = {
    action,
    isReferenceAllowed: options.isScriptAllowed ?? false,
    insertCopy: (text: string) => codeField.insertTextAtCursor(text),
    getSaveFields: options.getLibrarySaveFields,
    onStructureChanged: options.onStructureChanged,
  };
  if (isLinked) {
    let banner = renderLibraryReferenceBanner({ ...libraryOptions, entry: linkedEntry });
    // A entrada mudou na tela Respostas (ou em outra janela) ou a biblioteca acabou de carregar: o editor acompanha.
    const stopListening = addLibraryChangeListener(() => {
      if (!codeField.element.isConnected) {
        stopListening();
        return;
      }
      const entry = getCachedLibraryEntries().find((item) => item.id === action.libraryEntryId);
      if (!entry) return;
      action.content = entry.body;
      codeField.setValue(entry.body);
      setLiveJsonBadge(liveBadge, entry.body);
      const fresh = renderLibraryReferenceBanner({ ...libraryOptions, entry });
      banner.replaceWith(fresh);
      banner = fresh;
    });
    return createElement('div', { class: 'stack' },
      banner,
      codeField.element,
      createElement('div', { class: 'row wrap body-format-row' }, liveBadge),
    );
  }
  const jsonStatus = createElement('span', { class: 'small' });
  const formatJson = () => {
    try {
      action.content = JSON.stringify(JSON.parse(action.content), null, 2);
      codeField.setValue(action.content);
      jsonStatus.textContent = t('editor.jsonValid');
      jsonStatus.className = 'small status-ok';
      setLiveJsonBadge(liveBadge, action.content);
      onValueChanged();
    } catch (error) {
      jsonStatus.textContent = t('editor.jsonInvalid', { error: (error as Error).message });
      jsonStatus.className = 'small status-error';
    }
  };
  // Dados brasileiros ({{cpf}}…), "Gerar com IA" e a biblioteca: módulos próprios (br-data-menu.ts, ai-mock-dialog.ts, response-library-menu.ts).
  const bodyTools = createElement('div', { class: 'row wrap body-generator-tools' },
    renderBrazilianDataMenu((text) => codeField.insertTextAtCursor(text)),
    renderAiMockButton({
      onAccepted: (text) => {
        codeField.setValue(text);
        action.content = text;
        setLiveJsonBadge(liveBadge, action.content);
        onValueChanged();
        codeField.focus();
      },
    }),
    renderLibraryMenu(libraryOptions),
  );
  return createElement('div', { class: 'stack' },
    renderTemplateVariableChips(codeField, options.areTemplatesEnabled ?? false),
    bodyTools,
    codeField.element,
    createElement('div', { class: 'row wrap body-format-row' },
      createElement('button', { class: 'btn', onclick: formatJson }, t('editor.formatJson')),
      liveBadge,
      jsonStatus,
    ),
  );
}

function countRegexMatches(text: string, pattern: string, flags: string): number {
  // Conta com `g` sempre: sem ele, o replace troca só a primeira, mas a contagem diz quantas há.
  const regex = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`);
  let count = 0;
  for (const match of text.matchAll(regex)) {
    count++;
    if (match[0] === '' && count > 10_000) break;
  }
  return count;
}

/** Valida o regex e, com amostra, diz quantas ocorrências ele acha e como fica o resultado. */
function updateRegexTester(
  action: Extract<BodyAction, { type: 'regex' }>,
  status: HTMLElement,
  preview: HTMLPreElement,
  options: Pick<BodyActionEditorOptions, 'getSampleText' | 'sampleLabel'>,
): void {
  preview.textContent = '';
  preview.hidden = true;
  if (!action.pattern) {
    status.textContent = '';
    return;
  }
  try {
    new RegExp(action.pattern, action.flags);
  } catch (error) {
    status.textContent = t('editor.regexInvalid', { error: (error as Error).message });
    status.className = 'small status-error';
    return;
  }
  const sample = options.getSampleText?.();
  if (sample === undefined) {
    status.textContent = t('editor.regexValidNoSample');
    status.className = 'small muted';
    return;
  }
  const count = countRegexMatches(sample, action.pattern, action.flags);
  const where = options.sampleLabel ?? '';
  status.textContent = count === 0 ? t('editor.regexNoMatches', { where }) : t('editor.regexMatches', { count, where });
  status.className = `small ${count === 0 ? 'status-warn' : 'status-ok'}`;
  if (count > 0) {
    const result = sample.replace(new RegExp(action.pattern, action.flags), action.replacement);
    preview.textContent = result.length > REGEX_PREVIEW_LIMIT ? `${result.slice(0, REGEX_PREVIEW_LIMIT)}…` : result;
    preview.hidden = false;
  }
}

function renderRegexEditor(
  action: Extract<BodyAction, { type: 'regex' }>,
  onValueChanged: () => void,
  options: Pick<BodyActionEditorOptions, 'getSampleText' | 'sampleLabel'>,
): HTMLElement {
  const field = (label: string, input: HTMLElement) => createElement('label', { class: 'field' }, label, input);
  const status = createElement('span', { class: 'small' });
  const preview = createElement('pre', { class: 'code', style: 'max-height: 200px' });
  const update = () => updateRegexTester(action, status, preview, options);
  const onInput = (apply: (value: string) => void) => (e: Event) => {
    apply((e.target as HTMLInputElement).value);
    update();
    onValueChanged();
  };
  const onCodeChange = (apply: (value: string) => void) => (value: string) => {
    apply(value);
    update();
    onValueChanged();
  };
  // Padrão e substituição: editor de uma linha (destaque do regex e autocompletar das {{…}}).
  const patternField = renderCodeField({
    name: 'regex-pattern', language: 'regex', isSingleLine: true, value: action.pattern,
    ariaLabel: t('editor.regexPattern'), placeholder: '"status":\\s*"\\w+"',
    onChange: onCodeChange((value) => { action.pattern = value; }),
  });
  const replacementField = renderCodeField({
    name: 'regex-replacement', language: 'text', isSingleLine: true, value: action.replacement, hasTemplateCompletions: true,
    ariaLabel: t('editor.regexReplacement'), placeholder: t('editor.regexReplacementPlaceholder'),
    onChange: onCodeChange((value) => { action.replacement = value; }),
  });
  const codeLabel = (label: string, codeField: CodeField) => createElement('div', { class: 'field' },
    createElement('span', { 'aria-hidden': 'true' }, label), codeField.element);
  const editor = createElement('div', { class: 'stack' },
    createElement('div', { class: 'grid-3' },
      codeLabel(t('editor.regexPattern'), patternField),
      field('Flags', createElement('input', {
        type: 'text', class: 'mono', value: action.flags, placeholder: 'g, gi, gm…',
        oninput: onInput((value) => { action.flags = value; }),
      })),
      codeLabel(t('editor.regexReplacement'), replacementField),
    ),
    status,
    preview,
  );
  update();
  return editor;
}

function parseJsonSample(text: string | undefined): { json: unknown } | undefined {
  if (text === undefined || !/^\s*[[{]/.test(text)) return undefined;
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** Operações JSON + "escolher campo" a partir da amostra (quando ela é JSON). */
function renderJsonPatchWithPicker(action: Extract<BodyAction, { type: 'jsonPatch' }>, options: BodyActionEditorOptions): HTMLElement {
  const editor = renderJsonPatchEditor(action.operations, options.scrollKey, options);
  const sample = parseJsonSample(options.getSampleText?.());
  if (!sample) return editor;
  const details = createElement('details', { class: 'json-picker' },
    createElement('summary', { class: 'small' }, t('jsonPicker.title', { where: options.sampleLabel ?? '' })),
    createElement('div', { class: 'help' }, t('jsonPicker.help')),
    renderJsonPathPicker(sample.json, (field) => {
      // Troca a linha em branco do começo em vez de deixar uma operação vazia sobrando.
      const blank = action.operations.findIndex((op) => !op.path.trim());
      const operation = { op: 'set' as const, path: field.path, value: field.value };
      if (blank >= 0) action.operations[blank] = operation;
      else action.operations.push(operation);
      options.onStructureChanged();
    }),
  );
  details.open = isJsonPickerOpenByScrollKey.get(options.scrollKey) ?? false;
  details.addEventListener('toggle', () => isJsonPickerOpenByScrollKey.set(options.scrollKey, details.open));
  return createElement('div', { class: 'stack' }, editor, details);
}

/** Resultado do "Testar": status/headers trocados (se houver) e o body formatado. */
function describeScriptResult(result: ScriptResult): string {
  const lines: string[] = [];
  if (result.status !== undefined) lines.push(`Status: ${result.status}`);
  for (const header of result.headers ?? []) lines.push(`${header.name}: ${header.value}`);
  if (lines.length) lines.push('');
  if (result.body === undefined) lines.push(t('editor.scriptBodyKept'));
  else {
    try {
      lines.push(JSON.stringify(JSON.parse(result.body), null, 2));
    } catch {
      lines.push(result.body);
    }
  }
  const text = lines.join('\n');
  return text.length > REGEX_PREVIEW_LIMIT ? `${text.slice(0, REGEX_PREVIEW_LIMIT)}…` : text;
}

/** Contrato da função e o isolamento, num "Como funciona" recolhido. */
function renderScriptHelp(): HTMLElement {
  return createElement('details', { class: 'script-help' },
    createElement('summary', { class: 'small' }, t('editor.scriptHelpTitle')),
    createElement('ul', { class: 'help script-help-list' },
      createElement('li', {}, t('editor.scriptHelpRequest')),
      createElement('li', {}, t('editor.scriptHelpResponse')),
      createElement('li', {}, t('editor.scriptHelpContext')),
      createElement('li', {}, t('editor.scriptHelpReturn')),
      createElement('li', {}, t('editor.scriptHelpErrors', { ms: SCRIPT_TIMEOUT_MS })),
      createElement('li', {}, t('editor.scriptHelpIsolation')),
    ),
  );
}

/** Editor do código JS: textarea, "Testar com a resposta do Enviar", exemplo e o contrato. */
function renderScriptEditor(action: Extract<BodyAction, { type: 'script' }>, options: BodyActionEditorOptions): HTMLElement {
  const { onValueChanged } = options;
  // Tab indenta dentro do editor; Esc e depois Tab sai do campo.
  const codeField = renderCodeField({
    name: 'script', className: 'script-code', language: 'javascript', value: action.code, minLines: 10,
    ariaLabel: t('codeEditor.scriptLabel'), placeholder: SCRIPT_EXAMPLE,
    onChange: (value) => {
      action.code = value;
      onValueChanged();
    },
  });
  // Sem a permissão opcional "offscreen" a regra salva, mas o código não roda: explica e oferece "Permitir".
  const permissionNotice = getCachedOptionalPermission('offscreen') === false
    ? renderPermissionNotice({ permission: 'offscreen', titleKey: 'permissions.scriptNoticeTitle', textKey: 'permissions.scriptNoticeText' })
    : null;
  const status = createElement('span', { class: 'small script-test-status' });
  const output = createElement('pre', { class: 'code script-test-output', style: 'max-height: 260px' });
  output.hidden = true;
  const testInput = options.getScriptTestInput?.();
  const testButton = createElement('button', {
    type: 'button', class: 'btn btn-primary script-test-button', disabled: !testInput,
    title: testInput ? t('editor.scriptTestTitle') : t('editor.scriptTestNoSample'),
    onclick: async () => {
      // O teste roda na sandbox do painel (não precisa da permissão), mas o clique é o gesto para
      // pedi-la: com o aviso à vista, quem testa já sabe para que serve. Pede antes de qualquer await.
      if (getCachedOptionalPermission('offscreen') === false) {
        void requestOptionalPermission('offscreen'); // concedida: o aviso some sozinho
      }
      const input = options.getScriptTestInput?.();
      if (!input) return;
      if (!action.code.trim()) {
        status.textContent = t('validation.scriptRequired');
        status.className = 'small script-test-status status-warn';
        return;
      }
      status.textContent = t('editor.scriptTestRunning');
      status.className = 'small script-test-status muted';
      output.hidden = true;
      try {
        const result = await runScriptInPanelSandbox(action.code, input);
        status.textContent = t('editor.scriptTestOk');
        status.className = 'small script-test-status status-ok';
        output.textContent = describeScriptResult(result);
        output.hidden = false;
      } catch (error) {
        status.textContent = t('editor.scriptTestError', { error: error instanceof Error ? error.message : String(error) });
        status.className = 'small script-test-status status-error';
      }
    },
  }, createIcon('send'), ` ${t('editor.scriptTest')}`);
  const exampleButton = createElement('button', {
    type: 'button', class: 'btn',
    onclick: async () => {
      if (action.code.trim() && !await showConfirmDialog({
        title: t('dialog.scriptExampleTitle'), message: t('editor.scriptExampleConfirm'), confirmLabel: t('dialog.replaceCode'), tone: 'danger',
      })) return;
      action.code = SCRIPT_EXAMPLE;
      codeField.setValue(action.code);
      onValueChanged();
    },
  }, t('editor.scriptInsertExample'));
  return createElement('div', { class: 'stack script-editor' },
    createElement('div', { class: 'help' }, t('editor.scriptIntro')),
    permissionNotice,
    codeField.element,
    createElement('div', { class: 'row wrap' }, testButton, exampleButton, status),
    testInput ? null : createElement('div', { class: 'help muted small' }, t('editor.scriptTestNoSample')),
    output,
    renderScriptHelp(),
  );
}

/** Lê o arquivo escolhido e guarda na ação (base64). Arquivo acima do limite é recusado com aviso. */
async function readFileIntoAction(file: File, action: FileBodyAction): Promise<string | undefined> {
  if (file.size > FILE_BODY_MAX_BYTES) {
    return t('editor.fileTooLarge', {
      size: formatByteSize(file.size, getCurrentLanguage()),
      max: formatByteSize(FILE_BODY_MAX_BYTES, getCurrentLanguage()),
    });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Escolher um arquivo comum desliga o "sempre atualizado" (fica só a cópia).
  delete action.liveFileId;
  action.name = file.name;
  action.mimeType = file.type;
  action.dataBase64 = encodeBytesToBase64(bytes);
  return undefined;
}

/** Arquivo local: escolher no disco, ver nome/tamanho/tipo e trocar. */
function renderFileEditor(action: FileBodyAction, options: BodyActionEditorOptions): HTMLElement {
  const error = createElement('div', { class: 'small status-error', role: 'alert' });
  error.hidden = true;
  const input = createElement('input', {
    type: 'file', class: 'file-body-input',
    onchange: async () => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      try {
        const problem = await readFileIntoAction(file, action);
        if (problem) {
          error.textContent = problem;
          error.hidden = false;
          return;
        }
      } catch (readError) {
        error.textContent = t('editor.fileReadError', { error: (readError as Error).message });
        error.hidden = false;
        return;
      }
      options.onStructureChanged();
    },
  });
  input.hidden = true;
  const hasFile = action.dataBase64 !== '' || action.name !== '';
  const chooseButton = createElement('button', {
    type: 'button', class: hasFile ? 'btn' : 'btn btn-primary',
    onclick: () => input.click(),
  }, createIcon('upload'), ` ${hasFile ? t('editor.fileChange') : t('editor.fileChoose')}`);

  const info = hasFile
    ? createElement('div', { class: 'file-body-info' },
        createIcon('file-json', { tone: 'incoming' }),
        createElement('div', { class: 'file-body-meta' },
          createElement('span', { class: 'mono file-body-name' }, action.name || t('editor.fileUnnamed')),
          createElement('span', { class: 'muted small' },
            `${formatByteSize(getBase64ByteLength(action.dataBase64), getCurrentLanguage())} · ${getFileBodyContentType(action)}`),
        ),
      )
    : createElement('div', { class: 'muted small' }, t('editor.fileEmpty'));

  return createElement('div', { class: 'stack file-body-editor' },
    createElement('div', { class: 'row wrap file-body-row' }, info, chooseButton, input),
    error,
    // Arquivo do disco sempre atualizado (File System Access): live-file-editor.ts.
    renderLiveFileSection({
      action, onStructureChanged: options.onStructureChanged,
      showError: (message) => { error.textContent = message; error.hidden = false; },
    }),
    createElement('div', { class: 'help' }, t('editor.fileHelp', {
      max: formatByteSize(FILE_BODY_MAX_BYTES, getCurrentLanguage()),
    })),
  );
}

export function renderBodyActionEditor(options: BodyActionEditorOptions): HTMLElement {
  const { action, onValueChanged } = options;
  let content: HTMLElement | null = null;
  if (action.type === 'replace') content = renderReplaceEditor(action, options);
  else if (action.type === 'jsonPatch') content = renderJsonPatchWithPicker(action, options);
  else if (action.type === 'regex') content = renderRegexEditor(action, onValueChanged, options);
  else if (action.type === 'script') content = renderScriptEditor(action, options);
  else if (action.type === 'file') content = renderFileEditor(action, options);
  else if (action.type === 'graphqlSchema') content = renderGraphqlSchemaEditor(action, options.scrollKey, options);
  return createElement('div', { class: 'stack' }, createElement('div', {}, renderSegmentedBodyTypes(options)), content);
}
