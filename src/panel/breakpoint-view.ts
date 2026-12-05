/**
 * Aba "Pausas" do painel: requisições paradas por breakpoint (motor CDP) esperando o usuário
 * editar e continuar, como no Charles/Proxyman. A lista vem do service worker por mensagem
 * (fica só na memória dele); a faixa do topo e o contador da aba avisam quando há pausas.
 */
import {
  createBreakpointEditDraft,
  getBreakpointRequestEditErrors,
  getBreakpointResponseEditErrors,
  getBreakpointSecondsLeft,
} from '../shared/breakpoint-edit';
import { createElement, getElementById, showToast, truncateText } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { BreakpointDecision, BreakpointPause, RuntimeMessage } from '../shared/types';
import { renderNameValueListEditor } from './list-editors';
import { HTTP_METHODS } from './http-request-editor';
import { createPaneResizer } from './pane-resizer';

type BreakpointEditDraft = ReturnType<typeof createBreakpointEditDraft>;

let pauses: BreakpointPause[] = [];
let selectedPauseId: string | undefined;
/** Edição em andamento de cada pausa (sobrevive à chegada de pausas novas). */
const editDrafts = new Map<string, BreakpointEditDraft>();
/** Pausa cujo editor está desenhado: o editor só é refeito quando ela muda (não perde o foco). */
let renderedEditorPauseId: string | undefined;
let isPausesViewVisible = false;
let showPausesView: () => void = () => undefined;
/** Avisa o painel quantas requisições estão pausadas (barra de status). */
let onPauseCountChanged: (count: number) => void = () => undefined;

function getSelectedPause(): BreakpointPause | undefined {
  return pauses.find((pause) => pause.id === selectedPauseId);
}

function getEditDraft(pause: BreakpointPause): BreakpointEditDraft {
  let draft = editDrafts.get(pause.id);
  if (!draft) {
    draft = createBreakpointEditDraft(pause);
    editDrafts.set(pause.id, draft);
  }
  return draft;
}

function setPauses(next: BreakpointPause[]): void {
  pauses = Array.isArray(next) ? next : [];
  const ids = new Set(pauses.map((pause) => pause.id));
  for (const id of [...editDrafts.keys()]) if (!ids.has(id)) editDrafts.delete(id);
  if (!selectedPauseId || !ids.has(selectedPauseId)) selectedPauseId = pauses[0]?.id;
  redrawBreakpointView({ isEditorKept: true });
}

function formatSecondsLeft(pause: BreakpointPause): string {
  return t('breakpoint.secondsLeft', { seconds: getBreakpointSecondsLeft(pause) });
}

/** Atualiza só os contadores "segue em N s" (sem redesenhar os campos). */
function updateCountdowns(): void {
  document.querySelectorAll<HTMLElement>('[data-breakpoint-expires]').forEach((element) => {
    element.textContent = t('breakpoint.secondsLeft', {
      seconds: getBreakpointSecondsLeft({ expiresAt: Number(element.dataset.breakpointExpires) }),
    });
  });
}

function renderCountdown(pause: BreakpointPause): HTMLElement {
  return createElement('span', { class: 'breakpoint-countdown', 'data-breakpoint-expires': pause.expiresAt }, formatSecondsLeft(pause));
}

function renderStageBadge(pause: BreakpointPause): HTMLElement {
  return createElement('span', { class: `badge breakpoint-stage breakpoint-stage-${pause.stage}` },
    pause.stage === 'request' ? t('breakpoint.stageRequest') : t('breakpoint.stageResponse'));
}

// ───────────────────────────── aba, faixa e lista ─────────────────────────────

function renderTabButton(): void {
  const button = document.querySelector<HTMLButtonElement>('.app-rail .rail-item[data-view="pauses"]');
  if (!button) return;
  // Sem pausas a aba some (a não ser que seja a aberta agora).
  button.classList.toggle('hidden', pauses.length === 0 && !isPausesViewVisible);
  if (pauses.length > 0) {
    button.dataset.count = String(pauses.length);
    button.title = t('breakpoint.tabCountTitle', { count: pauses.length });
  } else {
    delete button.dataset.count;
    button.title = t('tab.pauses');
  }
  onPauseCountChanged(pauses.length);
}

