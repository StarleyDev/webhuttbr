/**
 * Replay offline: transforma uma gravação da Escuta num grupo de regras de mock que devolve cada
 * resposta gravada (status, headers e body), casando por método + URL exata (+ body, opcional,
 * para POST/GraphQL). Chamadas repetidas viram uma sequência de respostas na ordem gravada; no modo
 * estrito, o que não foi gravado falha como sem rede. Puro (sem DOM, chrome.* nem i18n): os nomes
 * das regras vêm de quem chama.
 */
import { getMockableResponseHeaders, isPageEngineResourceType } from './capture-to-rule';
import { getGraphqlOperationNames } from './request-transform';
import { maskSensitiveHeaders, maskSensitiveText } from './sensitive-data';
import { createEmptyRule } from './storage';
import type {
  BodyAction, CapturedExchange, CapturedExchangeBodies, HeaderEntry, ResponseSequenceStep, Rule, RuleEngine,
} from './types';

/** Resposta maior que isso fica de fora do replay (as regras vivem no chrome.storage.local, de 10 MB). */
export const REPLAY_RESPONSE_SIZE_LIMIT = 512 * 1024;
/** Soma dos bodies do replay; o que passar fica de fora (com aviso). */
export const REPLAY_TOTAL_SIZE_LIMIT = 3 * 1024 * 1024;
/** Mais regras que isso vira bagunça na lista (mesmo limite do HAR). */
export const REPLAY_RULE_LIMIT = 500;
/** Body da requisição maior que isso não entra no casamento (só método + URL). */
export const REPLAY_BODY_MATCH_LIMIT = 4096;

export interface ReplaySource {
  exchange: CapturedExchange;
  bodies?: CapturedExchangeBodies;
}

export interface ReplayOptions {
  groupId: string;
  /** `page`: só fetch/XHR (o resto fica de fora). `cdp`: tudo (documento, scripts, imagens com body). */
  engine: RuleEngine;
  /** Estrito: o que não foi gravado (nas mesmas origens) falha como sem rede. Senão, passa para o servidor. */
  isStrict: boolean;
  /** Casa também pelo body da requisição (POST com bodies diferentes na mesma URL). */
  isBodyMatched: boolean;
  /** Máscara LGPD nos bodies e headers das respostas guardadas nas regras. */
  isMasked: boolean;
  /** Nome da regra de cada requisição (`GET /api/users`). */
  getRuleName: (method: string, url: string) => string;
  /** Nome da regra que falha o resto de uma origem (modo estrito). */
  getStrictRuleName: (origin: string) => string;
}

export interface ReplayReport {
  /** Requisições gravadas que viraram resposta do replay. */
  replayedCount: number;
  /** Regras de requisição (sem as de "falhar o resto"). */
  requestRuleCount: number;
  /** Regras com mais de uma resposta (chamadas repetidas em sequência). */
  sequenceRuleCount: number;
  skippedStreamCount: number;
  skippedNoResponseCount: number;
  /** Binário sem body guardado (imagem, fonte…). */
  skippedBinaryCount: number;
  /** Documento, script, CSS… com o motor página (só fetch/XHR). */
  skippedEngineCount: number;
  /** Resposta grande demais ou acima do total. */
  skippedLargeCount: number;
  /** Requisições além do limite de regras. */
  skippedRuleLimitCount: number;
  /** Respostas cortadas na gravação (o replay devolve só o pedaço gravado). */
  truncatedCount: number;
  /** Respostas com data/hora no body (o replay devolve o valor gravado, não o de agora). */
  timestampResponseCount: number;
  totalBodySize: number;
  origins: string[];
}

export interface ReplayBuildResult {
  rules: Rule[];
  report: ReplayReport;
}

interface ReplayResponse {
  status: number;
  headers: HeaderEntry[];
  body: BodyAction;
}

interface ReplayRequestGroup {
  method: string;
  url: string;
  graphqlOperation?: string;
  bodyContains?: string;
  engine: RuleEngine;
  responses: ReplayResponse[];
}

const ISO_DATE_TIME_IN_TEXT = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

function getOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** O body tem data/hora (ISO no texto ou epoch em milissegundos de 2017 em diante)? */
export function hasTimestampInBody(text: string): boolean {
  return ISO_DATE_TIME_IN_TEXT.test(text) || /[:\s]1[5-9]\d{11}\b/.test(text);
}

function getResponseBody(
  exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, isMasked: boolean,
): { body: BodyAction; size: number; text?: string } | undefined {
  const response = exchange.response!;
  if (bodies?.responseBodyBase64 !== undefined) {
    return {
      body: { type: 'file', name: 'replay.bin', mimeType: response.mimeType || 'application/octet-stream', dataBase64: bodies.responseBodyBase64 },
      size: bodies.responseBodyBase64.length,
    };
  }
  if (bodies?.responseBody !== undefined) {
    const text = isMasked ? maskSensitiveText(bodies.responseBody) : bodies.responseBody;
    return { body: { type: 'replace', content: text }, size: text.length, text };
  }
  // Sem body guardado: só serve se a resposta não tinha body (204, 304, redirecionamento, HEAD).
  const hasNoBody = response.status === 204 || response.status === 304 || (response.status >= 300 && response.status < 400)
    || exchange.request.method === 'HEAD' || response.size === 0;
  if (response.isBinary && !hasNoBody) return undefined;
  return { body: { type: 'replace', content: '' }, size: 0 };
}

function isSameResponse(a: ReplayResponse, b: ReplayResponse): boolean {
  return a.status === b.status && JSON.stringify(a.body) === JSON.stringify(b.body);
}

