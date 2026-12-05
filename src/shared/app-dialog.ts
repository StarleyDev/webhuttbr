/**
 * Janelas próprias da extensão no lugar de confirm()/prompt()/alert() do navegador: mesmo visual
 * do painel e do popup (cartão escuro, botão laranja), dentro da página (não trava em aba de fundo).
 *
 * - Esc cancela; Enter confirma (exceto com o foco num botão que o usuário escolheu com Tab:
 *   aí vale o botão focado, como em qualquer botão).
 * - Ação destrutiva (`tone: 'danger'`) começa com o foco em Cancelar; o prompt, no campo (texto
 *   selecionado). Ao fechar, o foco volta para o elemento de antes.
 * - Uma janela por vez: as seguintes esperam na fila.
 * - Botões com `data-dialog-action="confirm" | "cancel"` (seletor estável para o e2e).
 */
import { createElement } from './dom';
import { t } from './i18n';

export type AppDialogTone = 'primary' | 'danger';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone: AppDialogTone;
}

export interface PromptDialogOptions {
  title: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** Recebe o texto já sem espaços nas pontas; devolve a mensagem de erro ou undefined. */
  validate?: (value: string) => string | undefined;
}

export interface AlertDialogOptions {
  title: string;
  message: string;
  closeLabel?: string;
}

// ───────────── lógica pura (testada em tests/app-dialog.test.ts) ─────────────

/** Fila que roda uma tarefa por vez, na ordem de chegada; erro numa tarefa não trava as seguintes. */
export function createDialogQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  };
}

/** Erro do campo do prompt: vazio é sempre erro; depois vale o `validate` de quem chamou. */
export function getPromptValueError(value: string, validate?: (value: string) => string | undefined): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return t('dialog.valueRequired');
  return validate?.(trimmed);
}

// ───────────── janela ─────────────

const enqueueDialog = createDialogQueue();

/**
 * Outra janela própria (galeria de cenários, boas-vindas) na mesma fila: só abre quando a anterior
 * fechar, e as seguintes esperam `task` resolver (ela deve resolver quando a janela fechar).
 */
export function runInDialogQueue<T>(task: () => Promise<T>): Promise<T> {
  return enqueueDialog(task);
}

interface DialogParts {
  title: string;
  body: Node[];
  confirmLabel: string;
  cancelLabel?: string;
  tone: AppDialogTone;
  /** Onde o foco começa (padrão: confirmar, ou Cancelar no tom 'danger'). */
  initialFocus?: HTMLElement;
  /** Chamado ao confirmar: false segura a janela aberta (ex.: campo inválido). */
  canConfirm?: () => boolean;
}

/** Abre a janela e resolve true (confirmou) ou false (cancelou, Esc). Use só dentro da fila. */
function openAppDialog(parts: DialogParts): Promise<boolean> {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const titleId = `app-dialog-title-${Date.now()}`;
    const confirmButton = createElement('button', {
      type: 'button', class: `btn ${parts.tone === 'danger' ? 'btn-danger' : 'btn-primary'}`, 'data-dialog-action': 'confirm',
    }, parts.confirmLabel);
    const cancelButton = parts.cancelLabel !== undefined
      ? createElement('button', { type: 'button', class: 'btn', 'data-dialog-action': 'cancel' }, parts.cancelLabel)
      : undefined;
    const dialog = createElement('dialog', {
      class: `app-dialog app-dialog-${parts.tone}`, 'aria-labelledby': titleId, 'data-dialog': 'app',
    },
      createElement('div', { class: 'app-dialog-card' },
        createElement('h3', { class: 'app-dialog-title', id: titleId }, parts.title),
        ...parts.body,
        createElement('div', { class: 'app-dialog-actions' }, cancelButton, confirmButton),
      ),
    );

    let isConfirmed = false;
    // Foco que o usuário levou para um botão (Tab/clique): Enter nele aciona o próprio botão.
    let hasUserMovedFocus = false;
    let isInitialFocusSet = false;
    const confirmDialog = () => {
      if (parts.canConfirm && !parts.canConfirm()) return;
      isConfirmed = true;
      dialog.close();
    };
    confirmButton.addEventListener('click', confirmDialog);
    cancelButton?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('keydown', (e) => {
      // Atalhos da página (Ctrl+S, Esc da importação de cURL…) não valem com a janela aberta.
      e.stopPropagation();
      if (e.key !== 'Enter' || e.isComposing || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (hasUserMovedFocus && e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      confirmDialog();
    });
    dialog.addEventListener('keyup', (e) => e.stopPropagation());
    dialog.addEventListener('focusin', () => {
      if (isInitialFocusSet) hasUserMovedFocus = true;
    });
    // Esc: o navegador dispara "cancel" e fecha; o resultado sai no "close".
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve(isConfirmed);
    });

    document.body.append(dialog);
    dialog.showModal();
    const initialFocus = parts.initialFocus ?? (parts.tone === 'danger' && cancelButton ? cancelButton : confirmButton);
    initialFocus.focus();
    if (initialFocus instanceof HTMLInputElement) initialFocus.select();
    isInitialFocusSet = true;
  });
}

