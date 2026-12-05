/**
 * IA local (Gemini Nano, Prompt API) para explicar uma falha da Escuta e resumir uma sessão gravada.
 * A disponibilidade e a API vêm de ai-mock.ts (mesmo modelo, mesmas regras): tudo roda no computador,
 * nada sai da máquina. Mesmo assim os dados vão MASCARADOS (máscara LGPD sempre ligada aqui): o texto
 * que o modelo devolve pode ser copiado para um chamado.
 *
 * Prompts em inglês (o Gemini Nano declara só en/es/ja/de/fr), pedindo a resposta no idioma da
 * extensão. A resposta vem em seções com rótulo fixo (EXPLANATION:, SUGGESTION:…), separadas aqui.
 */
import type { LanguageModelApi } from './ai-mock';
import { isConsoleEntryProblem } from './bug-report';
import { maskSensitiveHeaders, maskSensitiveText, maskSensitiveUrl } from './sensitive-data';
import { getSessionUserActions } from './session-actions';
import type { SessionData, SessionNetworkEntry } from './session-recording';
import { STORAGE_KEYS } from './storage';
import { NETWORK_FAILURE_ERROR, type CapturedExchange, type CapturedExchangeBodies, type HeaderEntry, type Language } from './types';

/** Mesmas opções do "Gerar mock com IA" (availability() e create() precisam ser iguais). */
const LANGUAGE_MODEL_OPTIONS = {
  expectedInputs: [{ type: 'text' as const, languages: ['en'] }],
  expectedOutputs: [{ type: 'text' as const, languages: ['en'] }],
};

/** O contexto do Gemini Nano é pequeno: o prompt inteiro fica abaixo disto. */
export const LOCAL_AI_PROMPT_MAX_CHARS = 6000;
const RESPONSE_BODY_SNIPPET_CHARS = 1500;
const REQUEST_BODY_SNIPPET_CHARS = 500;
const SESSION_NETWORK_LIMIT = 25;
const SESSION_CONSOLE_LIMIT = 12;
const SESSION_TEXT_LIMIT = 160;

/** Headers que ajudam a explicar uma falha (o resto é ruído para o modelo). */
const RELEVANT_REQUEST_HEADERS = new Set(['content-type', 'accept', 'origin', 'referer', 'authorization', 'cookie', 'x-api-key', 'x-requested-with']);
const RELEVANT_RESPONSE_HEADERS = new Set([
  'content-type', 'www-authenticate', 'retry-after', 'location', 'allow', 'access-control-allow-origin', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-allow-credentials', 'x-request-id', 'x-correlation-id', 'x-ratelimit-remaining',
  'cache-control', 'server', 'via',
]);

export function getAnswerLanguageName(language: Language): string {
  return language === 'pt-BR' ? 'Brazilian Portuguese' : 'English';
}

function cutText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

/** Headers relevantes, mascarados (credencial vira ••••••: o modelo só sabe que ela existe). */
export function getRelevantHeaders(headers: HeaderEntry[], relevantNames: Set<string>): HeaderEntry[] {
  return maskSensitiveHeaders(headers.filter((header) => relevantNames.has(header.name.trim().toLowerCase())));
}

function formatHeaders(headers: HeaderEntry[]): string {
  return headers.length ? headers.map((header) => `  ${header.name}: ${cutText(header.value, 200)}`).join('\n') : '  (none)';
}

// ───────────────────────────── explicar uma falha (Escuta) ─────────────────────────────

/** Vale "Explicar esta falha": status 4xx/5xx ou erro de rede (sem resposta). */
export function isExchangeFailureExplainable(exchange: CapturedExchange): boolean {
  if (exchange.stream) return false;
  return !!exchange.error || !exchange.response || exchange.response.status >= 400;
}

const FAILURE_SYSTEM_PROMPT = [
  'You are a senior web developer helping a QA tester understand a failed HTTP request captured in the browser.',
  'Be concise and practical. Never invent facts that are not supported by the data.',
  'Reply with exactly three labeled sections and nothing else:',
  'EXPLANATION: two or three sentences about the most likely cause.',
  'SUGGESTION: one to three short actions to fix or investigate it.',
  'REPRODUCE: "yes" if creating a mock rule that returns this same response would help to reproduce the problem in the front-end, otherwise "no".',
].join(' ');

