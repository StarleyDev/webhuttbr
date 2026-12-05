/**
 * Limite de chamadas das regras (429), no service worker: a mesma contagem para os dois motores (o
 * CDP chama direto; o motor página pergunta pelo content script, `checkRuleRateLimit`). As janelas
 * ficam em storage.session (`STORAGE_KEYS.rateLimitWindows`): sobrevivem ao service worker dormir no
 * meio de uma janela, mas não fazem sentido depois de fechar o navegador. Uma conferência por vez.
 */
import { isRuleApplicableToTab } from '../shared/match';
import {
  type RateLimitWindows, buildRateLimitResponse, getRateLimitKey, registerRateLimitedCall, removeExpiredRateLimitWindows,
} from '../shared/rate-limit';
import { STORAGE_KEYS } from '../shared/storage';
import type { RateLimitDecision, Rule } from '../shared/types';
import { getCachedRules, getCachedSettings } from './rules-cache';
import { getCachedTabPageUrl } from './tab-page-urls';

let cachedWindows: RateLimitWindows | undefined;
let queue: Promise<unknown> = Promise.resolve();

function runInRateLimitQueue<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

async function getRateLimitWindows(): Promise<RateLimitWindows> {
  if (!cachedWindows) {
    const data = await chrome.storage.session.get(STORAGE_KEYS.rateLimitWindows);
    cachedWindows = (data[STORAGE_KEYS.rateLimitWindows] as RateLimitWindows | undefined) ?? {};
  }
  return cachedWindows;
}

/**
 * Conta a chamada no limite da regra. `pageUrl` é a página de topo da aba (limite por origem);
 * `requestOrigin` vai no CORS do 429 (motor CDP, chamada de outra origem com credenciais).
 */
export function checkRuleRateLimit(rule: Rule, pageUrl: string | undefined, requestOrigin?: string): Promise<RateLimitDecision> {
  const limit = rule.rateLimit;
  if (!limit) return Promise.resolve({ isLimited: false });
  return runInRateLimitQueue(async () => {
    const now = Date.now();
    const windows = removeExpiredRateLimitWindows(await getRateLimitWindows(), now);
    const key = getRateLimitKey(rule, pageUrl);
    const check = registerRateLimitedCall(limit, windows[key], now);
    cachedWindows = { ...windows, [key]: check.window };
    await chrome.storage.session.set({ [STORAGE_KEYS.rateLimitWindows]: cachedWindows });
    return check.isLimited
      ? { isLimited: true, response: buildRateLimitResponse(limit, check.secondsUntilFree ?? 1, requestOrigin) }
      : { isLimited: false };
  });
}

/** Pedido do motor página: só regra do motor página, ligada e que vale para a aba. Na dúvida, não limita. */
export async function checkRuleRateLimitForTab(tabId: number, ruleId: string): Promise<RateLimitDecision> {
  const [rules, settings, pageUrl] = await Promise.all([getCachedRules(), getCachedSettings(), getCachedTabPageUrl(tabId)]);
  const rule = rules.find((r) => r.id === ruleId);
  if (!settings.enabled || !rule?.rateLimit || !rule.enabled || rule.engine !== 'page' || !isRuleApplicableToTab(rule, tabId, pageUrl)) {
    return { isLimited: false };
  }
  return checkRuleRateLimit(rule, pageUrl);
}

// Alguém fora deste módulo mexeu na chave (testes, limpeza): relê na próxima conferência.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && STORAGE_KEYS.rateLimitWindows in changes) cachedWindows = undefined;
});
