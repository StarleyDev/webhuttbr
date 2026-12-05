/**
 * Sorteio do modo caos: decide, para cada requisição SEM regra, se ela falha (rede, 5xx, 429),
 * volta truncada ou atrasa, e monta uma regra temporária que os motores aplicam pelo caminho normal.
 *
 * Roda no mundo da página (content-main.js, em toda página), então fica pequeno e sem dependências
 * além do casamento de URL. Com semente, o sorteio de cada chamada depende só de (semente, método,
 * caminho+query da URL, quantas vezes ela já foi chamada nesta página): a mesma sequência de chamadas dá as
 * mesmas falhas, mesmo com requisições em paralelo chegando em outra ordem.
 */
import { isMapRemoteRuleId } from './map-remote';
import { isUrlMatching } from './match';
import type { Rule } from './types';

/** O que o sorteio precisa (vai para o mundo da página: nada de segredo aqui). */
export interface ChaosSettings {
  /** % de falha de rede (como queda de conexão). */
  failurePercent: number;
  /** % de 500/502/503/504. */
  serverErrorPercent: number;
  /** % de 429 Too Many Requests. */
  tooManyRequestsPercent: number;
  /** % de respostas truncadas (o fim do body some; só respostas de texto). 0 = desligado. */
  truncatePercent: number;
  /** % de chamadas com atraso (soma-se ao resultado acima). */
  delayPercent: number;
  delayMinMs: number;
  delayMaxMs: number;
  /** Semente para reproduzir; vazia = sorteio novo a cada vez. */
  seed: string;
  /** URLs que o caos nunca toca (texto contido ou curinga `*`), ex.: `/auth`, `*\/oauth/*`. */
  exceptions: string[];
}

export type ChaosOutcomeKind = 'failure' | 'serverError' | 'tooManyRequests' | 'truncate' | 'delay';

export const CHAOS_OUTCOME_KINDS: readonly ChaosOutcomeKind[] = ['failure', 'serverError', 'tooManyRequests', 'truncate', 'delay'];

export interface ChaosOutcome {
  kind: ChaosOutcomeKind;
  /** 5xx ou 429. */
  status?: number;
  /** Atraso sorteado (0 = sem atraso). */
  delayMs: number;
  /** Quantos caracteres saem do fim do body (truncate). */
  truncateChars?: number;
}

export const CHAOS_SERVER_ERROR_STATUSES = [500, 502, 503, 504] as const;

/** Prefixo do id da regra temporária (o Log mostra o selo "caos" e não conta uso de regra). */
export const CHAOS_RULE_ID_PREFIX = 'webhutt-chaos:';

export function isChaosRuleId(ruleId: string): boolean {
  return ruleId.startsWith(CHAOS_RULE_ID_PREFIX);
}

/** Tipo do resultado a partir do id da regra temporária (undefined = não é do caos). */
export function getChaosKindFromRuleId(ruleId: string): ChaosOutcomeKind | undefined {
  if (!isChaosRuleId(ruleId)) return undefined;
  const kind = ruleId.slice(CHAOS_RULE_ID_PREFIX.length) as ChaosOutcomeKind;
  return CHAOS_OUTCOME_KINDS.includes(kind) ? kind : undefined;
}

/** Hash de 32 bits (FNV-1a) do texto: vira a semente do gerador. */
export function hashChaosSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Gerador pseudoaleatório mulberry32: mesma semente, mesma sequência de números em [0, 1). */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/**
 * Sorteia o destino de uma chamada. Os % de falha, 5xx, 429 e truncada são faixas exclusivas
 * (somam no máximo 100); o atraso é sorteado à parte e vale junto com qualquer resultado.
 * undefined = a chamada segue normal.
 */
export function rollChaosOutcome(settings: ChaosSettings, random: () => number): ChaosOutcome | undefined {
  const roll = random() * 100;
  const isDelayed = random() * 100 < clampPercent(settings.delayPercent);
  const minMs = Math.max(0, settings.delayMinMs || 0);
  const maxMs = Math.max(minMs, settings.delayMaxMs || 0);
  const delayMs = isDelayed ? Math.round(minMs + random() * (maxMs - minMs)) : 0;
  const pick = random();

  let threshold = clampPercent(settings.failurePercent);
  if (roll < threshold) return { kind: 'failure', delayMs };
  threshold += clampPercent(settings.serverErrorPercent);
  if (roll < threshold) {
    const status = CHAOS_SERVER_ERROR_STATUSES[Math.min(CHAOS_SERVER_ERROR_STATUSES.length - 1, Math.floor(pick * CHAOS_SERVER_ERROR_STATUSES.length))];
    return { kind: 'serverError', status, delayMs };
  }
  threshold += clampPercent(settings.tooManyRequestsPercent);
  if (roll < threshold) return { kind: 'tooManyRequests', status: 429, delayMs };
  threshold += clampPercent(settings.truncatePercent);
  if (roll < threshold) return { kind: 'truncate', truncateChars: 8 + Math.floor(pick * 57), delayMs };
  return delayMs > 0 ? { kind: 'delay', delayMs } : undefined;
}

