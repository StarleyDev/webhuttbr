/**
 * Modo "Stream" do editor: WebSocket ou SSE (EventSource). No mock, a lista de mensagens com
 * atraso e conteúdo; no modify, a ação sobre cada mensagem recebida do servidor.
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { createEmptyStreamMock, STREAM_MESSAGES_MAX } from '../shared/stream-mock';
import type { Rule, StreamMessage, StreamMock } from '../shared/types';
import { renderBodyActionEditor } from './body-action-editor';

export interface StreamEditorCallbacks {
  commitDraftChange: () => void;
  onValueChanged: () => void;
}

function renderStreamSegmented<T extends string>(
  options: Array<{ value: T; label: string }>,
  current: T,
  onSelect: (value: T) => void,
): HTMLElement {
  return createElement('div', {
    class: 'segmented segmented-fill',
    style: `grid-template-columns: repeat(${options.length}, minmax(0, 1fr))`,
  }, ...options.map((option) =>
    createElement('button', {
      type: 'button',
      class: option.value === current ? 'active' : '',
      'aria-pressed': String(option.value === current),
      onclick: () => onSelect(option.value),
    }, option.label)));
}

function renderMessage(stream: StreamMock, message: StreamMessage, index: number, callbacks: StreamEditorCallbacks): HTMLElement {
  const { messages } = stream;
  const { commitDraftChange, onValueChanged } = callbacks;
  const moveMessage = (offset: number) => {
    const other = index + offset;
    [messages[other], messages[index]] = [messages[index], messages[other]];
    commitDraftChange();
  };
  return createElement('div', { class: 'stream-message stack' },
    createElement('div', { class: 'row stream-message-head' },
      createElement('strong', { class: 'stream-message-number mono' }, `#${index + 1}`),
      createElement('label', { class: 'stream-message-field' },
        createElement('span', { class: 'muted small' }, t('stream.messageDelay')),
        createElement('input', {
          type: 'number', class: 'mono stream-message-delay', min: 0, max: 120000, value: message.delayMs,
          title: t('stream.messageDelayTitle'),
          oninput: (e: Event) => { message.delayMs = Number((e.target as HTMLInputElement).value) || 0; onValueChanged(); },
        }),
      ),
      stream.protocol === 'sse'
        ? createElement('label', { class: 'stream-message-field grow' },
            createElement('span', { class: 'muted small' }, t('stream.messageEvent')),
            createElement('input', {
              type: 'text', class: 'mono stream-message-event', value: message.event ?? '', placeholder: 'message',
              oninput: (e: Event) => {
                const value = (e.target as HTMLInputElement).value;
                if (value.trim()) message.event = value;
                else delete message.event;
                onValueChanged();
              },
            }),
          )
        : createElement('div', { class: 'grow' }),
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('stream.moveUp'), disabled: index === 0, onclick: () => moveMessage(-1),
      }, createIcon('chevron-up')),
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('stream.moveDown'), disabled: index === messages.length - 1, onclick: () => moveMessage(1),
      }, createIcon('chevron-down')),
      createElement('button', {
        type: 'button', class: 'btn btn-icon btn-danger', title: t('stream.removeMessage'),
        onclick: () => { messages.splice(index, 1); commitDraftChange(); },
      }, createIcon('x')),
    ),
    createElement('textarea', {
      class: 'mono stream-message-data', rows: 3, spellcheck: 'false', placeholder: t('stream.messageDataPlaceholder'), value: message.data,
      oninput: (e: Event) => { message.data = (e.target as HTMLTextAreaElement).value; onValueChanged(); },
    }),
  );
}

function renderMockMessages(stream: StreamMock, callbacks: StreamEditorCallbacks): HTMLElement {
  const addMessage = () => {
    // A nova mensagem repete o atraso da anterior (ritmo constante é o caso comum).
    const last = stream.messages[stream.messages.length - 1];
    stream.messages.push({ delayMs: last?.delayMs ?? 1000, data: '', ...(last?.event ? { event: last.event } : {}) });
    callbacks.commitDraftChange();
  };
  return createElement('div', { class: 'stack editor-subsection' },
    createElement('span', { class: 'editor-label' }, t('stream.messagesTitle')),
    createElement('div', { class: 'help' }, t(stream.protocol === 'sse' ? 'stream.messagesHelpSse' : 'stream.messagesHelpWebSocket')),
    ...stream.messages.map((message, index) => renderMessage(stream, message, index, callbacks)),
    stream.messages.length === 0 ? createElement('div', { class: 'muted small' }, t('stream.noMessages')) : null,
    createElement('button', {
      type: 'button', class: 'btn kv-add-button stream-add-message', onclick: addMessage, disabled: stream.messages.length >= STREAM_MESSAGES_MAX,
    }, createIcon('plus'), ` ${t('stream.addMessage')}`),
    createElement('div', { class: 'row wrap stream-options' },
      createElement('label', { class: 'check small' },
        createElement('input', {
          type: 'checkbox', class: 'stream-loop', checked: stream.loop,
          onchange: (e: Event) => { stream.loop = (e.target as HTMLInputElement).checked; callbacks.commitDraftChange(); },
        }),
        t('stream.loop')),
      createElement('label', { class: 'check small', title: stream.loop ? t('stream.closeAfterLoopHint') : '' },
        createElement('input', {
          type: 'checkbox', class: 'stream-close-after', checked: !!stream.closeAfter, disabled: stream.loop,
          onchange: (e: Event) => {
            if ((e.target as HTMLInputElement).checked) stream.closeAfter = true;
            else delete stream.closeAfter;
            callbacks.onValueChanged();
          },
        }),
        t(stream.protocol === 'sse' ? 'stream.closeAfterSse' : 'stream.closeAfter')),
    ),
  );
}

function renderIncomingAction(stream: StreamMock, callbacks: StreamEditorCallbacks): HTMLElement {
  return createElement('div', { class: 'stack editor-subsection' },
    createElement('span', { class: 'editor-label' }, t('stream.incomingTitle')),
    createElement('div', { class: 'help' }, t('stream.incomingHelp')),
    renderBodyActionEditor({
      action: stream.incoming ?? { type: 'none' },
      noneLabel: t('editor.bodyKeep'),
      setAction: (action) => {
        if (action.type === 'none') delete stream.incoming;
        else stream.incoming = action;
      },
      scrollKey: 'stream-incoming-json-patch',
      onStructureChanged: callbacks.commitDraftChange,
      onValueChanged: callbacks.onValueChanged,
    }),
  );
}

/** Corpo do card de resposta no modo Stream. */
export function renderStreamEditor(draft: Rule, callbacks: StreamEditorCallbacks): HTMLElement {
  draft.stream ??= createEmptyStreamMock();
  const stream = draft.stream;
  return createElement('div', { class: 'stack editor-card-body stream-editor' },
    draft.engine === 'cdp'
      ? createElement('div', { class: 'status-warn small stream-cdp-warning' }, createIcon('warning'), ` ${t('stream.cdpWarning')}`)
      : null,
    createElement('div', { class: 'grid-2 editor-field-grid' },
      createElement('div', { class: 'field' },
        createElement('span', {}, t('stream.protocol')),
        renderStreamSegmented<StreamMock['protocol']>(
          [{ value: 'websocket', label: 'WebSocket' }, { value: 'sse', label: t('stream.protocolSse') }],
          stream.protocol,
          (protocol) => { stream.protocol = protocol; callbacks.commitDraftChange(); },
        ),
      ),
      createElement('div', { class: 'field' },
        createElement('span', {}, t('stream.behavior')),
        renderStreamSegmented<StreamMock['behavior']>(
          [{ value: 'mock', label: t('stream.behaviorMock') }, { value: 'modify', label: t('stream.behaviorModify') }],
          stream.behavior,
          (behavior) => { stream.behavior = behavior; callbacks.commitDraftChange(); },
        ),
      ),
    ),
    createElement('span', { class: 'help' }, t(stream.behavior === 'mock' ? 'stream.behaviorMockHelp' : 'stream.behaviorModifyHelp')),
    stream.behavior === 'mock' ? renderMockMessages(stream, callbacks) : renderIncomingAction(stream, callbacks),
  );
}
