/**
 * Janela "Relatório de bug" (bug-report.html?tabId=N[&sessionId=X]): junta o que a extensão sabe da
 * aba (tráfego da Escuta, sessão gravada, regras, ambiente, asserções), tira o print, mostra a
 * prévia com o que incluir e gera o .zip ou o Markdown para colar no Jira/Azure DevOps.
 * A Máscara LGPD (Configurações → Privacidade) vale para tudo que sai daqui.
 */
import { applySavedPaletteAndWatchChanges } from '../shared/appearance';
import {
  DEFAULT_BUG_REPORT_INCLUSIONS, buildBugReportMarkdown, buildBugReportZipEntries, convertSessionNetworkToExchanges, getFailedRequests,
  isConsoleEntryProblem, maskBugReportData,
  type BugReportAssertionFailure, type BugReportData, type BugReportInclusions, type BugReportRule,
} from '../shared/bug-report';
import { getCapturedExchangeBodiesByIds, getCapturedExchanges } from '../shared/capture-db';
import { createElement, getElementById, showToast } from '../shared/dom';
import { getCurrentLanguage, loadSavedLanguage, t, translateStaticElements, watchLanguageChanges, type TranslationKey } from '../shared/i18n';
import { createIcon, insertIconsFromDataAttributes } from '../shared/icons';
import { isRuleApplicableToTab } from '../shared/match';
import { applyGroupStateToRules } from '../shared/page-rules';
import { maskRuleCurl } from '../shared/sensitive-data';
import { getSessionUserActions } from '../shared/session-actions';
import { getSessionAiSummary } from '../shared/local-ai';
import { getSessionData, getSessionMetas } from '../shared/session-db';
import type { SessionData } from '../shared/session-recording';
import {
  STORAGE_KEYS, getActiveEnvironment, getGroups, getPrivacySettings, getRules, getSettings, getTrafficAssertions,
} from '../shared/storage';
import { evaluateTrafficAssertions, hasBodyCheck, isAssertionMatchingExchange } from '../shared/traffic-assertions';
import type { CapturedExchange, CapturedExchangeBodies, Rule, TrafficAssertion } from '../shared/types';
import { buildZipArchive } from '../shared/zip';
import { describeAssertionCheck, describeAssertionFailure } from '../panel/assertions-panel';

/** Espera para a aba trocada (painel → aba do bug) aparecer antes do print. */
const TAB_SWITCH_DELAY_MS = 400;

interface CollectedReport {
  tab?: chrome.tabs.Tab;
  session?: SessionData;
  /** De onde veio o tráfego: Escuta (IndexedDB) ou a rede da sessão gravada. */
  trafficSource: 'listen' | 'session' | 'none';
  data: BugReportData;
  rulesForExport: Rule[];
}

let target: { tabId?: number; sessionId?: string } = {};
let collected: CollectedReport | undefined;
let isMaskEnabled = true;
let include: BugReportInclusions = { ...DEFAULT_BUG_REPORT_INCLUSIONS };
let screenshot: { dataUrl?: string; error?: string; isCapturing: boolean } = { isCapturing: false };
/** Textos digitados (sobrevivem ao redesenho e à troca de aba). */
const typed = { summary: '', steps: '', expected: '', obtained: '' };
let previewTimer: number | undefined;

// ───────────────────────────── juntar os dados ─────────────────────────────

