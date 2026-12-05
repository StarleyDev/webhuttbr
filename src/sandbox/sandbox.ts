/**
 * Página sandbox (manifest "sandbox.pages"): a única parte da extensão onde o MV3 deixa usar
 * eval/new Function. Não tem chrome.*, tem origem opaca e o CSP do manifest bloqueia a rede
 * (connect-src 'none'). Cada execução roda num Worker novo, criado a partir de um blob:
 * o código do usuário fica sem DOM, e um `while (true)` é interrompido com terminate() sem
 * travar esta página, o documento offscreen nem o painel.
 *
 * Protocolo (postMessage com quem embute esta página, o offscreen ou o painel):
 *   pedido   { source: SCRIPT_SANDBOX_MESSAGE_SOURCE, id, code, args, timeoutMs }
 *   resposta { source: SCRIPT_SANDBOX_MESSAGE_SOURCE, id, outcome: ScriptOutcome }
 */
import { SCRIPT_SANDBOX_MESSAGE_SOURCE } from '../shared/script-sandbox-client';
import type { ScriptArguments, ScriptOutcome } from '../shared/types';

/**
 * Código do Worker, em texto (vira um blob). Antes de rodar o código do usuário, tira do escopo
 * as APIs de rede e de carregar scripts (o CSP já bloqueia; isto deixa o erro mais claro).
 * O retorno é serializado aqui: string fica string, o resto vai em JSON (funções e afins somem).
 */
const WORKER_SOURCE = `'use strict';
for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches']) {
  try { Object.defineProperty(self, name, { value: undefined, configurable: false, writable: false }); } catch {}
}
const AsyncFunction = (async () => {}).constructor;
self.onmessage = async (event) => {
  const { code, args } = event.data;
  try {
    const run = new AsyncFunction('request', 'response', 'context', code);
    const value = await run(args.request, args.response, args.context);
    if (value === undefined) postMessage({ ok: true, kind: 'undefined' });
    else if (typeof value === 'string') postMessage({ ok: true, kind: 'string', text: value });
    else postMessage({ ok: true, kind: 'json', text: JSON.stringify(value) ?? 'null' });
  } catch (error) {
    const message = error instanceof Error ? error.name + ': ' + error.message : String(error);
    postMessage({ ok: false, error: message });
  }
};`;

const workerUrl = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));

interface SandboxRequest {
  source: typeof SCRIPT_SANDBOX_MESSAGE_SOURCE;
  id: number;
  code: string;
  args: ScriptArguments;
  timeoutMs: number;
}

function isSandboxRequest(data: unknown): data is SandboxRequest {
  const value = data as Partial<SandboxRequest> | null;
  return typeof value === 'object' && value !== null && value.source === SCRIPT_SANDBOX_MESSAGE_SOURCE
    && typeof value.id === 'number' && typeof value.code === 'string' && typeof value.timeoutMs === 'number';
}

/** Roda o código num Worker próprio; terminado no fim (ou no tempo esgotado). */
function runScriptInWorker(code: string, args: ScriptArguments, timeoutMs: number): Promise<ScriptOutcome> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl);
    } catch (error) {
      resolve({ ok: false, error: String(error) });
      return;
    }
    const finish = (outcome: ScriptOutcome) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout', isTimeout: true }), timeoutMs);
    worker.onmessage = (event: MessageEvent<ScriptOutcome>) => finish(event.data);
    // Erro de sintaxe no código do usuário chega aqui (o AsyncFunction lança dentro do try, mas por garantia).
    worker.onerror = (event) => {
      event.preventDefault();
      finish({ ok: false, error: event.message || 'Error' });
    };
    worker.onmessageerror = () => finish({ ok: false, error: 'DataCloneError' });
    worker.postMessage({ code, args });
  });
}

window.addEventListener('message', (event) => {
  if (!isSandboxRequest(event.data) || !event.source) return;
  const { id, code, args, timeoutMs } = event.data;
  const target = event.source as Window;
  void runScriptInWorker(code, args, timeoutMs).then((outcome) => {
    // Quem embute é página da extensão; a origem dela não é visível daqui (somos origem opaca).
    target.postMessage({ source: SCRIPT_SANDBOX_MESSAGE_SOURCE, id, outcome }, '*');
  });
});
