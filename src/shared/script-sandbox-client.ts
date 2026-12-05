/**
 * Lado de quem embute a sandbox (documento offscreen e painel): cria o iframe de sandbox.html
 * uma vez e troca mensagens com ele. Só funciona em páginas da extensão (precisa de DOM).
 */
import type { ScriptArguments, ScriptOutcome } from './types';

/** Marca das mensagens entre a página da extensão e a sandbox. */
export const SCRIPT_SANDBOX_MESSAGE_SOURCE = 'webhuttbr-script-sandbox';

/** Folga além do tempo do código: a sandbox mesma interrompe; isto cobre a sandbox que nem respondeu. */
const SANDBOX_RESPONSE_GRACE_MS = 1500;

export type ScriptSandboxRunner = (code: string, args: ScriptArguments, timeoutMs: number) => Promise<ScriptOutcome>;

/** Runner que usa um iframe oculto da sandbox, criado na primeira execução. */
export function createScriptSandboxRunner(): ScriptSandboxRunner {
  let frame: HTMLIFrameElement | undefined;
  let frameReady: Promise<void> | undefined;
  let nextId = 1;
  const pending = new Map<number, (outcome: ScriptOutcome) => void>();

  window.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { source?: unknown; id?: unknown; outcome?: ScriptOutcome } | null;
    if (!frame || event.source !== frame.contentWindow || data?.source !== SCRIPT_SANDBOX_MESSAGE_SOURCE) return;
    if (typeof data.id !== 'number' || !data.outcome) return;
    pending.get(data.id)?.(data.outcome);
    pending.delete(data.id);
  });

  function ensureSandboxFrame(): Promise<void> {
    if (frameReady) return frameReady;
    frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('sandbox.html');
    frame.hidden = true;
    frame.setAttribute('aria-hidden', 'true');
    frameReady = new Promise((resolve) => frame!.addEventListener('load', () => resolve(), { once: true }));
    document.body.append(frame);
    return frameReady;
  }

  return async (code, args, timeoutMs) => {
    await ensureSandboxFrame();
    const id = nextId++;
    return new Promise<ScriptOutcome>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'timeout', isTimeout: true });
      }, timeoutMs + SANDBOX_RESPONSE_GRACE_MS);
      pending.set(id, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      frame!.contentWindow!.postMessage({ source: SCRIPT_SANDBOX_MESSAGE_SOURCE, id, code, args, timeoutMs }, '*');
    });
  };
}
