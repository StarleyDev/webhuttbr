/**
 * Relatório de bug em um clique: o modelo dos dados juntados de uma aba (tráfego, console, regras,
 * ambiente, asserções), a máscara LGPD sobre tudo e a montagem do Markdown (para colar no Jira e no
 * Azure DevOps) e dos arquivos do .zip. Só contas puras; quem junta os dados é src/bug-report/.
 */
import { buildHarFromExchanges } from './har-export';
import { t } from './i18n';
import { maskCapturedExchange, maskCapturedExchangeBodies, maskSensitiveText } from './sensitive-data';
import type { SessionConsoleEntry, SessionNetworkEntry } from './session-recording';
import type { CapturedExchange, CapturedExchangeBodies, HeaderEntry } from './types';
import { NETWORK_FAILURE_ERROR } from './types';
import type { ZipFileEntry } from './zip';

/** Linhas por lista no Markdown (o .zip leva tudo). */
export const BUG_REPORT_MARKDOWN_LIST_LIMIT = 30;
/** Texto de uma mensagem do console no Markdown. */
const CONSOLE_LINE_LIMIT = 300;

export const BUG_REPORT_FILE_NAMES = {
  report: 'RELATORIO.md',
  har: 'trafego.har',
  screenshot: 'print.png',
  console: 'console.txt',
  rules: 'regras-ativas.json',
} as const;

/** Partes que o usuário marca para incluir. */
export interface BugReportInclusions {
  steps: boolean;
  console: boolean;
  failedRequests: boolean;
  rules: boolean;
  environment: boolean;
  assertions: boolean;
  har: boolean;
  screenshot: boolean;
}

export const DEFAULT_BUG_REPORT_INCLUSIONS: BugReportInclusions = {
  steps: true, console: true, failedRequests: true, rules: true, environment: true, assertions: true, har: true, screenshot: true,
};

export interface BugReportRule {
  name: string;
  groupName?: string;
  mode: string;
  engine: string;
  urlPattern: string;
  matchType: string;
}

export interface BugReportFailedRequest {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  error?: string;
  durationMs?: number;
  appliedRuleName?: string;
}

export interface BugReportAssertionFailure {
  assertionName: string;
  method: string;
  url: string;
  reasons: string[];
}

export interface BugReportEnvironment {
  pageUrl: string;
  pageTitle: string;
  browser: string;
  os: string;
  extensionVersion: string;
  /** Extensão ligada (botão geral do popup). */
  isExtensionEnabled: boolean;
  activeEnvironmentName?: string;
  activeEnvironmentVariables?: HeaderEntry[];
  generatedAt: number;
}

/** De onde vieram as mensagens do console: sessão gravada da aba, ou nenhuma (não estava gravando). */
export type BugReportConsoleSource = 'session' | 'none';

export interface BugReportData {
  summary: string;
  expected: string;
  obtained: string;
  /** Um passo por linha (vem da sessão gravada e o usuário pode editar). */
  steps: string;
  environment: BugReportEnvironment;
  rules: BugReportRule[];
  failedRequests: BugReportFailedRequest[];
  assertionFailures: BugReportAssertionFailure[];
  consoleEntries: SessionConsoleEntry[];
  consoleSource: BugReportConsoleSource;
  /** Requisições que vão no HAR. */
  exchanges: CapturedExchange[];
  bodiesById: Map<string, CapturedExchangeBodies>;
}

// ───────────────────────────── juntar ─────────────────────────────

export function isConsoleEntryProblem(entry: SessionConsoleEntry): boolean {
  return entry.level === 'error' || entry.level === 'warn' || entry.source !== 'console';
}

/** Requisição com erro: 4xx, 5xx ou falha sem resposta. */
export function isExchangeFailed(exchange: CapturedExchange): boolean {
  return !!exchange.error || (exchange.response?.status ?? 0) >= 400;
}

export function getFailedRequests(exchanges: CapturedExchange[]): BugReportFailedRequest[] {
  return exchanges.filter((exchange) => !exchange.stream && isExchangeFailed(exchange)).map((exchange) => ({
    method: exchange.request.method,
    url: exchange.request.url,
    status: exchange.response?.status,
    statusText: exchange.response?.statusText,
    error: exchange.error === NETWORK_FAILURE_ERROR ? t('listen.networkFailure') : exchange.error,
    durationMs: exchange.durationMs,
    appliedRuleName: exchange.appliedRuleName,
  }));
}

/**
 * Requisições da sessão gravada no formato da Escuta (para o HAR quando a aba não estava na Escuta).
 * Os bodies já vêm cortados no limite da sessão.
 */