/** Navegador, versão e sistema (userAgentData quando existe; o Brave se identifica por navigator.brave). */
async function getBrowserAndOs(): Promise<{ browser: string; os: string }> {
  const platform = await chrome.runtime.getPlatformInfo().catch(() => undefined);
  const fallbackOs = platform ? `${platform.os} ${platform.arch}` : navigator.platform;
  type Brand = { brand: string; version: string };
  const uaData = (navigator as Navigator & {
    userAgentData?: { brands: Brand[]; getHighEntropyValues: (hints: string[]) => Promise<Record<string, unknown>> };
  }).userAgentData;
  if (!uaData) return { browser: navigator.userAgent, os: fallbackOs };
  try {
    const values = await uaData.getHighEntropyValues(['fullVersionList', 'platform', 'platformVersion', 'architecture']);
    const brands = ((values.fullVersionList as Brand[] | undefined) ?? uaData.brands).filter((b) => !/not.?a.?brand/i.test(b.brand));
    const chromium = brands.find((b) => b.brand === 'Chromium');
    const main = brands.find((b) => b.brand !== 'Chromium') ?? chromium;
    // O Brave se apresenta como Chromium/Chrome: só o navigator.brave o identifica.
    const isBrave = 'brave' in navigator;
    const name = isBrave ? 'Brave' : main?.brand ?? 'Chromium';
    const version = (isBrave ? chromium?.version : main?.version) ?? '';
    const engine = !isBrave && chromium && main !== chromium ? ` (Chromium ${chromium.version})` : '';
    const os = [values.platform, values.platformVersion, values.architecture].filter(Boolean).join(' ');
    return { browser: `${name} ${version}${engine}`.trim(), os: os || fallbackOs };
  } catch {
    return { browser: navigator.userAgent, os: fallbackOs };
  }
}

/** Sessão escolhida ou a mais recente da aba. */
async function getReportSession(tabId: number | undefined, sessionId: string | undefined): Promise<SessionData | undefined> {
  const metas = await getSessionMetas().catch(() => []);
  const meta = sessionId ? metas.find((m) => m.id === sessionId) : metas.find((m) => m.tabId === tabId);
  return meta ? getSessionData(meta.id).catch(() => undefined) : undefined;
}

function getAssertionFailures(
  assertions: TrafficAssertion[], exchanges: CapturedExchange[], bodiesById: Map<string, CapturedExchangeBodies>,
): BugReportAssertionFailure[] {
  const enabled = assertions.filter((assertion) => assertion.enabled);
  const failures: BugReportAssertionFailure[] = [];
  for (const exchange of exchanges) {
    if (exchange.stream) continue;
    const matching = enabled.filter((assertion) => isAssertionMatchingExchange(assertion, exchange));
    if (matching.length === 0) continue;
    const bodies = matching.some(hasBodyCheck) ? bodiesById.get(exchange.id) : undefined;
    for (const result of evaluateTrafficAssertions(matching, exchange, bodies)) {
      if (result.failedCount === 0) continue;
      const assertion = matching.find((item) => item.id === result.assertionId);
      const reasons = result.checks.flatMap((checkResult, index) => {
        const check = assertion?.checks[index];
        if (checkResult.passed || !check) return [];
        const reason = describeAssertionFailure(check, checkResult);
        return [reason ? `${describeAssertionCheck(check)} — ${reason}` : describeAssertionCheck(check)];
      });
      failures.push({ assertionName: result.assertionName || t('assertions.unnamed'), method: exchange.request.method, url: exchange.request.url, reasons });
    }
  }
  return failures;
}