/** Pergunta sim/não. Resolve true só se o usuário confirmou. */
export function showConfirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return enqueueDialog(() => openAppDialog({
    title: options.title,
    body: [createElement('p', { class: 'app-dialog-message' }, options.message)],
    confirmLabel: options.confirmLabel,
    cancelLabel: options.cancelLabel ?? t('common.cancel'),
    tone: options.tone,
  }));
}

/** Pede um texto. Resolve o texto sem espaços nas pontas, ou undefined se cancelou. */
export function showPromptDialog(options: PromptDialogOptions): Promise<string | undefined> {
  return enqueueDialog(async () => {
    const errorId = `app-dialog-error-${Date.now()}`;
    const input = createElement('input', {
      type: 'text', value: options.defaultValue ?? '', placeholder: options.placeholder, 'data-dialog-field': 'value',
      'aria-describedby': errorId, autocomplete: 'off', spellcheck: 'false',
    });
    const error = createElement('div', { class: 'small status-error app-dialog-error', id: errorId, role: 'alert' });
    input.addEventListener('input', () => {
      error.textContent = '';
      input.removeAttribute('aria-invalid');
    });
    const isConfirmed = await openAppDialog({
      title: options.title,
      body: [createElement('label', { class: 'field app-dialog-field' }, options.label, input), error],
      confirmLabel: options.confirmLabel,
      cancelLabel: options.cancelLabel ?? t('common.cancel'),
      tone: 'primary',
      initialFocus: input,
      canConfirm: () => {
        const message = getPromptValueError(input.value, options.validate);
        error.textContent = message ?? '';
        if (message) {
          input.setAttribute('aria-invalid', 'true');
          input.focus();
        }
        return !message;
      },
    });
    return isConfirmed ? input.value.trim() : undefined;
  });
}

/** Aviso com um botão só (OK). */
export function showAlertDialog(options: AlertDialogOptions): Promise<void> {
  return enqueueDialog(async () => {
    await openAppDialog({
      title: options.title,
      body: [createElement('p', { class: 'app-dialog-message' }, options.message)],
      confirmLabel: options.closeLabel ?? t('dialog.ok'),
      tone: 'primary',
    });
  });
}

/**
 * Janela com conteúdo próprio (lista, caixas de seleção) e os botões de sempre, na mesma fila e
 * com o mesmo teclado/foco das outras. Resolve true só se o usuário confirmou.
 */
export function showContentDialog(options: {
  title: string; body: Node[]; confirmLabel: string; cancelLabel?: string; tone: AppDialogTone; initialFocus?: HTMLElement;
}): Promise<boolean> {
  return enqueueDialog(() => openAppDialog({ ...options, cancelLabel: options.cancelLabel ?? t('common.cancel') }));
}
