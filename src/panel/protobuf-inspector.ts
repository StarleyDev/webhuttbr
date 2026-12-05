/**
 * Cartão "Protobuf" do inspetor da escuta: decodifica requisições gRPC-web e Protobuf gravadas.
 *
 * - Sem .proto: forma crua (`"1:string"`, `"2:varint"`…), com mensagens aninhadas tentadas.
 * - Com .proto importados (`STORAGE_KEYS.protoFiles`): JSON com nomes de campos e enums. O tipo vem
 *   do caminho `/pacote.Servico/Metodo` ou da escolha nos seletores (`STORAGE_KEYS.protoTypeBindings`).
 * - gRPC-web: uma mensagem por frame, trailers e o status gRPC.
 * - "Criar mock desta chamada": o JSON editável volta a virar bytes (frames e trailers) num mock.
 *
 * Só o painel carrega este módulo (o parser de .proto não vai para o motor da página).
 */
import { runInDialogQueue, showAlertDialog } from '../shared/app-dialog';
import { decodeBase64ToBytes } from '../shared/base64';
import { buildRulePartialFromExchange } from '../shared/capture-to-rule';
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  type ProtoRegistry, buildProtoRegistry, findProtoMethodByUrlPath, getUserMessageTypeNames,
} from '../shared/proto-schema';
import type { ProtobufBodyKind } from '../shared/protobuf-content-type';
import {
  type DecodedProtobufBody, buildProtobufMockBodyBase64, decodeProtobufBody, getExchangeProtobufKinds, getGrpcStatus,
  getProtobufUrlPath,
} from '../shared/protobuf-exchange';
import { maskSensitiveText } from '../shared/sensitive-data';
import { STORAGE_KEYS, getProtoFiles, getProtoTypeBindings, saveProtoTypeBinding, updateProtoFiles } from '../shared/storage';
import type { CapturedExchange, CapturedExchangeBodies, ProtoFile, ProtoTypeBinding, Rule, RuleScope } from '../shared/types';
import { isSensitiveDataMaskEnabled } from './privacy-mask';

export interface ProtobufInspectorOptions {
  getScopeForNewRule: () => RuleScope;
  /** Abre o editor com a regra de mock já preenchida. */
  onCreateRule: (partial: Partial<Rule>) => void;
}

/** Valor do seletor de tipo: vazio = automático (pelo caminho da URL); este = forçar a forma crua. */
const RAW_TYPE_VALUE = '__raw__';
/** Tamanho máximo de um .proto importado (fica no chrome.storage.local). */
const PROTO_FILE_SIZE_LIMIT = 512 * 1024;

let cachedProtoFiles: ProtoFile[] | undefined;
let cachedRegistry: ProtoRegistry | undefined;
let isStorageWatched = false;

async function getCachedProtoRegistry(): Promise<{ files: ProtoFile[]; registry: ProtoRegistry }> {
  if (!isStorageWatched) {
    isStorageWatched = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && STORAGE_KEYS.protoFiles in changes) {
        cachedProtoFiles = undefined;
        cachedRegistry = undefined;
      }
    });
  }
  cachedProtoFiles ??= await getProtoFiles();
  cachedRegistry ??= buildProtoRegistry(cachedProtoFiles.map((file) => ({ name: file.name, content: file.content })));
  return { files: cachedProtoFiles, registry: cachedRegistry };
}

/** Tipo usado num lado: escolha salva > método deduzido pela URL > cru. */
function getEffectiveTypeName(choice: string | undefined, deduced: string | undefined, registry: ProtoRegistry): string | undefined {
  if (choice === RAW_TYPE_VALUE) return undefined;
  if (choice && registry.messages.has(choice)) return choice;
  return deduced && registry.messages.has(deduced) ? deduced : undefined;
}

function formatJsonForDisplay(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(text) : text;
}