async function collectReport(tabId: number | undefined, sessionId: string | undefined): Promise<CollectedReport> {
  const [tab, session, allExchanges, rules, groups, settings, environment, assertions, platform] = await Promise.all([
    tabId === undefined ? undefined : chrome.tabs.get(tabId).catch(() => undefined),
    getReportSession(tabId, sessionId),
    getCapturedExchanges().catch((): CapturedExchange[] => []),
    getRules(), getGroups(), getSettings(), getActiveEnvironment(), getTrafficAssertions(), getBrowserAndOs(),
  ]);
  const reportTabId = tabId ?? session?.meta.tabId ?? -1;
  let exchanges = allExchanges.filter((exchange) => exchange.tabId === reportTabId);
  let bodiesById = new Map<string, CapturedExchangeBodies>();
  let trafficSource: CollectedReport['trafficSource'] = 'none';
  if (exchanges.length) {
    trafficSource = 'listen';
    bodiesById = await getCapturedExchangeBodiesByIds(exchanges.filter((e) => !e.stream).map((e) => e.id)).catch(() => bodiesById);
  } else if (session?.network.length) {
    trafficSource = 'session';
    ({ exchanges, bodiesById } = convertSessionNetworkToExchanges(session.network, reportTabId));
  }

  const pageUrl = tab?.url ?? session?.meta.url ?? '';
  const tabRules = rules.filter((rule) => isRuleApplicableToTab(rule, reportTabId, pageUrl));
  const activeRules = applyGroupStateToRules(tabRules, groups, environment).filter((rule) => rule.enabled);
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const reportRules: BugReportRule[] = activeRules.map((rule) => ({
    name: rule.name,
    groupName: rule.groupId ? groupNames.get(rule.groupId) : undefined,
    mode: rule.mode,
    engine: rule.engine === 'cdp' ? 'CDP' : t('bugReport.enginePage'),
    urlPattern: rule.match.url,
    matchType: rule.match.matchType,
  }));
  // Resumo da IA local ("Resumir sessão" → "Usar no relatório"): passos e resumo dela no lugar dos automáticos.
  const aiSummary = session ? await getSessionAiSummary(session.meta.id).catch(() => undefined) : undefined;
  const steps = aiSummary?.steps.length ? aiSummary.steps.join('\n')
    : session ? getSessionUserActions(session.dom).map((action) => action.text).join('\n') : '';

  return {
    tab,
    session,
    trafficSource,
    rulesForExport: tabRules.filter((rule) => activeRules.some((active) => active.id === rule.id)),
    data: {
      summary: aiSummary?.summary ?? '', expected: '', obtained: '', steps,
      environment: {
        pageUrl,
        pageTitle: tab?.title ?? session?.meta.title ?? '',
        browser: platform.browser,
        os: platform.os,
        extensionVersion: chrome.runtime.getManifest().version,
        isExtensionEnabled: settings.enabled,
        activeEnvironmentName: environment?.name,
        activeEnvironmentVariables: environment?.variables,
        generatedAt: Date.now(),
      },
      rules: reportRules,
      failedRequests: getFailedRequests(exchanges),
      assertionFailures: getAssertionFailures(assertions, exchanges, bodiesById),
      consoleEntries: session?.console ?? [],
      consoleSource: session ? 'session' : 'none',
      exchanges,
      bodiesById,
    },
  };
}

// ───────────────────────────── print da aba ─────────────────────────────

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Print da área visível da aba. O captureVisibleTab pega a aba ativa da janela: se a aba do bug
 * não for a ativa (relatório aberto pelo painel na mesma janela), ela é ativada por um instante e a
 * anterior volta logo depois. Usa a permissão de host que a extensão já tem (<all_urls>).
 */
async function captureTabScreenshot(tabId: number): Promise<string> {
  const tab = await chrome.tabs.get(tabId);
  let previousActiveTabId: number | undefined;
  if (!tab.active) {
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    previousActiveTabId = active?.id;
    await chrome.tabs.update(tabId, { active: true });
    await delay(TAB_SWITCH_DELAY_MS);
  }
  try {
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } finally {
    if (previousActiveTabId !== undefined) await chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => undefined);
  }
}

async function refreshScreenshot(): Promise<void> {
  const tabId = collected?.tab?.id;
  if (tabId === undefined) {
    screenshot = { isCapturing: false, error: t('bugReport.screenshotNoTab') };
    renderBugReport();
    return;
  }
  screenshot = { ...screenshot, isCapturing: true };
  renderScreenshotCard();
  try {
    screenshot = { isCapturing: false, dataUrl: await captureTabScreenshot(tabId) };
  } catch (error) {
    screenshot = { isCapturing: false, error: error instanceof Error ? error.message : String(error) };
  }
  // Sem redesenhar o formulário: o usuário pode estar digitando.
  renderScreenshotCard();
  renderInclusions();
  renderPreview();
}

function convertDataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

// ───────────────────────────── saídas ─────────────────────────────

/** Dados do relatório com o que o usuário digitou e, com a Máscara LGPD, mascarados. */
function getOutputData(): BugReportData | undefined {
  if (!collected) return undefined;
  const data: BugReportData = { ...collected.data, ...typed, environment: { ...collected.data.environment, generatedAt: Date.now() } };
  return isMaskEnabled ? maskBugReportData(data) : data;
}

function getEffectiveInclusions(): BugReportInclusions {
  return { ...include, screenshot: include.screenshot && !!screenshot.dataUrl, har: include.har && !!collected?.data.exchanges.length };
}

function getZipEntries() {
  const data = getOutputData();
  if (!data || !collected) return [];
  const rulesJson = collected.rulesForExport.map((rule) => (isMaskEnabled ? maskRuleCurl(rule) : rule));
  return buildBugReportZipEntries(data, getEffectiveInclusions(), {
    screenshotPng: screenshot.dataUrl ? convertDataUrlToBytes(screenshot.dataUrl) : undefined,
    rulesJson,
    creatorVersion: chrome.runtime.getManifest().version,
  });
}

function getFileStamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

async function downloadBugReportZip(): Promise<void> {
  try {
    const zip = await buildZipArchive(getZipEntries());
    const link = createElement('a', {
      href: URL.createObjectURL(new Blob([zip], { type: 'application/zip' })), download: `webhuttbr-bug-${getFileStamp()}.zip`,
    });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    showToast(t('bugReport.zipDone') + (isMaskEnabled ? ` ${t('privacy.maskedToastSuffix')}` : ''));
  } catch (error) {
    showToast(t('bugReport.zipFailed', { error: String(error) }), 'error');
  }
}

async function copyBugReportMarkdown(): Promise<void> {
  const data = getOutputData();
  if (!data) return;
  try {
    await navigator.clipboard.writeText(buildBugReportMarkdown(data, getEffectiveInclusions()));
    showToast(t('bugReport.markdownCopied') + (isMaskEnabled ? ` ${t('privacy.maskedToastSuffix')}` : ''));
  } catch (error) {
    showToast(t('bugReport.copyFailed', { error: String(error) }), 'error');
  }
}

// ───────────────────────────── tela ─────────────────────────────

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function createTextField(key: keyof typeof typed, labelKey: TranslationKey, placeholderKey: TranslationKey, rows: number): HTMLElement {
  const id = `bug-report-${key}`;
  const control = rows === 1
    ? createElement('input', { id, type: 'text', value: typed[key], placeholder: t(placeholderKey) })
    : createElement('textarea', { id, rows, placeholder: t(placeholderKey) });
  if (control instanceof HTMLTextAreaElement) control.value = typed[key];
  control.addEventListener('input', () => {
    typed[key] = control.value;
    schedulePreviewRender();
  });
  return createElement('label', { class: 'field', for: id }, t(labelKey), control);
}

interface InclusionOption {
  key: keyof BugReportInclusions;
  labelKey: TranslationKey;
  count?: number;
  /** Explicação quando não há o que incluir (a caixa fica desligada). */
  unavailableKey?: TranslationKey;
  helpKey?: TranslationKey;
}

