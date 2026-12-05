/**
 * Código JS das regras ("Código JS" no body): o service worker não pode usar eval no MV3, então
 * manda o código para a sandbox, embutida num documento offscreen criado sob demanda.
 * Serve aos dois motores: o CDP chama direto; o motor página pede pelo content script
 * (`runRuleScript`), mandando só o id da regra: o código não passa pelo mundo da página.
 * O offscreen é permissão opcional: sem ela o código não roda e a regra segue com a resposta
 * original, com "permissão necessária" no Log.
 */
import { t } from '../shared/i18n';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { buildPageRulesPayload } from '../shared/page-rules';
import { resolveRuleForHit } from '../shared/response-sequence';
import { type ScriptArgumentsInput, SCRIPT_TIMEOUT_MS, buildScriptArguments, convertScriptOutcome } from '../shared/script-action';
import type { RuleScriptRunRequest, RuleScriptRunResponse, RuntimeMessage, ScriptOutcome, ScriptResult } from '../shared/types';
import { getCachedListenState } from './capture-recorder';
import { getCachedRules, getCachedSettings } from './rules-cache';
import { waitForSavedLanguage } from './service-worker-language';

const OFFSCREEN_URL = 'offscreen.html';
/** Folga além do tempo do código para a resposta do offscreen chegar. */
const OFFSCREEN_RESPONSE_GRACE_MS = 3000;

let offscreenCreation: Promise<void> | undefined;

async function hasOffscreenDocument(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

/** Cria o documento offscreen se ainda não existe (um pedido por vez: criar dois dá erro). */
function ensureOffscreenDocument(): Promise<void> {
  offscreenCreation ??= (async () => {
    if (await hasOffscreenDocument()) return;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.IFRAME_SCRIPTING],
      justification: 'Roda o código JS das regras numa página sandbox (eval é proibido no service worker).',
    });
  })().finally(() => { offscreenCreation = undefined; });
  return offscreenCreation;
}

/** Fecha o offscreen (não respondeu ou a permissão saiu); o próximo pedido cria outro. */
async function closeOffscreenDocument(): Promise<void> {
  try {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
  } catch {
    // Já fechado (ou a API sumiu com a permissão).
  }
}

async function runScriptInOffscreen(code: string, input: ScriptArgumentsInput): Promise<ScriptOutcome> {
  await Promise.all([ensureOffscreenDocument(), waitForSavedLanguage()]);
  const message: RuntimeMessage = { type: 'runScriptInOffscreen', code, args: buildScriptArguments(input), timeoutMs: SCRIPT_TIMEOUT_MS };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ScriptOutcome>((resolve) => {
    timer = setTimeout(() => {
      void closeOffscreenDocument();
      resolve({ ok: false, error: 'timeout', isTimeout: true });
    }, SCRIPT_TIMEOUT_MS + OFFSCREEN_RESPONSE_GRACE_MS);
  });
  try {
    const response = chrome.runtime.sendMessage(message) as Promise<ScriptOutcome | undefined>;
    const outcome = await Promise.race([response, timeout]);
    return outcome ?? { ok: false, error: t('script.errorUnavailable') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Roda o código e devolve body/status/headers. Lança erro (do código, do retorno inválido ou do
 * tempo esgotado): quem chama segue com a resposta original.
 */
export async function runBodyScript(code: string, input: ScriptArgumentsInput): Promise<ScriptResult> {
  if (!(await hasOptionalPermission('offscreen'))) throw new Error(t('permissions.scriptMissingError'));
  // runScriptInOffscreen espera o idioma salvo: o erro (tempo esgotado, retorno inválido) sai nele.
  return convertScriptOutcome(await runScriptInOffscreen(code, input));
}

/**
 * Pedido do motor página. Só roda regra que vale para a aba que pediu (a mesma lista que a aba
 * recebe), no passo da sequência da chamada informada.
 */
export async function runRuleScriptForTab(tabId: number, run: RuleScriptRunRequest): Promise<RuleScriptRunResponse> {
  try {
    const [rules, settings, listenState] = await Promise.all([
      getCachedRules(), getCachedSettings(), getCachedListenState(), waitForSavedLanguage(),
    ]);
    const isRuleForTab = buildPageRulesPayload(tabId, rules, settings, listenState).rules.some((r) => r.id === run.ruleId);
    const rule = isRuleForTab ? rules.find((r) => r.id === run.ruleId) : undefined;
    if (!rule) return { ok: false, error: t('script.errorRuleNotFound') };
    const resolved = resolveRuleForHit(rule, Math.max(1, Math.floor(run.hitCount)));
    if (resolved.response.body.type !== 'script') return { ok: false, error: t('script.errorRuleNotFound') };
    const result = await runBodyScript(resolved.response.body.code, {
      request: run.request, response: run.response, hitCount: run.hitCount, rule: resolved,
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Permissão revogada: fecha a sandbox (sem a permissão o documento não pode mais ser usado).
// Concedida: nada a preparar, o próximo código cria o offscreen sob demanda.
watchOptionalPermissionChanges(({ permission, isGranted }) => {
  if (permission !== 'offscreen' || isGranted) return;
  offscreenCreation = undefined;
  void closeOffscreenDocument();
});