/** A URL está nas exceções? (texto contido; com `*`, curinga na URL inteira) */
export function isUrlExceptedFromChaos(url: string, exceptions: readonly string[]): boolean {
  return exceptions.some((pattern) => {
    const trimmed = pattern.trim();
    if (!trimmed) return false;
    try {
      return isUrlMatching(url, trimmed, trimmed.includes('*') ? 'wildcard' : 'contains');
    } catch {
      return false;
    }
  });
}

/**
 * Regra temporária que faz o resultado sorteado. Sai como `modify`/`mock`/`fail` comuns, então
 * fetch, XHR (motor página) e o CDP aplicam sem código à parte. O header `X-WebHuttBr-Chaos` deixa
 * claro na resposta que foi o caos (e garante que o CDP entregue a resposta atrasada).
 */
export function buildChaosRule(outcome: ChaosOutcome, engine: Rule['engine']): Rule {
  const marker = { name: 'X-WebHuttBr-Chaos', value: outcome.status ? `${outcome.kind} ${outcome.status}` : outcome.kind };
  const base: Rule = {
    id: `${CHAOS_RULE_ID_PREFIX}${outcome.kind}`,
    name: outcome.status ? `Chaos: ${outcome.status}` : `Chaos: ${outcome.kind}`,
    enabled: true,
    scope: { type: 'global' },
    engine,
    match: { url: '', matchType: 'contains', methods: [] },
    mode: 'modify',
    response: { headers: [marker], body: { type: 'none' } },
    delayMs: outcome.delayMs,
    createdAt: 0,
    updatedAt: 0,
  };
  switch (outcome.kind) {
    case 'failure':
      return { ...base, mode: 'fail', failureReason: 'failed' };
    case 'serverError':
    case 'tooManyRequests':
      return {
        ...base,
        mode: 'mock',
        response: {
          status: outcome.status,
          headers: [
            { name: 'Content-Type', value: 'application/json' },
            marker,
            ...(outcome.kind === 'tooManyRequests' ? [{ name: 'Retry-After', value: '1' }] : []),
          ],
          body: { type: 'replace', content: JSON.stringify({ error: 'WebHuttBr chaos', status: outcome.status }) },
        },
      };
    case 'truncate':
      // Tira os últimos N caracteres (o JSON fica quebrado, como numa conexão cortada).
      return { ...base, response: { headers: [marker], body: { type: 'regex', pattern: `[\\s\\S]{1,${outcome.truncateChars ?? 16}}$`, flags: '', replacement: '' } } };
    default:
      return base;
  }
}

/**
 * Parte da URL que entra no sorteio com semente: caminho e query, sem o host. Assim a mesma semente
 * reproduz as mesmas falhas em localhost, homologação ou produção (e em qualquer porta).
 */
export function getChaosUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/**
 * Sorteador de uma página (ou aba, no CDP): guarda quantas vezes cada método+URL apareceu, para o
 * sorteio com semente ser reproduzível. Devolve a regra temporária ou undefined (segue normal).
 */
export function createChaosPicker(settings: ChaosSettings, engine: Rule['engine']): (method: string, url: string) => Rule | undefined {
  const occurrences = new Map<string, number>();
  const seed = settings.seed.trim();
  return (method, url) => {
    if (isUrlExceptedFromChaos(url, settings.exceptions)) return undefined;
    const key = `${method.toUpperCase()} ${getChaosUrlKey(url)}`;
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const random = seed ? createSeededRandom(hashChaosSeed(`${seed}|${key}|${occurrence}`)) : Math.random;
    const outcome = rollChaosOutcome(settings, random);
    return outcome ? buildChaosRule(outcome, engine) : undefined;
  };
}

/**
 * Caos × Map Remote. O Map Remote vira regra sintética no FIM da lista (depois das do usuário):
 * casar com ele não é "uma regra pegou a chamada", só "a chamada vai para outro host". Então:
 * - regra do usuário casou → o caos não age (vale a regra);
 * - só o Map Remote casou → o caos sorteia igual: falha/5xx/429 respondem sem a requisição sair
 *   (o destino não importa); atraso e truncada continuam indo para o host mapeado (a regra do caos
 *   leva o redirecionamento do Map Remote);
 * - o caos não sorteou nada → vale o Map Remote.
 * `matched` é a regra que o casamento achou (undefined = nenhuma).
 */
export function pickChaosOverMatchedRule<T extends Pick<Rule, 'id' | 'request'>, C extends Pick<Rule, 'mode' | 'request'>>(
  matched: T | undefined,
  pickChaosRule: (() => C | undefined) | undefined,
): T | C | undefined {
  if (matched && !isMapRemoteRuleId(matched.id)) return matched;
  const chaosRule = pickChaosRule?.();
  if (!chaosRule) return matched;
  return matched && chaosRule.mode === 'modify' ? { ...chaosRule, request: matched.request } : chaosRule;
}