/** Mais condições = mais específica (vem antes: a primeira regra que casa é a que vale). */
function getSpecificity(group: ReplayRequestGroup): number {
  return (group.bodyContains ? 2 : 0) + (group.graphqlOperation ? 1 : 0);
}

/** Regras do replay a partir das trocas gravadas (na ordem em que aconteceram). */
export function buildReplayRules(sources: ReplaySource[], options: ReplayOptions): ReplayBuildResult {
  const report: ReplayReport = {
    replayedCount: 0, requestRuleCount: 0, sequenceRuleCount: 0, skippedStreamCount: 0, skippedNoResponseCount: 0,
    skippedBinaryCount: 0, skippedEngineCount: 0, skippedLargeCount: 0, skippedRuleLimitCount: 0, truncatedCount: 0,
    timestampResponseCount: 0, totalBodySize: 0, origins: [],
  };
  const groups = new Map<string, ReplayRequestGroup>();
  const ordered = [...sources].sort((a, b) => a.exchange.startedAt - b.exchange.startedAt);

  for (const { exchange, bodies } of ordered) {
    const origin = getOrigin(exchange.request.url);
    if (!origin) continue;
    if (exchange.stream) {
      report.skippedStreamCount++;
      continue;
    }
    if (!exchange.response || exchange.response.status < 100) {
      report.skippedNoResponseCount++;
      continue;
    }
    if (options.engine === 'page' && !isPageEngineResourceType(exchange.resourceType)) {
      report.skippedEngineCount++;
      continue;
    }
    const responseBody = getResponseBody(exchange, bodies, options.isMasked);
    if (!responseBody) {
      report.skippedBinaryCount++;
      continue;
    }
    if (responseBody.size > REPLAY_RESPONSE_SIZE_LIMIT || report.totalBodySize + responseBody.size > REPLAY_TOTAL_SIZE_LIMIT) {
      report.skippedLargeCount++;
      continue;
    }

    const method = exchange.request.method.toUpperCase();
    const url = exchange.request.url;
    const requestBody = bodies?.requestBody;
    const operationNames = requestBody !== undefined || url.includes('?') ? getGraphqlOperationNames(url, requestBody) : [];
    const graphqlOperation = operationNames.length === 1 ? operationNames[0] : undefined;
    const bodyContains = options.isBodyMatched && requestBody && requestBody.length <= REPLAY_BODY_MATCH_LIMIT ? requestBody : undefined;
    const key = [method, url, graphqlOperation ?? '', bodyContains ?? ''].join('\u0000');

    let group = groups.get(key);
    if (!group) {
      if (groups.size >= REPLAY_RULE_LIMIT) {
        report.skippedRuleLimitCount++;
        continue;
      }
      group = { method, url, graphqlOperation, bodyContains, engine: options.engine, responses: [] };
      groups.set(key, group);
    }
    const headers = getMockableResponseHeaders(exchange.response.headers);
    group.responses.push({
      status: exchange.response.status,
      headers: options.isMasked ? maskSensitiveHeaders(headers) : headers,
      body: responseBody.body,
    });
    report.replayedCount++;
    report.totalBodySize += responseBody.size;
    if (exchange.response.bodyTruncated) report.truncatedCount++;
    if (responseBody.text && hasTimestampInBody(responseBody.text)) report.timestampResponseCount++;
    if (!report.origins.includes(origin)) report.origins.push(origin);
  }

  const sortedGroups = [...groups.values()]
    .map((group, index) => ({ group, index }))
    .sort((a, b) => getSpecificity(b.group) - getSpecificity(a.group) || a.index - b.index)
    .map(({ group }) => group);

  const rules: Rule[] = sortedGroups.map((group) => {
    const [first, ...rest] = group.responses;
    const isAlwaysSame = rest.every((response) => isSameResponse(first, response));
    const steps: ResponseSequenceStep[] = isAlwaysSame ? [] : rest.map((response) => ({
      mode: 'mock', status: response.status, body: response.body, delayMs: 0,
    }));
    if (steps.length) report.sequenceRuleCount++;
    return createEmptyRule({
      name: options.getRuleName(group.method, group.url),
      groupId: options.groupId,
      engine: group.engine,
      match: {
        url: group.url, matchType: 'equals', methods: [group.method],
        ...(group.graphqlOperation ? { graphqlOperation: group.graphqlOperation } : {}),
        ...(group.bodyContains ? { bodyContains: group.bodyContains } : {}),
      },
      mode: 'mock',
      response: { status: first.status, headers: first.headers, body: first.body },
      // Depois da última resposta gravada, repete a última (como o servidor no estado final).
      ...(steps.length ? { sequence: { steps, loop: false } } : {}),
    });
  });
  report.requestRuleCount = rules.length;

  if (options.isStrict) {
    for (const origin of report.origins) {
      rules.push(createEmptyRule({
        name: options.getStrictRuleName(origin),
        groupId: options.groupId,
        engine: options.engine,
        match: { url: `${origin}/`, matchType: 'startsWith', methods: [] },
        mode: 'fail',
        failureReason: 'offline',
      }));
    }
  }
  return { rules, report };
}

/** Motor sugerido: CDP quando a gravação tem documento/script/CSS com body (o motor página só pega fetch/XHR). */
export function getSuggestedReplayEngine(sources: ReplaySource[]): RuleEngine {
  return sources.some(({ exchange }) => exchange.response && !exchange.stream && !isPageEngineResourceType(exchange.resourceType))
    ? 'cdp'
    : 'page';
}

/** Gravação tem algum body de requisição (o "casar pelo body" faz diferença)? */
export function hasRequestBodies(sources: ReplaySource[]): boolean {
  return sources.some(({ bodies }) => !!bodies?.requestBody);
}
