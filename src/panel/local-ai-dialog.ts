/**
 * Janela da IA local (Gemini Nano) usada por "Explicar esta falha" (Escuta) e "Resumir sessão"
 * (Sessões). A disponibilidade e o "como habilitar" são os mesmos do "Gerar mock com IA"
 * (src/shared/ai-mock.ts): sem a IA, a janela explica o motivo e como habilitar; com o modelo por
 * baixar, o botão da ação inicia o download (precisa de um clique) e mostra o progresso; com o
 * modelo pronto, a ação começa sozinha ao abrir.
 */
import { type AiMockAvailability, type LanguageModelApi, getAiMockAvailability, getLanguageModelApi } from '../shared/ai-mock';
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import type { LocalAiPromptOptions } from '../shared/local-ai';

const STATUS_KEYS: Record<AiMockAvailability, TranslationKey> = {
  unsupported: 'aiMock.statusUnsupported',
  unavailable: 'aiMock.statusUnavailable',
  downloadable: 'localAi.statusDownloadable',
  downloading: 'aiMock.statusDownloading',
  available: 'aiMock.statusAvailable',
};

export interface LocalAiDialogOptions<T> {
  /** Usado no id e na classe (`data-dialog`), ex.: 'explain-failure'. */
  id: string;
  titleKey: TranslationKey;
  /** O que vai ao modelo, em uma frase (mostrado acima do botão). */
  descriptionText: string;
  actionLabelKey: TranslationKey;
  workingKey: TranslationKey;
  runPrompt: (api: LanguageModelApi, options: LocalAiPromptOptions) => Promise<T>;
  /** Monta o resultado; `close` fecha a janela (o foco volta para quem a abriu). */
  renderResult: (result: T, close: () => void) => HTMLElement[];
}

/** Abre a janela na fila das janelas próprias. Resolve ao fechar. */
export function openLocalAiDialog<T>(options: LocalAiDialogOptions<T>): Promise<void> {
  return runInDialogQueue(() => new Promise<void>((resolve) => renderLocalAiDialog(options, resolve)));
}