/** Cartão (vazio se a troca não for gRPC-web/Protobuf). Monta-se sozinho depois de ler os .proto. */
export function renderProtobufInspectorCard(
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
  options: ProtobufInspectorOptions,
): HTMLElement[] {
  const kinds = getExchangeProtobufKinds(exchange);
  if (!kinds.request && !kinds.response) return [];
  const card = createElement('section', { class: 'listen-card protobuf-card', 'data-protobuf-card': '' },
    createElement('div', { class: 'muted small' }, t('protobuf.loading')));
  const refreshCard = async () => {
    const { files, registry } = await getCachedProtoRegistry();
    const bindings = await getProtoTypeBindings();
    const hadFocus = card.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.protobufFocusKey : undefined;
    card.replaceChildren(...buildProtobufCardContent({ exchange, bodies, kinds, files, registry, bindings, options, refreshCard }));
    if (hadFocus) card.querySelector<HTMLElement>(`[data-protobuf-focus-key="${hadFocus}"]`)?.focus();
  };
  void refreshCard();
  return [card];
}

interface CardContext {
  exchange: CapturedExchange;
  bodies: CapturedExchangeBodies | undefined;
  kinds: { request?: ProtobufBodyKind; response?: ProtobufBodyKind };
  files: ProtoFile[];
  registry: ProtoRegistry;
  bindings: Record<string, ProtoTypeBinding>;
  options: ProtobufInspectorOptions;
  refreshCard: () => Promise<void>;
}

function buildProtobufCardContent(context: CardContext): Node[] {
  return buildProtobufCardParts(context).filter((part): part is HTMLElement => part !== null);
}

function buildProtobufCardParts(context: CardContext): (HTMLElement | null)[] {
  const { exchange, bodies, kinds, registry, bindings } = context;
  const urlPath = getProtobufUrlPath(exchange.request.url);
  const binding = bindings[urlPath] ?? {};
  const method = findProtoMethodByUrlPath(registry, urlPath);
  const requestType = getEffectiveTypeName(binding.requestType, method?.requestType, registry);
  const responseType = getEffectiveTypeName(binding.responseType, method?.responseType, registry);

  const response = kinds.response && bodies?.responseBodyBase64 !== undefined
    ? decodeProtobufBody(kinds.response, decodeBase64ToBytes(bodies.responseBodyBase64), {
      registry, typeName: responseType, isTruncated: exchange.response?.bodyTruncated,
    })
    : undefined;
  const request = kinds.request && bodies?.requestBodyBase64 !== undefined
    ? decodeProtobufBody(kinds.request, decodeBase64ToBytes(bodies.requestBodyBase64), { registry, typeName: requestType })
    : undefined;
  const grpcStatus = getGrpcStatus(response?.trailers ?? [], exchange.response?.headers ?? []);
  const isGrpc = kinds.response?.startsWith('grpc') || kinds.request?.startsWith('grpc');

  const statusPill = grpcStatus
    ? createElement('span', {
      class: `listen-status-pill is-${grpcStatus.code === 0 ? 'ok' : 'error'}`, 'data-grpc-status': String(grpcStatus.code),
      title: grpcStatus.message || undefined,
    }, `grpc-status ${grpcStatus.code} ${grpcStatus.name}`)
    : null;

  return [
    createElement('div', { class: 'listen-card-title-row' },
      createElement('h3', { class: 'listen-card-title' }, isGrpc ? t('protobuf.titleGrpc') : t('protobuf.title')),
      statusPill,
    ),
    grpcStatus?.message ? createElement('div', { class: 'small protobuf-grpc-message' }, `grpc-message: ${grpcStatus.message}`) : null,
    method ? createElement('div', { class: 'help' }, t('protobuf.methodDeduced', { method: `${urlPath.split('/').slice(-2).join('/')}` })) : null,
    renderTypeSelectors(context, urlPath, binding, { requestType, responseType }),
    renderProtoFilesSection(context),
    kinds.response ? renderDecodedSection(t('protobuf.responseSection'), response, responseType, 'response') : null,
    kinds.request ? renderDecodedSection(t('protobuf.requestSection'), request, requestType, 'request') : null,
    kinds.response && response && exchange.response && !exchange.response.bodyTruncated
      ? createElement('div', { class: 'listen-actions' },
        createElement('button', {
          type: 'button', class: 'listen-action-button listen-action-button-primary', 'data-action': 'create-grpc-mock',
          title: t('protobuf.createMockTitle'),
          onclick: () => void openProtobufMockDialog(context, kinds.response!, response, responseType, grpcStatus?.code ?? 0, grpcStatus?.message ?? ''),
        }, createIcon('file-json'), ` ${t('protobuf.createMock')}`))
      : null,
  ];
}

