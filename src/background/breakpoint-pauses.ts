/**
 * Pausas do breakpoint (motor CDP): guarda as requisições paradas esperando o usuário, avisa o
 * painel e o popup e marca o ícone com ⏸ quando o painel está fechado.
 *
 * O estado fica só em memória (Map): o debugger conectado mantém o service worker acordado
 * (Chrome 118+), e se ele morrer mesmo assim a pausa se perde. Nesse caso o painel ainda pode
 * mandar a decisão: o motor tenta soltar a requisição pelo id (ver resolveBreakpointPause no cdp-engine).
 */
import type { BreakpointDecision, BreakpointPause, RuntimeMessage } from '../shared/types';
import { setBadgePausedForTab } from './hit-log';

interface ActivePause {
  pause: BreakpointPause;
  /** undefined = pausa perdida (aba fechou, debugger saiu): não há mais o que fazer com a requisição. */
  settle: (decision: BreakpointDecision | undefined) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

const activePauses = new Map<string, ActivePause>();

export function getBreakpointPauses(): BreakpointPause[] {
  return [...activePauses.values()].map((active) => active.pause).sort((a, b) => a.pausedAt - b.pausedAt);
}

/** Painel aberto em alguma aba? (sem ele, o ícone ganha o ⏸) */
async function isPanelOpen(): Promise<boolean> {
  const panelUrl = chrome.runtime.getURL('panel.html');
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] }).catch(() => []);
  return contexts.some((c) => c.documentUrl?.startsWith(panelUrl));
}

function sendPausesToExtensionPages(): void {
  const message: RuntimeMessage = { type: 'breakpointPausesChanged', pauses: getBreakpointPauses() };
  // Sem painel/popup aberto ninguém recebe: o envio falha e tudo bem.
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

function hasPausesOnTab(tabId: number): boolean {
  return [...activePauses.values()].some((active) => active.pause.tabId === tabId);
}

function removeActivePause(pauseId: string): ActivePause | undefined {
  const active = activePauses.get(pauseId);
  if (!active) return undefined;
  clearTimeout(active.timeoutId);
  activePauses.delete(pauseId);
  if (!hasPausesOnTab(active.pause.tabId)) void setBadgePausedForTab(active.pause.tabId, false);
  sendPausesToExtensionPages();
  return active;
}

/**
 * Registra a pausa e espera a decisão. Sem decisão até `expiresAt`, segue sem mudar
 * (`continue`). Resolve com undefined se a pausa se perder (aba fechou, debugger saiu).
 */
export function waitForBreakpointDecision(pause: BreakpointPause): Promise<BreakpointDecision | undefined> {
  return new Promise((resolve) => {
    removeActivePause(pause.id)?.settle(undefined);
    const timeoutId = setTimeout(() => removeActivePause(pause.id)?.settle({ action: 'continue' }), Math.max(0, pause.expiresAt - Date.now()));
    activePauses.set(pause.id, { pause, settle: resolve, timeoutId });
    sendPausesToExtensionPages();
    void isPanelOpen().then((isOpen) => {
      if (!isOpen && activePauses.has(pause.id)) void setBadgePausedForTab(pause.tabId, true);
    });
  });
}

/** Decisão do painel. false = a pausa não existe mais aqui (já seguiu, expirou ou o worker reiniciou). */
export function settleBreakpointPause(pauseId: string, decision: BreakpointDecision): boolean {
  const active = removeActivePause(pauseId);
  active?.settle(decision);
  return !!active;
}

/** A aba fechou ou o debugger saiu: as requisições pausadas dela não existem mais. */
export function dropBreakpointPausesForTab(tabId: number): void {
  for (const [pauseId, active] of [...activePauses]) {
    if (active.pause.tabId === tabId) removeActivePause(pauseId)?.settle(undefined);
  }
}