function renderBanner(): void {
  const banner = getElementById('breakpoint-banner');
  if (pauses.length === 0 || isPausesViewVisible) {
    banner.classList.add('hidden');
    banner.replaceChildren();
    return;
  }
  banner.replaceChildren(
    createIcon('pause', { size: 14 }),
    createElement('span', { class: 'breakpoint-banner-text' },
      pauses.length === 1 ? t('breakpoint.bannerOne') : t('breakpoint.bannerMany', { count: pauses.length })),
    createElement('button', { type: 'button', class: 'btn breakpoint-banner-open', onclick: () => showPausesView() }, t('breakpoint.bannerOpen')),
  );
  banner.classList.remove('hidden');
}

function renderPauseList(): HTMLElement {
  if (pauses.length === 0) {
    return createElement('div', { class: 'empty breakpoint-empty' },
      createElement('div', {}, t('breakpoint.empty')),
      createElement('div', { class: 'help' }, t('breakpoint.emptyHelp')),
    );
  }
  return createElement('div', { class: 'breakpoint-list' },
    ...pauses.map((pause) => createElement('button', {
      type: 'button',
      class: `breakpoint-item ${pause.id === selectedPauseId ? 'selected' : ''}`,
      'data-pause-id': pause.id,
      onclick: () => {
        selectedPauseId = pause.id;
        redrawBreakpointView();
      },
    },
      createElement('div', { class: 'breakpoint-item-head' },
        renderStageBadge(pause),
        createElement('span', { class: `mono breakpoint-method method-${pause.request.method.toLowerCase()}` }, pause.request.method),
        pause.response ? createElement('span', { class: 'mono breakpoint-status' }, String(pause.response.status)) : null,
        createElement('span', { class: 'grow' }),
        renderCountdown(pause),
      ),
      createElement('div', { class: 'mono breakpoint-url', title: pause.request.url }, truncateText(pause.request.url, 90)),
      createElement('div', { class: 'help' }, t('breakpoint.itemRule', { rule: pause.ruleName, tab: pause.tabId })),
    )),
  );
}

// ───────────────────────────── editor da pausa ─────────────────────────────

async function sendBreakpointDecision(pause: BreakpointPause, decision: BreakpointDecision): Promise<void> {
  const message: RuntimeMessage = { type: 'resolveBreakpointPause', pauseId: pause.id, decision };
  const reply = await chrome.runtime.sendMessage(message).catch(() => undefined) as { ok?: boolean } | undefined;
  if (!reply?.ok) showToast(t('breakpoint.lost'), 'error');
  // O service worker manda a lista nova; tira já daqui para o clique ter resposta imediata.
  setPauses(pauses.filter((p) => p.id !== pause.id));
}

function renderFieldLabel(text: string): HTMLElement {
  return createElement('span', { class: 'editor-label' }, text);
}

function renderHeadersSection(headers: BreakpointEditDraft['request']['headers'], scrollKey: string, redrawEditor: () => void): HTMLElement {
  return createElement('div', { class: 'stack editor-subsection' },
    renderFieldLabel(t('breakpoint.headers')),
    renderNameValueListEditor(headers, scrollKey, {
      add: t('breakpoint.addHeader'), namePlaceholder: t('breakpoint.headerName'),
      valuePlaceholder: t('breakpoint.headerValue'), remove: t('breakpoint.removeHeader'),
    }, { onStructureChanged: redrawEditor, onValueChanged: () => undefined }),
  );
}

