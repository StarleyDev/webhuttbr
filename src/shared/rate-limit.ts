/**
 * Limite de chamadas da regra (429 de verdade): lógica pura da janela deslizante. Quem guarda as
 * chamadas é o service worker (background/rate-limiter.ts), o mesmo para os dois motores.
 *
 * Janela deslizante: guarda o instante de cada chamada aceita; com `maxRequests` chamadas nos últimos
 * `windowSeconds`, a próxima recebe 429 até a mais antiga sair da janela. As recusadas não contam
 * (não empurram a liberação para frente).
 */
import type { CrudHttpResponse, HeaderEntry, Rule, RuleRateLimit } from './types';

export const RATE_LIMIT_MAX_REQUESTS = 10_000;
export const RATE_LIMIT_WINDOW_MAX_SECONDS = 86_400;

/** Chamadas aceitas de uma janela (por regra e, se pedido, por origem). */
export interface RateLimitWindow {
  windowMs: number;
  /** Instantes (ms) das chamadas aceitas ainda dentro da janela, em ordem. */
  calls: number[];
}

/** Janelas por chave (ver getRateLimitKey). */
export type RateLimitWindows = Record<string, RateLimitWindow>;

export interface RateLimitCheck {
  isLimited: boolean;
  /** Segundos até a janela liberar (só quando limitado; mínimo 1). */
  secondsUntilFree?: number;
  window: RateLimitWindow;
}

/** Origem da página (`https://site:porta`) para o limite por origem; vazio se não dá para saber. */
export function getPageOrigin(pageUrl: string | undefined): string {
  if (!pageUrl) return '';
  try {
    return new URL(pageUrl).origin;
  } catch {
    return '';
  }
}

/**
 * Chave da janela. Leva o `updatedAt`: salvar a regra (mudar o limite) começa uma janela nova, como o
 * contador do "só nas N primeiras".
 */
export function getRateLimitKey(rule: Pick<Rule, 'id' | 'updatedAt' | 'rateLimit'>, pageUrl?: string): string {
  const base = `${rule.id}|${rule.updatedAt}`;
  return rule.rateLimit?.isPerOrigin ? `${base}|${getPageOrigin(pageUrl)}` : base;
}

/** Conta a chamada: devolve se passou do limite e a janela atualizada (a chamada só entra quando aceita). */
export function registerRateLimitedCall(limit: RuleRateLimit, current: RateLimitWindow | undefined, now: number): RateLimitCheck {
  const windowMs = limit.windowSeconds * 1000;
  const calls = (current?.calls ?? []).filter((at) => at > now - windowMs && at <= now);
  if (calls.length >= limit.maxRequests) {
    const freeAt = calls[calls.length - limit.maxRequests] + windowMs;
    return { isLimited: true, secondsUntilFree: Math.max(1, Math.ceil((freeAt - now) / 1000)), window: { windowMs, calls } };
  }
  return { isLimited: false, window: { windowMs, calls: [...calls, now] } };
}

/** Tira as janelas sem chamada recente (regras que pararam de ser chamadas ou foram salvas de novo). */
export function removeExpiredRateLimitWindows(windows: RateLimitWindows, now: number): RateLimitWindows {
  const result: RateLimitWindows = {};
  for (const [key, window] of Object.entries(windows)) {
    const calls = window.calls.filter((at) => at > now - window.windowMs);
    if (calls.length) result[key] = { windowMs: window.windowMs, calls };
  }
  return result;
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resposta 429: `Retry-After` (o configurado ou o que falta para a janela liberar), o body da regra e
 * CORS (a página de outra origem precisa ler o status e o Retry-After).
 */
export function buildRateLimitResponse(limit: RuleRateLimit, secondsUntilFree: number, requestOrigin?: string): CrudHttpResponse {
  const body = limit.body ?? '';
  const retryAfter = limit.retryAfterSeconds ?? secondsUntilFree;
  const headers: HeaderEntry[] = [{ name: 'Retry-After', value: String(retryAfter) }];
  if (body) headers.push({ name: 'Content-Type', value: isJsonText(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
  if (requestOrigin) {
    headers.push({ name: 'Access-Control-Allow-Origin', value: requestOrigin }, { name: 'Access-Control-Allow-Credentials', value: 'true' });
  } else {
    headers.push({ name: 'Access-Control-Allow-Origin', value: '*' });
  }
  headers.push({ name: 'Access-Control-Expose-Headers', value: 'Retry-After' });
  return { status: 429, headers, body };
}