function renderTypeSelectors(
  context: CardContext,
  urlPath: string,
  binding: ProtoTypeBinding,
  effective: { requestType?: string; responseType?: string },
): HTMLElement {
  const typeNames = getUserMessageTypeNames(context.registry);
  const createSelect = (side: 'request' | 'response') => {
    const choice = side === 'request' ? binding.requestType : binding.responseType;
    const automaticType = side === 'request' ? effective.requestType : effective.responseType;
    const select = createElement('select', {
      'data-protobuf-type': side, 'data-protobuf-focus-key': `type-${side}`,
      'aria-label': t(side === 'request' ? 'protobuf.requestTypeLabel' : 'protobuf.responseTypeLabel'),
      onchange: async () => {
        const next = { ...binding, [side === 'request' ? 'requestType' : 'responseType']: select.value || undefined };
        await saveProtoTypeBinding(urlPath, next);
        await context.refreshCard();
      },
    },
    createElement('option', { value: '', selected: !choice },
      !choice && automaticType ? t('protobuf.typeAutomaticWith', { type: automaticType }) : t('protobuf.typeAutomatic')),
    createElement('option', { value: RAW_TYPE_VALUE, selected: choice === RAW_TYPE_VALUE }, t('protobuf.typeRaw')),
    ...typeNames.map((name) => createElement('option', { value: name, selected: choice === name }, name)));
    return createElement('label', { class: 'field protobuf-type-field' },
      t(side === 'request' ? 'protobuf.requestTypeLabel' : 'protobuf.responseTypeLabel'), select);
  };
  return createElement('div', { class: 'protobuf-type-row' },
    context.kinds.request ? createSelect('request') : null,
    context.kinds.response ? createSelect('response') : null,
  );
}

/** Lista dos .proto importados, botão de importar (vários de uma vez) e avisos do registro. */
function renderProtoFilesSection(context: CardContext): HTMLElement {
  const { files, registry } = context;
  const fileInput = createElement('input', {
    type: 'file', accept: '.proto,text/plain', multiple: true, class: 'protobuf-file-input', 'data-protobuf-import-input': '',
    tabindex: '-1', 'aria-hidden': 'true',
    onchange: async () => {
      const chosen = [...(fileInput.files ?? [])];
      fileInput.value = '';
      if (chosen.length) await importProtoFiles(chosen, context);
    },
  });
  const warnings = [
    ...registry.errors.map((error) => `${error.fileName}: ${error.message}`),
    ...registry.missingImports.map((path) => t('protobuf.missingImport', { path })),
  ];
  return createElement('div', { class: 'stack protobuf-files' },
    createElement('div', { class: 'row wrap protobuf-files-row' },
      createElement('button', {
        type: 'button', class: 'btn', 'data-action': 'import-proto', 'data-protobuf-focus-key': 'import',
        onclick: () => fileInput.click(),
      }, createIcon('upload'), ` ${t('protobuf.importProto')}`),
      fileInput,
      createElement('span', { class: 'muted small' },
        files.length ? t('protobuf.protoFilesCount', { count: files.length }) : t('protobuf.noProtoFiles')),
    ),
    files.length
      ? createElement('ul', { class: 'protobuf-file-list', 'aria-label': t('protobuf.protoFilesListLabel') },
        ...files.map((file) => createElement('li', { class: 'protobuf-file-item' },
          createElement('span', { class: 'mono small' }, file.name),
          createElement('button', {
            type: 'button', class: 'icon-button', 'data-action': 'remove-proto', 'data-protobuf-focus-key': `remove-${file.id}`,
            title: t('protobuf.removeProto', { name: file.name }), 'aria-label': t('protobuf.removeProto', { name: file.name }),
            onclick: async () => {
              await updateProtoFiles((current) => current.filter((item) => item.id !== file.id));
              cachedProtoFiles = undefined;
              cachedRegistry = undefined;
              await context.refreshCard();
              document.querySelector<HTMLElement>('[data-protobuf-card] [data-action="import-proto"]')?.focus();
            },
          }, createIcon('x')),
        )))
      : null,
    warnings.length
      ? createElement('div', { class: 'status-warn small protobuf-warnings', role: 'status' }, ...warnings.map((warning) => createElement('div', {}, warning)))
      : null,
  );
}