/** Prompt de "Explicar esta falha": método, URL, status, headers relevantes e trechos dos bodies, tudo mascarado. */
export function buildFailureExplanationPrompt(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, language: Language): string {
  const response = exchange.response;
  const outcome = exchange.error
    ? `Network error: ${exchange.error === NETWORK_FAILURE_ERROR ? 'the request failed without a response (CORS, DNS, connection refused, blocked or aborted)' : exchange.error}`
    : response ? `Status: ${response.status} ${response.statusText}`.trim() : 'No response was recorded.';
  const lines = [
    `Answer in ${getAnswerLanguageName(language)}.`,
    '',
    `Request: ${exchange.request.method} ${maskSensitiveUrl(exchange.request.url)}`,
    `Resource type: ${exchange.resourceType}`,
    outcome,
    exchange.durationMs !== undefined ? `Duration: ${Math.round(exchange.durationMs)} ms` : '',
    exchange.appliedRuleName ? 'Note: a local mock/override rule changed this response.' : '',
    'Request headers:',
    formatHeaders(getRelevantHeaders(exchange.request.headers, RELEVANT_REQUEST_HEADERS)),
    bodies?.requestBody ? `Request body (start):\n${cutText(maskSensitiveText(bodies.requestBody), REQUEST_BODY_SNIPPET_CHARS)}` : '',
    response ? 'Response headers:' : '',
    response ? formatHeaders(getRelevantHeaders(response.headers, RELEVANT_RESPONSE_HEADERS)) : '',
    response && !response.isBinary && bodies?.responseBody
      ? `Response body (start):\n${cutText(maskSensitiveText(bodies.responseBody), RESPONSE_BODY_SNIPPET_CHARS)}` : '',
  ];
  return cutText(lines.filter((line) => line !== '').join('\n'), LOCAL_AI_PROMPT_MAX_CHARS);
}

export interface FailureExplanation {
  explanation: string;
  suggestion: string;
  /** O modelo achou que um mock com esta resposta ajuda a reproduzir. */
  isMockSuggested: boolean;
}

/** Texto entre um rótulo (`EXPLANATION:`) e o próximo rótulo conhecido. */
function getLabeledSection(raw: string, label: string, allLabels: string[]): string | undefined {
  const others = allLabels.filter((item) => item !== label).join('|');
  const match = new RegExp(`(?:^|\\n)\\s*(?:\\*\\*|#+\\s*)?${label}(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?([\\s\\S]*?)(?=\\n\\s*(?:\\*\\*|#+\\s*)?(?:${others})(?:\\*\\*)?\\s*:|$)`, 'i').exec(raw);
  const text = match?.[1].trim();
  return text || undefined;
}

export function parseFailureExplanation(raw: string): FailureExplanation {
  const labels = ['EXPLANATION', 'SUGGESTION', 'REPRODUCE'];
  const text = raw.trim();
  const explanation = getLabeledSection(text, 'EXPLANATION', labels);
  const suggestion = getLabeledSection(text, 'SUGGESTION', labels) ?? '';
  const reproduce = getLabeledSection(text, 'REPRODUCE', labels) ?? '';
  return {
    // Modelo que ignorou o formato: a resposta inteira vira a explicação.
    explanation: explanation ?? text,
    suggestion,
    isMockSuggested: /^(yes|sim)\b/i.test(reproduce),
  };
}

// ───────────────────────────── resumir uma sessão gravada ─────────────────────────────

const SESSION_SYSTEM_PROMPT = [
  'You turn a recorded browser session (user actions, network requests and console messages) into a bug report draft.',
  'Be concise. Use only what the data shows; do not invent screens or values.',
  'Reply with exactly two labeled sections and nothing else:',
  'SUMMARY: one or two sentences about what the user did and what went wrong (if anything).',
  'STEPS: a numbered list of the steps to reproduce, one per line, starting at "1.".',
].join(' ');

function formatSessionNetworkEntry(entry: SessionNetworkEntry, startedAt: number): string {
  const outcome = entry.error ? `error ${entry.error === NETWORK_FAILURE_ERROR ? 'network failure' : entry.error}` : String(entry.status ?? '?');
  return `  +${Math.max(0, Math.round((entry.startedAt - startedAt) / 1000))}s ${entry.method} ${cutText(maskSensitiveUrl(entry.url), SESSION_TEXT_LIMIT)} → ${outcome}`;
}

/** Requisições que entram no resumo: as que falharam primeiro, depois as demais, até o limite. */
export function getSessionNetworkForSummary(network: SessionNetworkEntry[]): SessionNetworkEntry[] {
  const isFailed = (entry: SessionNetworkEntry) => !!entry.error || (entry.status ?? 0) >= 400;
  const failed = network.filter(isFailed);
  const others = network.filter((entry) => !isFailed(entry) && ['fetch', 'xhr', 'document'].includes(entry.resourceType));
  return [...failed, ...others].slice(0, SESSION_NETWORK_LIMIT).sort((a, b) => a.startedAt - b.startedAt);
}

