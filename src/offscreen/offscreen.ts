/**
 * Documento offscreen (chrome.offscreen, motivo IFRAME_SCRIPTING): o service worker não tem DOM
 * para embutir a sandbox, então pede aqui. Só responde a `runScriptInOffscreen`; as outras
 * mensagens da extensão passam direto.
 */
import { createScriptSandboxRunner } from '../shared/script-sandbox-client';
import type { RuntimeMessage } from '../shared/types';

const runScriptInSandbox = createScriptSandboxRunner();

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  // Só o próprio service worker pede (mensagens de abas trazem sender.tab).
  if (message.type !== 'runScriptInOffscreen' || sender.tab || sender.id !== chrome.runtime.id) return false;
  void runScriptInSandbox(message.code, message.args, message.timeoutMs).then(sendResponse);
  return true;
});