function renderRequestEditor(draft: BreakpointEditDraft, redrawEditor: () => void): HTMLElement {
  const request = draft.request;
  const methods = HTTP_METHODS.includes(request.method) ? HTTP_METHODS : [request.method, ...HTTP_METHODS];
  return createElement('div', { class: 'stack' },
    createElement('div', { class: 'pm-bar' },
      createElement('select', {
        class: `pm-method method-${request.method.toLowerCase()}`, 'data-breakpoint-field': 'method',
        onchange: (e: Event) => { request.method = (e.target as HTMLSelectElement).value; redrawEditor(); },
      }, ...methods.map((m) => createElement('option', { value: m, selected: m === request.method }, m))),
      createElement('input', {
        type: 'text', class: 'pm-url mono', value: request.url, spellcheck: 'false', 'data-breakpoint-field': 'url',
        oninput: (e: Event) => { request.url = (e.target as HTMLInputElement).value; },
      }),
    ),
    renderHeadersSection(request.headers, 'breakpoint-request-headers', redrawEditor),
    createElement('div', { class: 'stack editor-subsection' },
      renderFieldLabel('Body'),
      createElement('textarea', {
        rows: 8, spellcheck: 'false', 'data-breakpoint-field': 'body', placeholder: t('breakpoint.requestBodyPlaceholder'),
        oninput: (e: Event) => { request.body = (e.target as HTMLTextAreaElement).value; },
      }, request.body ?? ''),
    ),
  );
}

function renderResponseEditor(pause: BreakpointPause, draft: BreakpointEditDraft, redrawEditor: () => void): HTMLElement {
  const response = draft.response!;
  return createElement('div', { class: 'stack' },
    createElement('div', { class: 'pm-bar breakpoint-request-line' },
      createElement('span', { class: `mono breakpoint-method method-${pause.request.method.toLowerCase()}` }, pause.request.method),
      createElement('span', { class: 'mono breakpoint-url', title: pause.request.url }, pause.request.url),
    ),
    createElement('label', { class: 'field breakpoint-status-field' },
      t('breakpoint.status'),
      createElement('input', {
        type: 'number', class: 'mono', min: 100, max: 599, value: response.status, 'data-breakpoint-field': 'status',
        oninput: (e: Event) => { response.status = Number((e.target as HTMLInputElement).value); },
      }),
    ),
    renderHeadersSection(response.headers, 'breakpoint-response-headers', redrawEditor),
    createElement('div', { class: 'stack editor-subsection' },
      renderFieldLabel('Body'),
      response.isBodyEditable
        ? createElement('textarea', {
            rows: 12, spellcheck: 'false', 'data-breakpoint-field': 'body',
            oninput: (e: Event) => { response.body = (e.target as HTMLTextAreaElement).value; },
          }, response.body)
        : createElement('div', { class: 'help' }, t('breakpoint.bodyNotEditable')),
    ),
  );
}

function renderPauseEditor(pause: BreakpointPause): HTMLElement {
  const draft = getEditDraft(pause);
  const redrawEditor = () => {
    renderedEditorPauseId = undefined;
    redrawBreakpointView();
  };
  const continueWithEdits = () => {
    const errors = pause.stage === 'request'
      ? getBreakpointRequestEditErrors(draft.request)
      : getBreakpointResponseEditErrors(draft.response!);
    if (errors.length) {
      showToast(errors.join(' · '), 'error');
      return;
    }
    void sendBreakpointDecision(pause, pause.stage === 'request'
      ? { action: 'editRequest', request: draft.request }
      : { action: 'editResponse', response: draft.response! });
  };

  return createElement('div', { class: 'card stack breakpoint-editor', 'data-pause-id': pause.id },
    createElement('div', { class: 'editor-card-head breakpoint-editor-head' },
      renderStageBadge(pause),
      createElement('h3', {}, pause.stage === 'request' ? t('breakpoint.editRequestTitle') : t('breakpoint.editResponseTitle')),
      createElement('span', { class: 'grow' }),
      renderCountdown(pause),
    ),
    createElement('div', { class: 'help' },
      t('breakpoint.pauseHelp', { rule: pause.ruleName, tab: pause.tabId })),
    pause.stage === 'request' ? renderRequestEditor(draft, redrawEditor) : renderResponseEditor(pause, draft, redrawEditor),
    createElement('div', { class: 'row breakpoint-actions' },
      createElement('button', { type: 'button', class: 'btn btn-primary', 'data-breakpoint-action': 'edit', onclick: continueWithEdits },
        createIcon('send'), ` ${t('breakpoint.continueWithEdits')}`),
      createElement('button', {
        type: 'button', class: 'btn', 'data-breakpoint-action': 'continue',
        onclick: () => void sendBreakpointDecision(pause, { action: 'continue' }),
      }, createIcon('check'), ` ${t('breakpoint.continueUnchanged')}`),
      createElement('span', { class: 'grow' }),
      createElement('button', {
        type: 'button', class: 'btn btn-danger', 'data-breakpoint-action': 'abort',
        onclick: () => void sendBreakpointDecision(pause, { action: 'abort' }),
      }, createIcon('x'), ` ${t('breakpoint.abort')}`),
    ),
  );
}