function getInclusionOptions(): InclusionOption[] {
  const report = collected!;
  const data = report.data;
  const consoleProblems = data.consoleEntries.filter(isConsoleEntryProblem).length;
  return [
    { key: 'steps', labelKey: 'bugReport.includeSteps' },
    {
      key: 'screenshot', labelKey: 'bugReport.includeScreenshot',
      unavailableKey: screenshot.dataUrl ? undefined : 'bugReport.screenshotUnavailable',
      helpKey: isMaskEnabled ? 'bugReport.screenshotNotMasked' : undefined,
    },
    {
      key: 'har', labelKey: 'bugReport.includeHar', count: data.exchanges.length,
      unavailableKey: data.exchanges.length ? undefined : 'bugReport.harUnavailable',
      helpKey: report.trafficSource === 'session' ? 'bugReport.harFromSession' : undefined,
    },
    {
      key: 'console', labelKey: 'bugReport.includeConsole', count: data.consoleSource === 'none' ? undefined : consoleProblems,
      helpKey: data.consoleSource === 'none' ? 'bugReport.consoleNoSession' : undefined,
    },
    { key: 'failedRequests', labelKey: 'bugReport.includeFailedRequests', count: data.failedRequests.length },
    { key: 'rules', labelKey: 'bugReport.includeRules', count: data.rules.length },
    { key: 'environment', labelKey: 'bugReport.includeEnvironment' },
    { key: 'assertions', labelKey: 'bugReport.includeAssertions', count: data.assertionFailures.length },
  ];
}

function createInclusionCheckbox(option: InclusionOption): HTMLElement {
  const isAvailable = !option.unavailableKey;
  const id = `bug-report-include-${option.key}`;
  const helpId = `${id}-help`;
  const help = option.unavailableKey ?? option.helpKey;
  const input = createElement('input', {
    type: 'checkbox', id, 'data-include': option.key, checked: isAvailable && include[option.key], disabled: !isAvailable,
    'aria-describedby': help ? helpId : undefined,
    onchange: (e: Event) => {
      include = { ...include, [option.key]: (e.target as HTMLInputElement).checked };
      renderPreview();
    },
  });
  return createElement('div', { class: 'bug-report-include' },
    createElement('label', { class: 'check', for: id }, input,
      createElement('span', {}, t(option.labelKey)),
      option.count !== undefined && createElement('span', { class: 'badge' }, String(option.count))),
    help && createElement('div', { class: 'help', id: helpId }, t(help)),
  );
}

/** Caixas "Incluir" (redesenhadas sozinhas quando o print chega). */
function renderInclusions(): void {
  const fieldset = document.getElementById('bug-report-includes');
  if (!fieldset || !collected) return;
  const focusedKey = (document.activeElement as HTMLElement | null)?.dataset?.include;
  fieldset.replaceChildren(createElement('legend', {}, t('bugReport.includeLegend')), ...getInclusionOptions().map(createInclusionCheckbox));
  if (focusedKey) fieldset.querySelector<HTMLElement>(`[data-include="${focusedKey}"]`)?.focus();
}

function renderTabPicker(tabs: chrome.tabs.Tab[]): HTMLElement {
  const current = collected?.tab?.id ?? target.tabId;
  const select = createElement('select', {
    id: 'bug-report-tab', 'aria-label': t('bugReport.tabLabel'),
    onchange: (e: Event) => {
      const value = Number((e.target as HTMLSelectElement).value);
      target = { tabId: Number.isFinite(value) ? value : undefined };
      void reloadBugReport();
    },
  },
    current === undefined && createElement('option', { value: '' }, t('bugReport.chooseTab')),
    ...tabs.map((tab) => createElement('option', { value: String(tab.id), selected: tab.id === current },
      `${tab.title || tab.url} (#${tab.id})`)),
  );
  return createElement('label', { class: 'field bug-report-tab-field', for: 'bug-report-tab' }, t('bugReport.tabLabel'), select);
}

