/**
 * Janela "Gerar com IA": o usuário descreve a resposta e a IA embutida do Chrome (Gemini Nano)
 * monta o JSON, mostrado em prévia antes de ir para o body. Lógica em src/shared/ai-mock.ts.
 *
 * Sem a IA (Brave, Chrome antigo, máquina sem requisito) a janela explica o motivo e como habilitar;
 * o botão Gerar fica desligado. Com o modelo por baixar, o clique em Gerar inicia o download e mostra
 * o progresso.
 */
import {
  AI_MOCK_DESCRIPTION_MAX_CHARS, type AiMockAvailability, generateAiMockText, getAiMockAvailability, getLanguageModelApi,
  parseAiMockResponse, replaceBrazilianFieldsWithVariables,
} from '../shared/ai-mock';
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';

export interface AiMockDialogOptions {
  /** Recebe o JSON aceito (formatado). `usesTemplates`: o texto tem variáveis {{…}}. */
  onAccepted: (text: string, usesTemplates: boolean) => void;
}

/** Descrição digitada, guardada entre aberturas da janela (só na memória do painel). */
let lastDescription = '';
/** Trocar documentos/contatos por variáveis ({{cpf}}…), lembrado entre aberturas. */
let isBrazilianReplacementOn = true;

const STATUS_KEYS: Record<AiMockAvailability, TranslationKey> = {
  unsupported: 'aiMock.statusUnsupported',
  unavailable: 'aiMock.statusUnavailable',
  downloadable: 'aiMock.statusDownloadable',
  downloading: 'aiMock.statusDownloading',
  available: 'aiMock.statusAvailable',
};

/** Botão "Gerar com IA" para o editor do body; abre a janela. */
export function renderAiMockButton(options: AiMockDialogOptions): HTMLElement {
  return createElement('button', {
    type: 'button', class: 'btn ai-mock-open', 'aria-haspopup': 'dialog', title: t('aiMock.openTitle'),
    onclick: () => void openAiMockDialog(options),
  }, createIcon('wand', { size: 14 }), ` ${t('aiMock.open')}`);
}

/** Abre a janela na fila das janelas próprias. Resolve ao fechar. */
export function openAiMockDialog(options: AiMockDialogOptions): Promise<void> {
  return runInDialogQueue(() => new Promise<void>((resolve) => renderAiMockDialog(options, resolve)));
}

