/**
 * Código JS no painel: "Testar" do editor e a prévia "Comparar". Usa a mesma sandbox dos motores
 * (sandbox.html num iframe oculto do próprio painel), sem passar pelo service worker.
 */
import { type ScriptArgumentsInput, SCRIPT_TIMEOUT_MS, buildScriptArguments, convertScriptOutcome } from '../shared/script-action';
import { type ScriptSandboxRunner, createScriptSandboxRunner } from '../shared/script-sandbox-client';
import type { ScriptResult } from '../shared/types';

let runner: ScriptSandboxRunner | undefined;

/** Roda o código com os dados de teste. Lança o erro do código (ou do tempo esgotado). */
export async function runScriptInPanelSandbox(code: string, input: ScriptArgumentsInput): Promise<ScriptResult> {
  runner ??= createScriptSandboxRunner();
  return convertScriptOutcome(await runner(code, buildScriptArguments(input), SCRIPT_TIMEOUT_MS));
}

export type ScriptPreviewState =
  | { status: 'running' }
  | { status: 'done'; result: ScriptResult }
  | { status: 'failed'; error: string };

/** Resultados da prévia por código + dados: redesenhar o editor não roda o código de novo. */
const previewStates = new Map<string, ScriptPreviewState>();
const PREVIEW_CACHE_LIMIT = 30;

/**
 * Estado da prévia do código para estes dados. Na primeira vez dispara a execução e devolve
 * `running`; quando terminar, chama `onFinished` (o editor redesenha e lê o resultado daqui).
 */
export function getScriptPreviewState(code: string, input: ScriptArgumentsInput, onFinished: () => void): ScriptPreviewState {
  const key = JSON.stringify({ code, input });
  const cached = previewStates.get(key);
  if (cached) return cached;
  if (previewStates.size >= PREVIEW_CACHE_LIMIT) previewStates.clear();
  const running: ScriptPreviewState = { status: 'running' };
  previewStates.set(key, running);
  void runScriptInPanelSandbox(code, input)
    .then((result): ScriptPreviewState => ({ status: 'done', result }))
    .catch((error: unknown): ScriptPreviewState => ({ status: 'failed', error: error instanceof Error ? error.message : String(error) }))
    .then((state) => {
      previewStates.set(key, state);
      onFinished();
    });
  return running;
}