function renderScreenshotCard(): void {
  const card = document.getElementById('bug-report-screenshot');
  if (!card) return;
  card.replaceChildren(
    createElement('div', { class: 'bug-report-card-head' },
      createElement('h2', { class: 'bug-report-card-title' }, t('bugReport.screenshotTitle')),
      createElement('button', {
        type: 'button', class: 'btn', id: 'bug-report-recapture', disabled: screenshot.isCapturing || collected?.tab?.id === undefined,
        onclick: () => void refreshScreenshot(),
      }, createIcon('reload', { size: 13 }), ` ${t('bugReport.recapture')}`),
    ),
    screenshot.isCapturing
      ? createElement('div', { class: 'muted small', role: 'status' }, t('bugReport.capturing'))
      : screenshot.dataUrl
        ? createElement('img', { class: 'bug-report-screenshot-image', src: screenshot.dataUrl, alt: t('bugReport.screenshotAlt') })
        : createElement('div', { class: 'status-warn small' }, t('bugReport.screenshotFailed', { error: screenshot.error ?? '?' })),
  );
}

function renderPreview(): void {
  const data = getOutputData();
  const markdownPreview = document.getElementById('bug-report-markdown');
  const fileList = document.getElementById('bug-report-files');
  if (!data || !markdownPreview || !fileList) return;
  const entries = getZipEntries();
  markdownPreview.textContent = String(entries[0]?.data ?? '');
  fileList.replaceChildren(...entries.map((entry) => {
    const size = typeof entry.data === 'string' ? new TextEncoder().encode(entry.data).length : entry.data.length;
    return createElement('li', { 'data-file': entry.name },
      createElement('span', { class: 'mono' }, entry.name), createElement('span', { class: 'muted small' }, formatBytes(size)));
  }));
}

function schedulePreviewRender(): void {
  if (previewTimer !== undefined) clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    previewTimer = undefined;
    renderPreview();
  }, 150);
}

let openTabs: chrome.tabs.Tab[] = [];

function renderBugReport(): void {
  const root = getElementById('bug-report-root');
  const focusedId = document.activeElement?.id;
  if (!collected) {
    root.replaceChildren(
      createElement('header', { class: 'bug-report-header' }, createIcon('bug', { tone: 'guard' }), createElement('h1', {}, t('bugReport.title'))),
      renderTabPicker(openTabs),
      createElement('p', { class: 'muted' }, target.tabId === undefined ? t('bugReport.chooseTabHint') : t('bugReport.loading')),
    );
    return;
  }
  const { data, session } = collected;
  const stepsHelp = session
    ? t('bugReport.stepsFromSession', { date: new Date(session.meta.startedAt).toLocaleString(getCurrentLanguage()) })
    : t('bugReport.stepsNoSession');

  root.replaceChildren(
    createElement('header', { class: 'bug-report-header' },
      createIcon('bug', { tone: 'guard' }),
      createElement('div', { class: 'grow stack bug-report-titles' },
        createElement('h1', {}, t('bugReport.title')),
        createElement('div', { class: 'muted small mono bug-report-url', title: data.environment.pageUrl }, data.environment.pageUrl || t('bugReport.tabClosed')),
      ),
      renderTabPicker(openTabs),
    ),
    createElement('div', { class: 'bug-report-layout' },
      createElement('section', { class: 'bug-report-form stack', 'aria-label': t('bugReport.formLabel') },
        createTextField('summary', 'bugReport.summaryLabel', 'bugReport.summaryPlaceholder', 1),
        createElement('div', { class: 'stack' },
          createTextField('steps', 'bugReport.stepsLabel', 'bugReport.stepsPlaceholder', 6),
          createElement('div', { class: 'help' }, stepsHelp)),
        createTextField('expected', 'bugReport.expectedLabel', 'bugReport.expectedPlaceholder', 3),
        createTextField('obtained', 'bugReport.obtainedLabel', 'bugReport.obtainedPlaceholder', 3),
        createElement('fieldset', { class: 'bug-report-includes', id: 'bug-report-includes' }),
        createElement('div', { class: `bug-report-mask-note ${isMaskEnabled ? 'is-on' : 'is-off'}`, role: 'note' },
          createIcon(isMaskEnabled ? 'lock' : 'warning', { size: 13 }), createElement('span', {}, t(isMaskEnabled ? 'bugReport.maskOn' : 'bugReport.maskOff'))),
      ),
      createElement('section', { class: 'bug-report-preview stack', 'aria-label': t('bugReport.previewLabel') },
        createElement('div', { class: 'card bug-report-card', id: 'bug-report-screenshot' }),
        createElement('div', { class: 'card bug-report-card' },
          createElement('h2', { class: 'bug-report-card-title' }, t('bugReport.filesTitle')),
          createElement('ul', { class: 'bug-report-files', id: 'bug-report-files', 'aria-live': 'polite' }),
        ),
        createElement('div', { class: 'card bug-report-card' },
          createElement('h2', { class: 'bug-report-card-title', id: 'bug-report-markdown-title' }, t('bugReport.markdownTitle')),
          createElement('pre', {
            class: 'code bug-report-markdown', id: 'bug-report-markdown', tabindex: 0, 'aria-labelledby': 'bug-report-markdown-title',
          }),
        ),
      ),
    ),
    createElement('footer', { class: 'bug-report-actions' },
      createElement('span', { class: 'grow help' }, t('bugReport.actionsHint')),
      createElement('button', { type: 'button', class: 'btn', id: 'bug-report-copy', onclick: () => void copyBugReportMarkdown() },
        createIcon('copy', { size: 13 }), ` ${t('bugReport.copyMarkdown')}`),
      createElement('button', { type: 'button', class: 'btn btn-primary', id: 'bug-report-download', onclick: () => void downloadBugReportZip() },
        createIcon('download', { size: 13 }), ` ${t('bugReport.downloadZip')}`),
    ),
  );
  renderScreenshotCard();
  renderInclusions();
  renderPreview();
  if (focusedId) document.getElementById(focusedId)?.focus();
}