function renderAiMockDialog(options: AiMockDialogOptions, onClosed: () => void): void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const api = getLanguageModelApi();
  let availability: AiMockAvailability | undefined;
  let generated: { text: string; usesTemplates: boolean; replacedCount: number } | undefined;
  let rawValue: unknown;
  let abortController: AbortController | undefined;

  const dialog = createElement('dialog', {
    class: 'ai-mock-dialog', 'aria-labelledby': 'ai-mock-title', 'aria-describedby': 'ai-mock-privacy', 'data-dialog': 'ai-mock',
  });
  const status = createElement('div', { class: 'ai-mock-status small', role: 'status', 'aria-live': 'polite' });
  const howTo = createElement('ul', { class: 'help ai-mock-howto' },
    createElement('li', {}, t('aiMock.howToChrome')),
    createElement('li', {}, t('aiMock.howToFlags')),
    createElement('li', {}, t('aiMock.howToCheck')),
    createElement('li', {}, t('aiMock.howToHardware')),
    createElement('li', {}, t('aiMock.howToBrave')),
  );
  const howToDetails = createElement('details', { class: 'ai-mock-howto-details' },
    createElement('summary', { class: 'small' }, t('aiMock.howToTitle')), howTo);
  const progress = createElement('progress', { class: 'ai-mock-progress', max: 1, value: 0, 'aria-label': t('aiMock.downloadProgress') });
  progress.hidden = true;

  const descriptionInput = createElement('textarea', {
    id: 'ai-mock-description', class: 'ai-mock-description', rows: 3, maxlength: AI_MOCK_DESCRIPTION_MAX_CHARS,
    placeholder: t('aiMock.descriptionPlaceholder'), spellcheck: 'true',
  });
  descriptionInput.value = lastDescription;
  descriptionInput.addEventListener('input', () => {
    lastDescription = descriptionInput.value;
    updateButtons();
  });
  // Ctrl/Cmd+Enter gera (Enter sozinho quebra linha na descrição).
  descriptionInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      generateButton.click();
    }
  });

  const replaceCheckbox = createElement('input', { type: 'checkbox', class: 'ai-mock-replace-br', checked: isBrazilianReplacementOn });
  replaceCheckbox.addEventListener('change', () => {
    isBrazilianReplacementOn = replaceCheckbox.checked;
    if (rawValue !== undefined) showPreview(rawValue);
  });

  const error = createElement('div', { class: 'small status-error ai-mock-error', role: 'alert' });
  const preview = createElement('pre', { class: 'code ai-mock-preview', tabindex: 0, 'aria-label': t('aiMock.previewLabel') });
  const previewNote = createElement('div', { class: 'help ai-mock-preview-note' });
  const previewArea = createElement('div', { class: 'stack ai-mock-preview-area' },
    createElement('div', { class: 'ai-mock-section-title' }, t('aiMock.previewTitle')), preview, previewNote);
  previewArea.hidden = true;

  const generateButton = createElement('button', { type: 'button', class: 'btn btn-primary ai-mock-generate' },
    createIcon('wand', { size: 14 }), ` ${t('aiMock.generate')}`);
  const acceptButton = createElement('button', { type: 'button', class: 'btn btn-primary ai-mock-accept' }, t('aiMock.accept'));
  const cancelButton = createElement('button', { type: 'button', class: 'btn ai-mock-cancel' }, t('common.cancel'));
  acceptButton.hidden = true;

  const setStatus = (state: AiMockAvailability | 'generating' | 'error', text: string) => {
    status.dataset.state = state;
    status.textContent = text;
    status.className = `ai-mock-status small ${state === 'available' ? 'status-ok' : state === 'unsupported' || state === 'unavailable' || state === 'error' ? 'status-warn' : 'muted'}`;
  };

  function updateButtons(): void {
    const isReady = availability === 'available' || availability === 'downloadable' || availability === 'downloading';
    generateButton.disabled = !isReady || !!abortController || !descriptionInput.value.trim();
    acceptButton.hidden = !generated;
    // Depois de gerar, "Gerar de novo" vira secundário e "Usar este JSON" é o principal.
    generateButton.className = `btn ai-mock-generate${generated ? '' : ' btn-primary'}`;
    generateButton.lastChild!.textContent = ` ${generated ? t('aiMock.regenerate') : t('aiMock.generate')}`;
  }

  function showPreview(value: unknown): void {
    rawValue = value;
    const replaced = replaceCheckbox.checked ? replaceBrazilianFieldsWithVariables(value) : { value, count: 0 };
    const text = JSON.stringify(replaced.value, null, 2);
    generated = { text, usesTemplates: replaced.count > 0, replacedCount: replaced.count };
    preview.textContent = text;
    previewNote.textContent = replaced.count > 0 ? t('aiMock.previewReplaced', { count: replaced.count }) : '';
    previewArea.hidden = false;
    updateButtons();
  }

  generateButton.addEventListener('click', async () => {
    if (!api || generateButton.disabled) return;
    const description = descriptionInput.value.trim();
    if (!description) return;
    error.textContent = '';
    abortController = new AbortController();
    const { signal } = abortController;
    updateButtons();
    if (availability !== 'available') {
      progress.hidden = false;
      progress.removeAttribute('value'); // indeterminado até o primeiro evento
      setStatus('downloading', t('aiMock.statusDownloading'));
    } else {
      setStatus('generating', t('aiMock.statusGenerating'));
    }
    try {
      const answer = await generateAiMockText(api, description, {
        signal,
        onDownloadProgress: (loaded) => {
          progress.hidden = false;
          progress.value = loaded;
          setStatus('downloading', t('aiMock.statusDownloadingPercent', { percent: Math.round(loaded * 100) }));
          if (loaded >= 1) setStatus('generating', t('aiMock.statusGenerating'));
        },
      });
      if (signal.aborted) return;
      availability = 'available';
      progress.hidden = true;
      const parsed = parseAiMockResponse(answer);
      if (!parsed.ok) {
        setStatus('error', t('aiMock.statusInvalidJson'));
        error.textContent = t('aiMock.invalidJson', { error: parsed.error });
        return;
      }
      setStatus('available', t('aiMock.statusGenerated'));
      showPreview(parsed.value);
      acceptButton.focus();
    } catch (failure) {
      if (signal.aborted) return;
      progress.hidden = true;
      setStatus('error', t('aiMock.statusFailed'));
      error.textContent = t('aiMock.generateError', { error: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      if (abortController?.signal === signal) abortController = undefined;
      if (dialog.open) updateButtons();
    }
  });

  acceptButton.addEventListener('click', () => {
    if (!generated) return;
    options.onAccepted(generated.text, generated.usesTemplates);
    dialog.close();
  });
  cancelButton.addEventListener('click', () => dialog.close());

  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  dialog.addEventListener('keyup', (e) => e.stopPropagation());
  dialog.addEventListener('close', () => {
    abortController?.abort();
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    onClosed();
  }, { once: true });

  dialog.append(createElement('div', { class: 'stack ai-mock-card' },
    createElement('div', { class: 'row ai-mock-head' },
      createElement('h3', { class: 'grow', id: 'ai-mock-title' }, createIcon('wand', { size: 16, tone: 'outgoing' }), ` ${t('aiMock.title')}`),
      createElement('button', { class: 'icon-button', type: 'button', title: t('aiMock.close'), 'aria-label': t('aiMock.close'), onclick: () => dialog.close() },
        createIcon('x', { size: 16 })),
    ),
    createElement('div', { class: 'ai-mock-privacy small', id: 'ai-mock-privacy' }, createIcon('shield-check', { size: 14, tone: 'guard' }), ` ${t('aiMock.privacy')}`),
    status,
    progress,
    howToDetails,
    createElement('label', { class: 'field', for: 'ai-mock-description' },
      createElement('span', {}, t('aiMock.descriptionLabel')),
      descriptionInput,
      createElement('span', { class: 'help' }, t('aiMock.descriptionHelp')),
    ),
    createElement('label', { class: 'row ai-mock-replace' }, replaceCheckbox, createElement('span', { class: 'small' }, t('aiMock.replaceBrazilian'))),
    error,
    previewArea,
    createElement('div', { class: 'row wrap ai-mock-actions' }, generateButton, acceptButton, cancelButton),
  ));
  document.body.append(dialog);
  dialog.showModal();
  descriptionInput.focus();
  updateButtons();

  setStatus('downloading', t('aiMock.statusChecking'));
  status.dataset.state = 'checking';
  void getAiMockAvailability(api).then((result) => {
    availability = result;
    setStatus(result, t(STATUS_KEYS[result]));
    // Sem IA, o "como habilitar" já vem aberto.
    howToDetails.open = result === 'unsupported' || result === 'unavailable';
    if (dialog.open) updateButtons();
  });
}