async function importProtoFiles(chosen: File[], context: CardContext): Promise<void> {
  const loaded: { name: string; content: string }[] = [];
  const rejected: string[] = [];
  for (const file of chosen) {
    if (file.size > PROTO_FILE_SIZE_LIMIT) rejected.push(file.name);
    else loaded.push({ name: file.name, content: await file.text() });
  }
  // Mesmo nome = nova versão do arquivo (substitui).
  await updateProtoFiles((current) => [
    ...current.filter((item) => !loaded.some((file) => file.name === item.name)),
    ...loaded.map((file) => ({ id: crypto.randomUUID(), name: file.name, content: file.content, importedAt: Date.now() })),
  ]);
  cachedProtoFiles = undefined;
  cachedRegistry = undefined;
  await context.refreshCard();
  if (rejected.length) {
    await showAlertDialog({ title: t('protobuf.importProto'), message: t('protobuf.protoTooLarge', { names: rejected.join(', ') }) });
  }
}

function renderDecodedSection(title: string, decoded: DecodedProtobufBody | undefined, typeName: string | undefined, side: string): HTMLElement {
  if (!decoded) {
    return createElement('div', { class: 'stack protobuf-section', 'data-protobuf-section': side },
      createElement('strong', { class: 'small' }, title),
      createElement('div', { class: 'muted small' }, t('protobuf.noBytes')));
  }
  const count = decoded.messages.length;
  return createElement('div', { class: 'stack protobuf-section', 'data-protobuf-section': side },
    createElement('strong', { class: 'small' }, title),
    decoded.isTruncated ? createElement('div', { class: 'status-warn small' }, t('protobuf.truncated')) : null,
    count === 0 ? createElement('div', { class: 'muted small' }, t('protobuf.noMessages')) : null,
    ...decoded.messages.map((message, index) => createElement('div', { class: 'stack protobuf-message' },
      createElement('div', { class: 'protobuf-message-head small muted' },
        createElement('span', {}, count > 1 ? t('protobuf.messageIndex', { index: index + 1, count }) : t('protobuf.message')),
        createElement('span', { class: 'badge', 'data-protobuf-mode': message.mode },
          message.mode === 'typed' && typeName ? typeName : t('protobuf.rawBadge')),
        createElement('span', {}, `${message.byteLength} B`),
      ),
      message.typeError ? createElement('div', { class: 'status-warn small' }, t('protobuf.typeMismatch', { error: message.typeError })) : null,
      message.isCompressed ? createElement('div', { class: 'status-warn small' }, t('protobuf.compressed')) : null,
      message.error && !message.isCompressed ? createElement('div', { class: 'status-error small' }, t('protobuf.decodeError', { error: message.error })) : null,
      message.json !== undefined
        ? createElement('pre', { class: 'code listen-code protobuf-json', 'data-protobuf-json': side }, formatJsonForDisplay(message.json))
        : null,
    )),
    decoded.trailers.length
      ? createElement('details', { class: 'listen-headers' },
        createElement('summary', {}, `${t('protobuf.trailers')} (${decoded.trailers.length})`),
        createElement('pre', { class: 'code listen-code' }, decoded.trailers.map((h) => `${h.name}: ${h.value}`).join('\n')))
      : null,
  );
}

// ───────────────────────────── criar mock ─────────────────────────────

/**
 * Janela do mock: JSON das mensagens (lista), grpc-status e grpc-message. Ao criar, reencoda com o
 * tipo (ou na forma crua) e abre o editor com um mock de resposta com arquivo (bytes em base64).
 */