export function convertSessionNetworkToExchanges(
  network: SessionNetworkEntry[], tabId: number,
): { exchanges: CapturedExchange[]; bodiesById: Map<string, CapturedExchangeBodies> } {
  const bodiesById = new Map<string, CapturedExchangeBodies>();
  const exchanges = network.map((entry): CapturedExchange => {
    if (entry.requestBody !== undefined || entry.responseBody !== undefined) {
      bodiesById.set(entry.id, { id: entry.id, requestBody: entry.requestBody, responseBody: entry.responseBody });
    }
    return {
      id: entry.id,
      tabId,
      source: entry.source,
      resourceType: entry.resourceType,
      startedAt: entry.startedAt,
      durationMs: entry.durationMs,
      request: { url: entry.url, method: entry.method, headers: entry.requestHeaders, hasBody: entry.requestBody !== undefined },
      ...(entry.status !== undefined ? {
        response: {
          status: entry.status,
          statusText: entry.statusText ?? '',
          headers: entry.responseHeaders ?? [],
          mimeType: entry.mimeType ?? '',
          size: entry.size,
          hasBody: entry.responseBody !== undefined,
          isBinary: false,
          bodyTruncated: !!entry.bodyTruncated,
        },
      } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.appliedRuleName ? { appliedRuleName: entry.appliedRuleName } : {}),
    };
  });
  return { exchanges, bodiesById };
}

// ───────────────────────────── máscara LGPD ─────────────────────────────

/** Tudo que sai do relatório com CPF, tokens e credenciais mascarados (textos do usuário inclusive). */
export function maskBugReportData(data: BugReportData): BugReportData {
  const mask = maskSensitiveText;
  const bodiesById = new Map<string, CapturedExchangeBodies>();
  for (const [id, bodies] of data.bodiesById) bodiesById.set(id, maskCapturedExchangeBodies(bodies));
  return {
    ...data,
    summary: mask(data.summary),
    expected: mask(data.expected),
    obtained: mask(data.obtained),
    steps: mask(data.steps),
    environment: {
      ...data.environment,
      pageUrl: mask(data.environment.pageUrl),
      pageTitle: mask(data.environment.pageTitle),
      activeEnvironmentVariables: data.environment.activeEnvironmentVariables?.map((v) => ({ name: v.name, value: mask(v.value) })),
    },
    rules: data.rules.map((rule) => ({ ...rule, urlPattern: mask(rule.urlPattern) })),
    failedRequests: data.failedRequests.map((request) => ({ ...request, url: mask(request.url), error: request.error && mask(request.error) })),
    assertionFailures: data.assertionFailures.map((failure) => ({
      ...failure, url: mask(failure.url), reasons: failure.reasons.map(mask),
    })),
    consoleEntries: data.consoleEntries.map((entry) => ({ ...entry, text: mask(entry.text) })),
    exchanges: data.exchanges.map(maskCapturedExchange),
    bodiesById,
  };
}

// ───────────────────────────── Markdown ─────────────────────────────

/** Texto numa célula de tabela: sem quebra de linha e com `|` escapado. */
export function escapeMarkdownTableCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

