/**
 * CSS das injeções (content script ISOLATED, só no frame principal): a cada momento do
 * carregamento (início, DOM pronto, página carregada) e a cada mudança das injeções, pede ao
 * service worker para deixar o CSS do documento em dia. Quem insere e remove é o service worker
 * (chrome.scripting.insertCSS), que não guarda estado: este script guarda o que já entrou.
 */
import type { InjectionRunAt, InsertedInjectionStyle, RuntimeMessage } from '../shared/types';

function getCurrentStage(): InjectionRunAt {
  if (document.readyState === 'complete') return 'document_idle';
  if (document.readyState === 'interactive') return 'document_end';
  return 'document_start';
}

export function startPageInjectionStyles(): void {
  if (window.top !== window) return;
  let insertedStyles: InsertedInjectionStyle[] = [];
  /** Uma por vez: duas respostas fora de ordem perderiam o registro do que foi inserido. */
  let queue: Promise<void> = Promise.resolve();

  const syncStyles = () => {
    queue = queue.then(async () => {
      try {
        const message: RuntimeMessage = { type: 'syncPageInjectionStyles', stage: getCurrentStage(), insertedStyles };
        const response = (await chrome.runtime.sendMessage(message)) as InsertedInjectionStyle[] | undefined;
        if (Array.isArray(response)) insertedStyles = response;
      } catch {
        // Extensão recarregada (script órfão) ou worker indisponível: segue sem CSS.
      }
    });
  };

  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message.type === 'pageInjectionsChanged') syncStyles();
  });
  document.addEventListener('DOMContentLoaded', syncStyles, { once: true });
  window.addEventListener('load', syncStyles, { once: true });
  syncStyles();
}