function renderLocalAiDialog<T>(options: LocalAiDialogOptions<T>, onClosed: () => void): void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const api = getLanguageModelApi();
  const titleId = `local-ai-title-${options.id}`;
  const privacyId = `local-ai-privacy-${options.id}`;
  let availability: AiMockAvailability | undefined;
  let abortController: AbortController | undefined;
  let hasResult = false;

  const dialog = createElement('dialog', {
    class: 'local-ai-dialog', 'aria-labelledby': titleId, 'aria-describedby': privacyId, 'data-dialog': options.id,
  });
  const status = createElement('div', { class: 'local-ai-status small', role: 'status', 'aria-live': 'polite' });
  const howToDetails = createElement('details', { class: 'local-ai-howto-details' },
    createElement('summary', { class: 'small' }, t('aiMock.howToTitle')),
    createElement('ul', { class: 'help local-ai-howto' },
      createElement('li', {}, t('aiMock.howToChrome')),
      createElement('li', {}, t('aiMock.howToFlags')),
      createElement('li', {}, t('aiMock.howToCheck')),
      createElement('li', {}, t('aiMock.howToHardware')),
      createElement('li', {}, t('aiMock.howToBrave')),
    ));
  const progress = createElement('progress', { class: 'local-ai-progress', max: 1, value: 0, 'aria-label': t('aiMock.downloadProgress') });
  progress.hidden = true;
  const error = createElement('div', { class: 'small status-error local-ai-error', role: 'alert' });
  const resultArea = createElement('div', { class: 'stack local-ai-result', tabindex: -1, 'aria-label': t('localAi.resultLabel') });
  resultArea.hidden = true;
  const actionButton = createElement('button', { type: 'button', class: 'btn btn-primary local-ai-run' },
    createIcon('sparkles', { size: 14 }), ` ${t(options.actionLabelKey)}`);
  const closeButton = createElement('button', { type: 'button', class: 'btn local-ai-close' }, t('aiMock.close'));

  const setStatus = (state: AiMockAvailability | 'checking' | 'working' | 'done' | 'error', text: string) => {
    status.dataset.state = state;
    status.textContent = text;
    status.className = `local-ai-status small ${state === 'available' || state === 'done' ? 'status-ok'
      : state === 'unsupported' || state === 'unavailable' || state === 'error' ? 'status-warn' : 'muted'}`;
  };

  const updateButtons = () => {
    const isReady = availability === 'available' || availability === 'downloadable' || availability === 'downloading';
    actionButton.disabled = !isReady || !!abortController;
    actionButton.className = `btn local-ai-run${hasResult ? '' : ' btn-primary'}`;
    actionButton.lastChild!.textContent = ` ${hasResult ? t('localAi.runAgain') : t(options.actionLabelKey)}`;
  };

  const runAction = async () => {
    if (!api || actionButton.disabled) return;
    error.textContent = '';
    abortController = new AbortController();
    const { signal } = abortController;
    updateButtons();
    if (availability !== 'available') {
      progress.hidden = false;
      progress.removeAttribute('value');
      setStatus('downloading', t('aiMock.statusDownloading'));
    } else {
      setStatus('working', t(options.workingKey));
    }
    try {
      const result = await options.runPrompt(api, {
        signal,
        onDownloadProgress: (loaded) => {
          progress.hidden = false;
          progress.value = loaded;
          setStatus('downloading', t('aiMock.statusDownloadingPercent', { percent: Math.round(loaded * 100) }));
          if (loaded >= 1) setStatus('working', t(options.workingKey));
        },
      });
      if (signal.aborted) return;
      availability = 'available';
      progress.hidden = true;
      hasResult = true;
      setStatus('done', t('localAi.statusDone'));
      resultArea.replaceChildren(...options.renderResult(result, () => dialog.close()));
      resultArea.hidden = false;
      resultArea.focus();
    } catch (failure) {
      if (signal.aborted) return;
      progress.hidden = true;
      setStatus('error', t('aiMock.statusFailed'));
      error.textContent = t('aiMock.generateError', { error: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      if (abortController?.signal === signal) abortController = undefined;
      if (dialog.open) updateButtons();
    }
  };

  actionButton.addEventListener('click', () => void runAction());
  closeButton.addEventListener('click', () => dialog.close());
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  dialog.addEventListener('keyup', (e) => e.stopPropagation());
  dialog.addEventListener('close', () => {
    abortController?.abort();
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    onClosed();
  }, { once: true });

  dialog.append(createElement('div', { class: 'stack local-ai-card' },
    createElement('div', { class: 'row local-ai-head' },
      createElement('h3', { class: 'grow', id: titleId }, createIcon('sparkles', { size: 16, tone: 'outgoing' }), ` ${t(options.titleKey)}`),
      createElement('button', { class: 'icon-button', type: 'button', title: t('aiMock.close'), 'aria-label': t('aiMock.close'), onclick: () => dialog.close() },
        createIcon('x', { size: 16 })),
    ),
    createElement('div', { class: 'local-ai-privacy small', id: privacyId }, createIcon('shield-check', { size: 14, tone: 'guard' }), ` ${t('localAi.privacy')}`),
    createElement('p', { class: 'help local-ai-description' }, options.descriptionText),
    status,
    progress,
    howToDetails,
    error,
    resultArea,
    createElement('div', { class: 'row wrap local-ai-actions' }, actionButton, closeButton),
  ));
  document.body.append(dialog);
  dialog.showModal();
  closeButton.focus();
  updateButtons();
  setStatus('checking', t('aiMock.statusChecking'));
  void getAiMockAvailability(api).then((result) => {
    if (!dialog.open) return;
    availability = result;
    setStatus(result, t(STATUS_KEYS[result]));
    howToDetails.open = result === 'unsupported' || result === 'unavailable';
    updateButtons();
    if (result === 'available') void runAction();
    else if (result !== 'unsupported' && result !== 'unavailable') actionButton.focus();
  });
}

/** Botão com o selo "IA local" (abre a janela). */
export function createLocalAiButton(attributes: { class: string; id?: string; labelKey: TranslationKey; titleKey: TranslationKey; onClick: () => void }): HTMLButtonElement {
  return createElement('button', {
    type: 'button', class: `${attributes.class} local-ai-open`, ...(attributes.id ? { id: attributes.id } : {}), 'aria-haspopup': 'dialog',
    title: t(attributes.titleKey), onclick: attributes.onClick,
  }, createIcon('sparkles', { size: 13, tone: 'outgoing' }), ` ${t(attributes.labelKey)}`);
}