function renderPausesView(isEditorKept: boolean): void {
  const view = getElementById('pauses-view');
  let list = view.querySelector<HTMLElement>('.breakpoint-list-column');
  let editor = view.querySelector<HTMLElement>('.breakpoint-editor-column');
  if (!list || !editor) {
    list = createElement('div', { class: 'breakpoint-list-column' });
    editor = createElement('div', { class: 'breakpoint-editor-column' });
    const listColumn = list;
    // O divisor fica no layout (não na coluna, que é redesenhada) e o CSS o põe na borda da lista.
    const layout = createElement('div', { class: 'breakpoint-layout' }, list, editor);
    layout.append(createPaneResizer({
      paneId: 'pausesList', container: layout, getPane: () => listColumn, cssVariable: '--pauses-list-width', edge: 'end',
      labelKey: 'paneResizer.pauses',
    }));
    view.replaceChildren(
      createElement('div', { class: 'breakpoint-head' },
        createElement('h2', {}, t('breakpoint.viewTitle')),
        createElement('p', { class: 'log-subtitle' }, t('breakpoint.viewSubtitle')),
      ),
      layout,
    );
    renderedEditorPauseId = undefined;
  }
  list.replaceChildren(renderPauseList());
  const pause = getSelectedPause();
  if (!pause) {
    editor.replaceChildren();
    renderedEditorPauseId = undefined;
    return;
  }
  // Pausa nova chegando não redesenha o editor aberto (o usuário pode estar digitando).
  if (isEditorKept && renderedEditorPauseId === pause.id) return;
  editor.replaceChildren(renderPauseEditor(pause));
  renderedEditorPauseId = pause.id;
}

/** Redesenha aba, faixa e a área de pausas (também ao trocar o idioma). */
export function redrawBreakpointView({ isEditorKept = false }: { isEditorKept?: boolean } = {}): void {
  renderTabButton();
  renderBanner();
  renderPausesView(isEditorKept);
}

/** O painel trocou de aba: a faixa some com a aba Pausas aberta. */
export function setBreakpointViewVisible(isVisible: boolean): void {
  isPausesViewVisible = isVisible;
  renderTabButton();
  renderBanner();
}

export async function initBreakpointView(options: {
  showPausesView: () => void;
  onPauseCountChanged?: (count: number) => void;
}): Promise<void> {
  showPausesView = options.showPausesView;
  if (options.onPauseCountChanged) onPauseCountChanged = options.onPauseCountChanged;
  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message.type === 'breakpointPausesChanged') setPauses(message.pauses);
  });
  setInterval(updateCountdowns, 1000);
  const request: RuntimeMessage = { type: 'getBreakpointPauses' };
  const initial = await chrome.runtime.sendMessage(request).catch(() => []) as BreakpointPause[];
  setPauses(initial);
}