/** Código inline que aguenta crases no texto (usa uma cerca maior que a maior sequência de crases). */
export function formatMarkdownInlineCode(text: string): string {
  const clean = text.replace(/\r?\n/g, ' ');
  const longestRun = Math.max(0, ...[...clean.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longestRun + 1);
  const padding = clean.startsWith('`') || clean.endsWith('`') ? ' ' : '';
  return `${fence}${padding}${clean}${padding}${fence}`;
}

function formatTimeOfDay(timestamp: number): string {
  return new Date(timestamp).toTimeString().slice(0, 8);
}

function cutLine(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** Passos: uma linha por passo, numerados (linhas já numeradas ou com marcador perdem o prefixo). */
function formatStepsList(steps: string): string[] {
  return steps.split(/\r?\n/).map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean)
    .map((line, index) => `${index + 1}. ${line}`);
}

function getPlaceholder(text: string, placeholderKey: Parameters<typeof t>[0]): string {
  return text.trim() || `_${t(placeholderKey)}_`;
}

function getMoreLine(total: number): string[] {
  return total > BUG_REPORT_MARKDOWN_LIST_LIMIT ? [`_${t('bugReport.mdMore', { count: total - BUG_REPORT_MARKDOWN_LIST_LIMIT })}_`] : [];
}

function getFailedRequestStatus(request: BugReportFailedRequest): string {
  if (request.status !== undefined) return `${request.status}${request.statusText ? ` ${request.statusText}` : ''}`;
  return request.error ? `${t('bugReport.mdFailed')} (${request.error})` : t('bugReport.mdFailed');
}

function buildConsoleLines(data: BugReportData): string[] {
  if (data.consoleSource === 'none') return [`_${t('bugReport.mdConsoleNoSession')}_`];
  const problems = data.consoleEntries.filter(isConsoleEntryProblem);
  if (problems.length === 0) return [`_${t('bugReport.mdConsoleEmpty')}_`];
  return [
    ...problems.slice(0, BUG_REPORT_MARKDOWN_LIST_LIMIT).map((entry) => {
      const level = entry.source === 'console' ? entry.level : entry.source;
      return `- ${formatMarkdownInlineCode(`[${level} ${formatTimeOfDay(entry.at)}]`)} ${formatMarkdownInlineCode(cutLine(entry.text, CONSOLE_LINE_LIMIT))}`;
    }),
    ...getMoreLine(problems.length),
  ];
}

export interface BugReportMarkdownOptions {
  /** Arquivos que vão no .zip (lista "Anexos"); vazio = texto para colar, sem anexos. */
  attachments?: string[];
}

/**
 * Markdown do relatório (seções Resumo, Passos, Esperado, Obtido, Ambiente, Requisições com erro,
 * Regras ativas). Funciona colado no Jira Cloud e no Azure DevOps (títulos, listas e tabelas).
 * `data` já deve vir mascarado se a Máscara LGPD estiver ligada.
 */
export function buildBugReportMarkdown(
  data: BugReportData, include: BugReportInclusions, { attachments = [] }: BugReportMarkdownOptions = {},
): string {
  const lines: string[] = [];
  const title = data.summary.trim().split(/\r?\n/)[0] || data.environment.pageTitle || data.environment.pageUrl;
  lines.push(`# ${t('bugReport.mdTitle', { title: cutLine(title, 120) })}`, '');

  lines.push(`## ${t('bugReport.mdSummary')}`, '', getPlaceholder(data.summary, 'bugReport.mdSummaryPlaceholder'), '');

  lines.push(`## ${t('bugReport.mdSteps')}`, '');
  const steps = include.steps ? formatStepsList(data.steps) : [];
  lines.push(...(steps.length ? steps : [`_${t('bugReport.mdStepsPlaceholder')}_`]), '');

  lines.push(`## ${t('bugReport.mdExpected')}`, '', getPlaceholder(data.expected, 'bugReport.mdExpectedPlaceholder'), '');

  lines.push(`## ${t('bugReport.mdObtained')}`, '', getPlaceholder(data.obtained, 'bugReport.mdObtainedPlaceholder'), '');
  if (include.console) {
    const count = data.consoleEntries.filter(isConsoleEntryProblem).length;
    // Sem sessão gravada, "(0)" diria que não houve erro: o título vai sem contagem.
    const title = data.consoleSource === 'none' ? t('bugReport.mdConsoleTitle') : t('bugReport.mdConsole', { count });
    lines.push(`**${title}**`, '', ...buildConsoleLines(data), '');
  }
  if (include.assertions && data.assertionFailures.length) {
    lines.push(`**${t('bugReport.mdAssertions', { count: data.assertionFailures.length })}**`, '');
    lines.push(...data.assertionFailures.slice(0, BUG_REPORT_MARKDOWN_LIST_LIMIT).map((failure) =>
      `- **${escapeMarkdownTableCell(failure.assertionName)}** — ${failure.method} ${formatMarkdownInlineCode(failure.url)}: ${failure.reasons.join('; ')}`));
    lines.push(...getMoreLine(data.assertionFailures.length), '');
  }

  lines.push(`## ${t('bugReport.mdEnvironment')}`, '');
  const env = data.environment;
  lines.push(`- **URL:** ${formatMarkdownInlineCode(env.pageUrl)}`);
  if (env.pageTitle) lines.push(`- **${t('bugReport.mdPageTitle')}:** ${escapeMarkdownTableCell(env.pageTitle)}`);
  lines.push(`- **${t('bugReport.mdBrowser')}:** ${env.browser}`);
  lines.push(`- **${t('bugReport.mdOs')}:** ${env.os}`);
  lines.push(`- **${t('bugReport.mdExtension')}:** WebHuttBr ${env.extensionVersion}${env.isExtensionEnabled ? '' : ` (${t('bugReport.mdExtensionOff')})`}`);
  if (include.environment) {
    const variables = env.activeEnvironmentVariables?.filter((v) => v.name.trim()) ?? [];
    lines.push(`- **${t('bugReport.mdActiveEnvironment')}:** ${env.activeEnvironmentName ?? t('bugReport.mdNoEnvironment')}`);
    for (const variable of variables) lines.push(`  - ${formatMarkdownInlineCode(`${variable.name} = ${variable.value}`)}`);
  }
  lines.push(`- **${t('bugReport.mdGeneratedAt')}:** ${new Date(env.generatedAt).toISOString()}`, '');

  if (include.failedRequests) {
    lines.push(`## ${t('bugReport.mdFailedRequests', { count: data.failedRequests.length })}`, '');
    if (data.failedRequests.length === 0) {
      lines.push(`_${t(data.exchanges.length ? 'bugReport.mdNoFailedRequests' : 'bugReport.mdNoTraffic')}_`, '');
    } else {
      lines.push(`| ${t('bugReport.mdMethod')} | Status | URL | ${t('bugReport.mdDuration')} |`, '| --- | --- | --- | --- |');
      for (const request of data.failedRequests.slice(0, BUG_REPORT_MARKDOWN_LIST_LIMIT)) {
        const rule = request.appliedRuleName ? ` (${t('bugReport.mdChangedByRule', { name: request.appliedRuleName })})` : '';
        lines.push(`| ${request.method} | ${escapeMarkdownTableCell(getFailedRequestStatus(request))} | ${escapeMarkdownTableCell(request.url)}${escapeMarkdownTableCell(rule)} | ${request.durationMs ?? '?'} ms |`);
      }
      lines.push(...getMoreLine(data.failedRequests.length), '');
    }
  }

  if (include.rules) {
    lines.push(`## ${t('bugReport.mdRules', { count: data.rules.length })}`, '');
    if (data.rules.length === 0) lines.push(`_${t('bugReport.mdNoRules')}_`);
    for (const rule of data.rules) {
      const group = rule.groupName ? ` · ${t('bugReport.mdGroup', { name: rule.groupName })}` : '';
      lines.push(`- **${escapeMarkdownTableCell(rule.name)}**${group} · ${rule.mode} · ${rule.engine} · ${rule.matchType} ${formatMarkdownInlineCode(rule.urlPattern || '*')}`);
    }
    lines.push('');
  }

  if (attachments.length) {
    lines.push(`## ${t('bugReport.mdAttachments')}`, '', ...attachments.map((name) => `- ${formatMarkdownInlineCode(name)}`), '');
  }
  lines.push('---', `_${t('bugReport.mdFooter')}_`);
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

/** console.txt: todas as mensagens gravadas (não só os erros), uma por bloco. */
export function buildBugReportConsoleText(entries: SessionConsoleEntry[]): string {
  return entries.map((entry) => {
    const level = entry.source === 'console' ? entry.level : entry.source;
    return `[${new Date(entry.at).toISOString()}] ${level.toUpperCase()}: ${entry.text}`;
  }).join('\n');
}

/**
 * Arquivos do .zip: RELATORIO.md sempre; HAR, print, console e regras conforme marcados e
 * disponíveis. `data` já deve vir mascarado quando a Máscara LGPD estiver ligada.
 */
export function buildBugReportZipEntries(
  data: BugReportData,
  include: BugReportInclusions,
  extras: { screenshotPng?: Uint8Array; rulesJson?: unknown; creatorVersion: string },
): ZipFileEntry[] {
  const files: ZipFileEntry[] = [];
  const modifiedAt = new Date(data.environment.generatedAt);
  const httpExchanges = data.exchanges.filter((exchange) => !exchange.stream);
  if (include.har && httpExchanges.length) {
    const har = buildHarFromExchanges(httpExchanges, data.bodiesById, extras.creatorVersion);
    files.push({ name: BUG_REPORT_FILE_NAMES.har, data: JSON.stringify(har, null, 2), modifiedAt });
  }
  if (include.screenshot && extras.screenshotPng) files.push({ name: BUG_REPORT_FILE_NAMES.screenshot, data: extras.screenshotPng, modifiedAt });
  if (include.console && data.consoleEntries.length) {
    files.push({ name: BUG_REPORT_FILE_NAMES.console, data: buildBugReportConsoleText(data.consoleEntries), modifiedAt });
  }
  if (include.rules && extras.rulesJson !== undefined && data.rules.length) {
    files.push({ name: BUG_REPORT_FILE_NAMES.rules, data: JSON.stringify(extras.rulesJson, null, 2), modifiedAt });
  }
  const markdown = buildBugReportMarkdown(data, include, { attachments: files.map((file) => file.name) });
  return [{ name: BUG_REPORT_FILE_NAMES.report, data: markdown, modifiedAt }, ...files];
}