function openProtobufMockDialog(
  context: CardContext,
  kind: ProtobufBodyKind,
  decoded: DecodedProtobufBody,
  typeName: string | undefined,
  grpcStatus: number,
  grpcMessage: string,
): Promise<void> {
  return runInDialogQueue(() => new Promise<void>((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const titleId = `protobuf-mock-title-${Date.now()}`;
    const errorId = `protobuf-mock-error-${Date.now()}`;
    const messages = decoded.messages.filter((message) => message.json !== undefined).map((message) => message.json);
    const jsonInput = createElement('textarea', {
      class: 'mono protobuf-mock-json', rows: 14, spellcheck: 'false', 'data-protobuf-mock': 'json', 'aria-describedby': errorId,
    });
    jsonInput.value = JSON.stringify(messages, null, 2);
    const statusInput = createElement('input', {
      type: 'number', min: '0', max: '16', step: '1', value: String(grpcStatus), 'data-protobuf-mock': 'status',
    });
    const messageInput = createElement('input', { type: 'text', value: grpcMessage, 'data-protobuf-mock': 'message', autocomplete: 'off' });
    const error = createElement('div', { class: 'small status-error app-dialog-error', id: errorId, role: 'alert' });
    const isGrpc = kind !== 'protobuf';
    const cancelButton = createElement('button', { type: 'button', class: 'btn', 'data-dialog-action': 'cancel' }, t('common.cancel'));
    const confirmButton = createElement('button', { type: 'button', class: 'btn btn-primary', 'data-dialog-action': 'confirm' }, t('protobuf.createMockConfirm'));
    const dialog = createElement('dialog', { class: 'app-dialog app-dialog-primary protobuf-mock-dialog', 'aria-labelledby': titleId, 'data-dialog': 'app' },
      createElement('div', { class: 'app-dialog-card' },
        createElement('h3', { class: 'app-dialog-title', id: titleId }, t('protobuf.createMockDialogTitle')),
        createElement('p', { class: 'app-dialog-message' },
          typeName ? t('protobuf.createMockTyped', { type: typeName }) : t('protobuf.createMockRaw')),
        createElement('label', { class: 'field' }, isGrpc ? t('protobuf.mockMessagesLabel') : t('protobuf.mockMessageLabel'), jsonInput),
        isGrpc ? createElement('div', { class: 'row protobuf-mock-status-row' },
          createElement('label', { class: 'field' }, 'grpc-status', statusInput),
          createElement('label', { class: 'field grow' }, 'grpc-message', messageInput)) : null,
        error,
        createElement('div', { class: 'app-dialog-actions' }, cancelButton, confirmButton),
      ),
    );
    const buildBodyBase64 = (): string | undefined => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonInput.value);
      } catch (parseError) {
        error.textContent = t('protobuf.mockInvalidJson', { error: parseError instanceof Error ? parseError.message : String(parseError) });
        return undefined;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const status = Number(statusInput.value);
      if (isGrpc && (!Number.isInteger(status) || status < 0 || status > 16)) {
        error.textContent = t('protobuf.mockInvalidStatus');
        return undefined;
      }
      try {
        return buildProtobufMockBodyBase64(kind, list, { registry: context.registry, typeName, grpcStatus: status, grpcMessage: messageInput.value.trim() });
      } catch (encodeError) {
        error.textContent = t('protobuf.mockEncodeError', { error: encodeError instanceof Error ? encodeError.message : String(encodeError) });
        return undefined;
      }
    };
    const confirmMock = () => {
      const dataBase64 = buildBodyBase64();
      if (dataBase64 === undefined) {
        jsonInput.setAttribute('aria-invalid', 'true');
        jsonInput.focus();
        return;
      }
      const { exchange, bodies } = context;
      const partial = buildRulePartialFromExchange(exchange, bodies, { mode: 'mock', scope: context.options.getScopeForNewRule() });
      const contentType = exchange.response?.mimeType || 'application/grpc-web+proto';
      const methodName = getProtobufUrlPath(exchange.request.url).split('/').filter(Boolean).pop() || 'message';
      partial.response = {
        ...partial.response!,
        status: 200,
        // Os trailers vão no body: headers grpc-* da gravação brigariam com o status escolhido.
        headers: (partial.response?.headers ?? []).filter((header) => !/^grpc-(status|message)$/i.test(header.name)),
        body: { type: 'file', name: `${methodName}.${isGrpc ? 'grpc' : 'pb'}`, mimeType: contentType, dataBase64 },
      };
      dialog.close();
      context.options.onCreateRule(partial);
    };
    jsonInput.addEventListener('input', () => {
      error.textContent = '';
      jsonInput.removeAttribute('aria-invalid');
    });
    cancelButton.addEventListener('click', () => dialog.close());
    confirmButton.addEventListener('click', confirmMock);
    dialog.addEventListener('keydown', (event) => {
      event.stopPropagation();
      // Ctrl+Enter cria (Enter sozinho quebra linha no JSON).
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        confirmMock();
      }
    });
    dialog.addEventListener('keyup', (event) => event.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve();
    });
    document.body.append(dialog);
    dialog.showModal();
    jsonInput.focus();
    // O foco não deve rolar o JSON até o fim: começa no topo, na primeira mensagem.
    jsonInput.setSelectionRange(0, 0);
    jsonInput.scrollTop = 0;
  }));
}