/** Prompt de "Resumir sessão": ações do usuário, rede e console, mascarados e cortados. */
export function buildSessionSummaryPrompt(data: SessionData, language: Language): string {
  const startedAt = data.meta.startedAt;
  const actions = getSessionUserActions(data.dom);
  const network = getSessionNetworkForSummary(data.network);
  const problems = data.console.filter(isConsoleEntryProblem).slice(0, SESSION_CONSOLE_LIMIT);
  const lines = [
    `Answer in ${getAnswerLanguageName(language)}.`,
    '',
    `Page: ${maskSensitiveText(data.meta.title)} (${maskSensitiveUrl(data.meta.url)})`,
    `Duration: ${Math.round(data.meta.durationMs / 1000)} s`,
    'User actions:',
    actions.length
      ? actions.map((action) => `  +${Math.max(0, Math.round((action.at - startedAt) / 1000))}s ${cutText(maskSensitiveText(action.text), SESSION_TEXT_LIMIT)}`).join('\n')
      : '  (none recorded)',
    `Network requests (${network.length} of ${data.network.length}):`,
    network.length ? network.map((entry) => formatSessionNetworkEntry(entry, startedAt)).join('\n') : '  (none)',
    'Console errors and warnings:',
    problems.length
      ? problems.map((entry) => `  [${entry.level}] ${cutText(maskSensitiveText(entry.text).replace(/\s+/g, ' '), SESSION_TEXT_LIMIT)}`).join('\n')
      : '  (none)',
  ];
  return cutText(lines.join('\n'), LOCAL_AI_PROMPT_MAX_CHARS);
}

export interface SessionAiSummary {
  summary: string;
  /** Um passo por item, sem a numeração. */
  steps: string[];
}

export function parseSessionSummary(raw: string): SessionAiSummary {
  const labels = ['SUMMARY', 'STEPS'];
  const text = raw.trim();
  const summary = getLabeledSection(text, 'SUMMARY', labels);
  const stepsText = getLabeledSection(text, 'STEPS', labels) ?? (summary ? '' : text);
  const steps = stepsText.split('\n')
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim())
    .filter(Boolean);
  return { summary: summary ?? (steps.length ? '' : text), steps };
}

// ───────────────────────────── chamada ao modelo ─────────────────────────────

export interface LocalAiPromptOptions {
  signal?: AbortSignal;
  /** Progresso do download do modelo (0 a 1), quando ele ainda não está no computador. */
  onDownloadProgress?: (loaded: number) => void;
}

/** Cria a sessão (o que baixa o modelo, se preciso: chamar a partir de um clique), pergunta e destrói. */
async function promptLocalAi(api: LanguageModelApi, systemPrompt: string, prompt: string, options: LocalAiPromptOptions): Promise<string> {
  const session = await api.create({
    ...LANGUAGE_MODEL_OPTIONS,
    signal: options.signal,
    initialPrompts: [{ role: 'system', content: systemPrompt }],
    monitor: (monitor) => monitor.addEventListener('downloadprogress', (event) => options.onDownloadProgress?.(event.loaded)),
  });
  try {
    return await session.prompt(prompt, { signal: options.signal });
  } finally {
    session.destroy();
  }
}

export async function explainExchangeFailure(
  api: LanguageModelApi, exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, language: Language, options: LocalAiPromptOptions = {},
): Promise<FailureExplanation> {
  return parseFailureExplanation(await promptLocalAi(api, FAILURE_SYSTEM_PROMPT, buildFailureExplanationPrompt(exchange, bodies, language), options));
}

export async function summarizeRecordedSession(
  api: LanguageModelApi, data: SessionData, language: Language, options: LocalAiPromptOptions = {},
): Promise<SessionAiSummary> {
  return parseSessionSummary(await promptLocalAi(api, SESSION_SYSTEM_PROMPT, buildSessionSummaryPrompt(data, language), options));
}

// ───────────────────────────── resumo guardado para o Relatório de bug ─────────────────────────────

type SessionAiSummaries = Record<string, SessionAiSummary & { createdAt: number }>;

/** Guarda o resumo da sessão (storage.session: some ao fechar o navegador) para o Relatório de bug usar. */
export async function saveSessionAiSummary(sessionId: string, summary: SessionAiSummary): Promise<void> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.sessionAiSummaries);
  const current = (data[STORAGE_KEYS.sessionAiSummaries] as SessionAiSummaries | undefined) ?? {};
  // Só os 10 mais recentes: cada resumo é pequeno, mas a área session tem limite.
  const entries = Object.entries({ ...current, [sessionId]: { ...summary, createdAt: Date.now() } })
    .sort(([, a], [, b]) => b.createdAt - a.createdAt).slice(0, 10);
  await chrome.storage.session.set({ [STORAGE_KEYS.sessionAiSummaries]: Object.fromEntries(entries) });
}

export async function getSessionAiSummary(sessionId: string): Promise<SessionAiSummary | undefined> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.sessionAiSummaries);
  const summary = (data[STORAGE_KEYS.sessionAiSummaries] as SessionAiSummaries | undefined)?.[sessionId];
  if (!summary || typeof summary.summary !== 'string' || !Array.isArray(summary.steps)) return undefined;
  return { summary: summary.summary, steps: summary.steps.filter((step): step is string => typeof step === 'string') };
}