async function reloadBugReport(): Promise<void> {
  const previousSteps = collected?.data.steps;
  collected = undefined;
  screenshot = { isCapturing: false };
  renderBugReport();
  if (target.tabId === undefined && !target.sessionId) return;
  collected = await collectReport(target.tabId, target.sessionId);
  // Passos ainda não editados: começam com os da sessão gravada (da aba escolhida).
  if (!typed.steps.trim() || typed.steps === previousSteps) typed.steps = collected.data.steps;
  if (!typed.summary.trim() && collected.data.summary) typed.summary = collected.data.summary;
  renderBugReport();
  await refreshScreenshot();
}

/** Abas que dá para relatar (páginas web). */
async function getReportableTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((tab) => tab.id !== undefined && /^(https?|file):/i.test(tab.url ?? ''));
}

async function initBugReport(): Promise<void> {
  void applySavedPaletteAndWatchChanges();
  try {
    await loadSavedLanguage();
  } finally {
    translateStaticElements();
  }
  insertIconsFromDataAttributes();
  document.title = `${t('bugReport.title')} — WebHuttBr`;
  const params = new URLSearchParams(location.search);
  const tabIdParam = Number(params.get('tabId'));
  target = { tabId: params.has('tabId') && Number.isFinite(tabIdParam) ? tabIdParam : undefined, sessionId: params.get('sessionId') ?? undefined };
  [isMaskEnabled, openTabs] = await Promise.all([
    getPrivacySettings().then((settings) => settings.maskSensitiveData),
    getReportableTabs(),
  ]);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.privacy in changes)) return;
    void getPrivacySettings().then((settings) => {
      isMaskEnabled = settings.maskSensitiveData;
      renderBugReport();
    });
  });
  watchLanguageChanges(() => {
    translateStaticElements();
    renderBugReport();
  });
  // Esc fora dos campos fecha a janela (o foco volta para a janela de onde ela foi aberta).
  document.addEventListener('keydown', (e) => {
    const isTyping = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
    if (e.key === 'Escape' && !e.defaultPrevented && !isTyping) window.close();
  });
  await reloadBugReport();
}

void initBugReport();
