/**
 * Menu "Ligar por…" (5/15/30/60 min, personalizado, cancelar tempo) de regras, grupos e do modo
 * caos, e o aviso (toast) quando o service worker desliga algo no fim do prazo.
 *
 * O pedido da permissão `alarms` sai direto no clique do item (gesto do usuário); o Chrome concede
 * sem perguntar (permissão sem aviso). Sem ela o tempo ainda funciona com o painel/worker acordados.
 */
import { showPromptDialog } from '../shared/app-dialog';
import {
  AUTO_DISABLE_MAX_MINUTES, AUTO_DISABLE_PRESET_MINUTES, type AutoDisableTarget, getAutoDisableExpiry, parseAutoDisableMinutes,
  setAutoDisableExpiry, updateAutoDisableTimers,
} from '../shared/auto-disable';
import { getCurrentAutoDisableTimers, watchAutoDisableTimers } from '../shared/auto-disable-badge';
import { createElement, moveFocusBetweenItems, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { requestOptionalPermission } from '../shared/optional-permissions';
import { updateGroups, updateRules } from '../shared/storage';
import type { RuntimeMessage } from '../shared/types';

export interface AutoDisableMenuOptions {
  /**
   * Antes de ligar o tempo (modo caos: aplica o formulário e liga). false = não liga o tempo.
   * Sem ela, regra e grupo são ligados aqui.
   */
  beforeStart?: () => Promise<boolean>;
}

let openMenu: { element: HTMLElement; anchor: HTMLElement; removeListeners: () => void } | undefined;

function closeAutoDisableMenu(isFocusReturned: boolean): void {
  if (!openMenu) return;
  const { element, anchor, removeListeners } = openMenu;
  openMenu = undefined;
  removeListeners();
  element.remove();
  anchor.setAttribute('aria-expanded', 'false');
  if (isFocusReturned && anchor.isConnected) anchor.focus();
}

async function enableAutoDisableTarget(target: AutoDisableTarget): Promise<void> {
  if (target.kind === 'rule') await updateRules((rules) => rules.map((rule) => (rule.id === target.id ? { ...rule, enabled: true } : rule)));
  if (target.kind === 'group') await updateGroups((groups) => groups.map((group) => (group.id === target.id ? { ...group, enabled: true } : group)));
}

/** Liga o alvo e grava o prazo (o alvo precisa estar ligado antes: o worker tira prazos de alvos desligados). */
export async function startAutoDisableTimer(target: AutoDisableTarget, minutes: number, options: AutoDisableMenuOptions = {}): Promise<boolean> {
  if (options.beforeStart) {
    if (!(await options.beforeStart())) return false;
  } else {
    await enableAutoDisableTarget(target);
  }
  const expiresAt = Date.now() + minutes * 60_000;
  await updateAutoDisableTimers((timers) => setAutoDisableExpiry(timers, target, expiresAt));
  showToast(t('autoDisable.startedToast', { minutes }));
  return true;
}

/** Tira o prazo (o alvo continua ligado). */
export async function cancelAutoDisableTimer(target: AutoDisableTarget): Promise<void> {
  await updateAutoDisableTimers((timers) => setAutoDisableExpiry(timers, target, undefined));
  showToast(t('autoDisable.cancelledToast'));
}

async function askCustomMinutes(): Promise<number | undefined> {
  const value = await showPromptDialog({
    title: t('autoDisable.customTitle'),
    label: t('autoDisable.customLabel', { max: AUTO_DISABLE_MAX_MINUTES }),
    defaultValue: '10',
    confirmLabel: t('autoDisable.customConfirm'),
    validate: (text) => (parseAutoDisableMinutes(text) === undefined ? t('autoDisable.customInvalid', { max: AUTO_DISABLE_MAX_MINUTES }) : undefined),
  });
  return value === undefined ? undefined : parseAutoDisableMinutes(value);
}

/** Abre o menu ao lado de `anchor` (o foco vai para o 1º item; Esc ou clique fora fecham e o foco volta). */
export function openAutoDisableMenu(anchor: HTMLElement, target: AutoDisableTarget, options: AutoDisableMenuOptions = {}): void {
  const wasOpenHere = openMenu?.anchor === anchor;
  closeAutoDisableMenu(false);
  if (wasOpenHere) {
    anchor.focus();
    return;
  }
  watchAutoDisableTimers();
  const hasTimer = getAutoDisableExpiry(getCurrentAutoDisableTimers(), target) !== undefined;
  const runItem = (action: () => Promise<unknown>) => (event: Event) => {
    event.stopPropagation();
    // Sem await antes: o pedido precisa do gesto do clique (concedida sem pergunta).
    const permission = requestOptionalPermission('alarms');
    closeAutoDisableMenu(true);
    void permission.then(action).catch((error) => showToast(String(error), 'error'));
  };
  const presetItems = AUTO_DISABLE_PRESET_MINUTES.map((minutes) => createElement('button', {
    type: 'button', role: 'menuitem', 'data-minutes': minutes,
    onclick: runItem(() => startAutoDisableTimer(target, minutes, options)),
  }, t('autoDisable.minutesOption', { minutes })));
  const menu = createElement('div', {
    class: 'auto-disable-menu', role: 'menu', 'aria-label': t('autoDisable.menuLabel'),
    onkeydown: (event: Event) => {
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === 'Escape') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        closeAutoDisableMenu(true);
        return;
      }
      moveFocusBetweenItems(menu, '[role="menuitem"]', keyboardEvent);
    },
    onclick: (event: Event) => event.stopPropagation(),
  },
    ...presetItems,
    createElement('button', {
      type: 'button', role: 'menuitem', 'data-action': 'custom',
      onclick: runItem(async () => {
        const minutes = await askCustomMinutes();
        if (minutes !== undefined) await startAutoDisableTimer(target, minutes, options);
      }),
    }, t('autoDisable.customOption')),
    hasTimer && createElement('hr'),
    hasTimer && createElement('button', {
      type: 'button', role: 'menuitem', 'data-action': 'cancel',
      onclick: (event: Event) => {
        event.stopPropagation();
        closeAutoDisableMenu(true);
        void cancelAutoDisableTimer(target);
      },
    }, t('autoDisable.cancelOption')),
  );
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const menuWidth = menu.offsetWidth;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 4)}px`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.left))}px`;
  anchor.setAttribute('aria-expanded', 'true');
  const onDocumentClick = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node) && event.target !== anchor) closeAutoDisableMenu(false);
  };
  const onScroll = () => closeAutoDisableMenu(false);
  setTimeout(() => document.addEventListener('click', onDocumentClick), 0);
  window.addEventListener('resize', onScroll);
  openMenu = {
    element: menu, anchor,
    removeListeners: () => {
      document.removeEventListener('click', onDocumentClick);
      window.removeEventListener('resize', onScroll);
    },
  };
  menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
}

/** Botão "Ligar por…" que abre o menu. */
export function createAutoDisableMenuButton(target: AutoDisableTarget, options: AutoDisableMenuOptions & { className?: string; isIconOnly?: boolean } = {}): HTMLButtonElement {
  const label = t('autoDisable.button');
  const button = createElement('button', {
    type: 'button', class: options.className ?? 'btn auto-disable-button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    title: t('autoDisable.buttonTitle'), 'aria-label': label, 'data-action': 'auto-disable',
  }, createIcon('timer'), options.isIconOnly ? '' : ` ${label}`);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    openAutoDisableMenu(button, target, options);
  });
  return button;
}

/** Toast quando o service worker desliga algo no fim do prazo (painel aberto). */
export function watchAutoDisableNotices(): void {
  watchAutoDisableTimers();
  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message.type === 'autoDisableTimersFired' && message.names.length > 0) {
      showToast(t('autoDisable.firedToast', { names: message.names.join(', ') }));
    }
    return false;
  });
}
