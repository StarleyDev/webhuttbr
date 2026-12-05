import { watchChaosNotice } from './chaos-notice';
import { createAutoDisableBadge } from '../shared/auto-disable-badge';
import { createElement, getElementById, truncateText, watchIconOnlyButtonLabels } from '../shared/dom';
import { applySavedPaletteAndWatchChanges } from '../shared/appearance';
import { createMadeByCredit, redrawMadeByCredit } from '../shared/brand';
import { CAPTURE_CHANNEL_NAME, getCapturedExchanges, type CaptureChannelMessage } from '../shared/capture-db';
import { createIcon, insertIconsFromDataAttributes } from '../shared/icons';
import { showConfirmDialog } from '../shared/app-dialog';
import { getCurrentLanguage, loadSavedLanguage, t, translateStaticElements, watchLanguageChanges } from '../shared/i18n';
import { getEffectiveInjections, getInjectionsForPageUrl } from '../shared/injections';
import { openBugReportWindow } from '../shared/bug-report-window';
import { isRuleApplicableToTab } from '../shared/match';
import { applyGroupStateToRules } from '../shared/page-rules';
import {
  formatElapsedClock, getEnvironmentPillLabel,
  getNextEnvironmentId, getRecentTabHits, getRuleHeadlineBadge, getRuleMethodLabel, getShortUrlPath,
  isExchangeInListenSession, isExtensionAllowedOnUrl, isProductionEnvironmentName, removeHighDelaysFromRule,
} from '../shared/popup-model';
import { getRuleHazards } from '../shared/rule-hazards';
import { maskSensitiveText } from '../shared/sensitive-data';
import { SESSION_CHANNEL_NAME, getSessionMetas, type SessionChannelMessage } from '../shared/session-db';
import {
  SESSION_MAX_BYTES, SESSION_MAX_DURATION_MS, isSessionNearLimit, type SessionMeta, type SessionRecordingState,
} from '../shared/session-recording';
import {
  STORAGE_KEYS,
  getActiveEnvironmentId,
  getEnvironments,
  getGroups,
  getHitLog,
  getInjections,
  getListenState,
  getPrivacySettings,
  getRules,
  getSessionRecordingState,
  getSettings,
  saveActiveEnvironmentId,
  saveListenState,
  savePrivacySettings,
  saveSettings,
  updateGroups,
  updateRules,
} from '../shared/storage';
import { describeTimeTravel } from '../shared/time-travel';
import { getTimeTravelForTab, saveTimeTravelForTab } from '../shared/time-travel-store';
import type { BreakpointPause, CdpErrorInfo, CdpStatus, CapturedExchange, ListenState, Rule, RuleGroup, RuntimeMessage } from '../shared/types';
import { initProxyNotice } from './proxy-notice';

let currentTab: chrome.tabs.Tab | undefined;
/** Máscara LGPD ligada: a URL da aba e as do feed aparecem mascaradas. */
let isMaskingSensitiveData = true;
/** Grupos abertos/fechados pelo usuário enquanto o popup está aberto (só em memória). */
const groupExpandedById = new Map<string, boolean>();
/** Escuta atual e contagens das gravações (atualizadas ao vivo pelo BroadcastChannel). */
let listenState: ListenState | undefined;
let capturedTotalCount = 0;
let capturedSessionCount = 0;
let listenClockTimer: number | undefined;
/** Gravação de sessão em andamento e a sessão mais recente desta aba (aviso de limite). */
let sessionRecording: SessionRecordingState | undefined;
let latestTabSession: SessionMeta | undefined;
let sessionClockTimer: number | undefined;
/** Último estado do motor CDP lido do service worker (linha de estado da aba). */
let cdpStatus: CdpStatus | undefined;

/** Página que aceita extensões (http, https, file)? chrome://, Web Store e afins não. */
function isCurrentTabAllowed(): boolean {
  return currentTab?.id !== undefined && isExtensionAllowedOnUrl(currentTab.url);
}

function getMaskedText(text: string): string {
  return isMaskingSensitiveData ? maskSensitiveText(text) : text;
}

/**
 * Abre o painel (ou foca o já aberto) mostrando o destino. Quem faz é o service worker:
 * o popup fecha ao perder o foco e não sobreviveria até mandar o destino ao painel.
 */
async function openPanel(query: Record<string, string> = {}): Promise<void> {
  const message: RuntimeMessage = { type: 'openPanelWithTarget', query };
  await chrome.runtime.sendMessage(message).catch(() => undefined);
  window.close();
}

async function saveRuleEnabled(ruleId: string, enabled: boolean): Promise<void> {
  await updateRules((rules) => rules.map((r) => (r.id === ruleId ? { ...r, enabled, updatedAt: Date.now() } : r)));
}

async function saveGroupEnabled(groupId: string, enabled: boolean): Promise<void> {
  await updateGroups((groups) => groups.map((g) => (g.id === groupId ? { ...g, enabled } : g)));
}

// ───────────── Cabeçalho: ambiente, LGPD, liga/desliga ─────────────

async function renderEnvironmentPill(): Promise<void> {
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  const pill = getElementById<HTMLButtonElement>('environment-pill');
  const active = environments.find((environment) => environment.id === activeId);
  pill.textContent = active ? getEnvironmentPillLabel(active.name) : t('popup.envPillEmpty');
  pill.classList.toggle('is-off', !active);
  pill.classList.toggle('is-prod', !!active && isProductionEnvironmentName(active.name));
  pill.title = environments.length === 0
    ? t('popup.envEmptyTitle')
    : active ? t('popup.envActiveTitle', { name: active.name }) : t('popup.envNoneTitle');
}

/** Clique na pílula: próximo ambiente da lista (depois do último, nenhum). Sem ambientes, abre as Configurações. */
async function switchToNextEnvironment(): Promise<void> {
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  if (environments.length === 0) {
    await openPanel({ view: 'settings' });
    return;
  }
  await saveActiveEnvironmentId(getNextEnvironmentId(environments, activeId));
}

async function renderPrivacyToggle(): Promise<void> {
  isMaskingSensitiveData = (await getPrivacySettings()).maskSensitiveData;
  const button = getElementById<HTMLButtonElement>('privacy-toggle');
  button.replaceChildren(createIcon(isMaskingSensitiveData ? 'lock' : 'shield', { size: 13 }));
  button.classList.toggle('is-on', isMaskingSensitiveData);
  button.setAttribute('aria-pressed', String(isMaskingSensitiveData));
  button.title = isMaskingSensitiveData ? t('popup.privacyOnTitle') : t('popup.privacyOffTitle');
}

async function switchPrivacyMask(): Promise<void> {
  const settings = await getPrivacySettings();
  await savePrivacySettings({ ...settings, maskSensitiveData: !settings.maskSensitiveData });
}

async function renderGlobalToggle(): Promise<void> {
  const settings = await getSettings();
  getElementById<HTMLInputElement>('global-toggle').checked = settings.enabled;
  getElementById('global-label').textContent = settings.enabled ? t('popup.enabled') : t('popup.disabled');
}

// ───────────── Faixa de aviso: atraso alto e falha de rede ─────────────

async function renderHazardBanner(): Promise<void> {
  const banner = getElementById('hazard-banner');
  banner.replaceChildren();
  const tabId = currentTab?.id;
  const [settings, rules, groups] = await Promise.all([getSettings(), getRules(), getGroups()]);
  const hazards = settings.enabled && tabId !== undefined ? getRuleHazards(applyGroupStateToRules(rules, groups), tabId) : [];
  const pauseCount = await getBreakpointPauseCount();
  banner.classList.toggle('hidden', hazards.length === 0 && pauseCount === 0);

  if (pauseCount > 0) {
    banner.append(createElement('div', { class: 'hazard-line' },
      createIcon('pause', { size: 14 }),
      createElement('span', { class: 'grow' }, t('popup.breakpointPaused', { count: pauseCount })),
      createElement('a', {
        href: '#', class: 'hazard-link', id: 'open-breakpoint-pauses',
        onclick: (e: Event) => {
          e.preventDefault();
          void openPanel({ view: 'pauses' });
        },
      }, t('popup.breakpointOpen')),
    ));
  }

  const delayHazards = hazards.filter((hazard) => hazard.kind === 'highDelay');
  if (delayHazards.length > 0) {
    const maxDelayMs = Math.max(...delayHazards.map((hazard) => hazard.delayMs ?? 0));
    banner.append(createElement('div', { class: 'hazard-line' },
      createIcon('warning', { size: 14 }),
      createElement('span', { class: 'grow' }, t('popup.hazardHighDelay', { ms: maxDelayMs })),
      createElement('button', {
        type: 'button', class: 'hazard-action', id: 'clear-high-delays', title: t('popup.hazardClearDelaysTitle'),
        onclick: () => void clearHighDelaysOnTab(delayHazards.map((hazard) => hazard.ruleId)),
      }, t('popup.hazardClearDelays')),
    ));
  }
  const failureHazard = hazards.find((hazard) => hazard.kind === 'networkFailure');
  if (failureHazard) {
    banner.append(createElement('div', { class: 'hazard-line' },
      createIcon('warning', { size: 14 }),
      createElement('span', { class: 'grow' }, t('popup.hazardNetworkFailure', { name: truncateText(failureHazard.ruleName, 28) })),
      createElement('a', {
        href: '#', class: 'hazard-link',
        onclick: (e: Event) => {
          e.preventDefault();
          void openPanel({ rule: failureHazard.ruleId });
        },
      }, t('popup.hazardOpenRule')),
    ));
  }
  const slowHazard = hazards.find((hazard) => hazard.kind === 'lowBandwidth');
  if (slowHazard) {
    banner.append(createElement('div', { class: 'hazard-line' },
      createIcon('warning', { size: 14 }),
      createElement('span', { class: 'grow' }, t('popup.hazardLowBandwidth', { kbps: slowHazard.throttleKbps ?? 0, name: truncateText(slowHazard.ruleName, 28) })),
      createElement('a', {
        href: '#', class: 'hazard-link',
        onclick: (e: Event) => {
          e.preventDefault();
          void openPanel({ rule: slowHazard.ruleId });
        },
      }, t('popup.hazardOpenRule')),
    ));
  }
}

/** Requisições pausadas por breakpoint agora (em qualquer aba). */
async function getBreakpointPauseCount(): Promise<number> {
  const message: RuntimeMessage = { type: 'getBreakpointPauses' };
  const pauses = await chrome.runtime.sendMessage(message).catch(() => undefined) as BreakpointPause[] | undefined;
  return Array.isArray(pauses) ? pauses.length : 0;
}

/** "Zerar": depois de confirmar, os atrasos ≥1 s dessas regras (e dos passos da sequência) viram 0. */
async function clearHighDelaysOnTab(ruleIds: string[]): Promise<void> {
  if (!await showConfirmDialog({
    title: t('dialog.clearDelaysTitle'), message: t('popup.confirmClearDelays', { count: ruleIds.length }),
    confirmLabel: t('dialog.clearDelays'), tone: 'primary',
  })) return;
  const ids = new Set(ruleIds);
  await updateRules((rules) => rules.map((rule) => (ids.has(rule.id) ? { ...removeHighDelaysFromRule(rule), updatedAt: Date.now() } : rule)));
}

// ───────────── Aba atual e motor ─────────────

function renderTabSummary(): void {
  const title = currentTab?.title || currentTab?.url || t('popup.tabWithoutAccess');
  getElementById('tab-title').textContent = getMaskedText(title);
  getElementById('tab-title').title = getMaskedText(title);
  const isAllowed = isCurrentTabAllowed();
  const tabIdPill = getElementById('tab-id');
  tabIdPill.textContent = currentTab?.id !== undefined ? `#${currentTab.id}` : '';
  tabIdPill.classList.toggle('hidden', currentTab?.id === undefined || !isAllowed);
  renderTabStatusLine();

  getElementById<HTMLButtonElement>('listen-toggle').disabled = !isAllowed;
  getElementById<HTMLButtonElement>('session-toggle').disabled = !isAllowed && !sessionRecording;
  getElementById<HTMLButtonElement>('new-tab-rule').disabled = !isAllowed;
  getElementById('reload-without-cache').classList.toggle('hidden', !isAllowed);
}

/** Texto do último erro do CDP no idioma atual (o service worker grava só os dados). */
function formatCdpError(error: CdpErrorInfo | string): string {
  if (typeof error === 'string') return error; // formato antigo, gravado antes desta versão
  return error.tabId === undefined ? error.message : t('cdp.tabError', { tabId: error.tabId, error: error.message });
}

/**
 * Linha de estado da aba, numa linha só: ponto do motor + URL + selo "Discreto"/"CDP" (o que cada
 * motor faz fica no title do selo). Página restrita (chrome://, Web Store): o aviso no lugar da URL,
 * sem selo. CDP pausado pelo usuário: selo de aviso + "Reativar".
 */
function renderTabStatusLine(): void {
  const isAllowed = isCurrentTabAllowed();
  const url = currentTab?.url ?? '';
  const urlText = getElementById('tab-url');
  urlText.textContent = isAllowed ? getMaskedText(url) : t('popup.pageNotAllowed');
  urlText.title = isAllowed ? getMaskedText(url) : url;
  urlText.classList.toggle('mono', isAllowed);
  urlText.classList.toggle('is-restricted', !isAllowed);

  const dot = getElementById('engine-dot');
  const slot = getElementById('cdp-status');
  slot.replaceChildren();
  const isAttached = currentTab?.id !== undefined && !!cdpStatus?.attachedTabIds.includes(currentTab.id);
  dot.className = `engine-dot${!isAllowed || cdpStatus?.suspendedByUser ? ' is-warn' : isAttached ? ' is-cdp' : ''}`;
  if (cdpStatus?.suspendedByUser) {
    slot.append(
      createElement('span', { class: 'popup-engine-pill mono is-warn', title: t('popup.cdpPaused') }, t('popup.engineCdpPausedShort')),
      createElement('a', {
        href: '#', class: 'popup-engine-resume', title: t('popup.cdpPaused'),
        onclick: async (e: Event) => {
          e.preventDefault();
          const resume: RuntimeMessage = { type: 'resumeCdpEngine' };
          await chrome.runtime.sendMessage(resume);
          void renderCdpStatus();
        },
      }, createIcon('reload', { size: 11 }), ` ${t('popup.cdpResume')}`),
    );
    return;
  }
  if (!isAllowed) return;
  slot.append(isAttached
    ? createElement('span', { class: 'popup-engine-pill mono is-cdp', title: `${t('popup.cdpActive')} — ${t('popup.engineCdpTitle')}` }, t('popup.engineCdp'))
    : createElement('span', { class: 'popup-engine-pill mono', title: `${t('popup.pageEngineOnly')} — ${t('popup.engineDiscreetTitle')}` }, t('popup.engineDiscreet')));
}

/** Lê o estado real do CDP no service worker e redesenha a linha de estado (e o último erro). */
async function renderCdpStatus(): Promise<void> {
  const message: RuntimeMessage = { type: 'getCdpStatus' };
  cdpStatus = (await chrome.runtime.sendMessage(message)) as CdpStatus;
  const errorLine = getElementById('cdp-error');
  errorLine.textContent = cdpStatus.lastError ? formatCdpError(cdpStatus.lastError) : '';
  errorLine.classList.toggle('hidden', !cdpStatus.lastError);
  renderTabStatusLine();
}

/** Content script vivo na aba? Sem ele o motor página não age (aba aberta antes da extensão). */
async function renderPageEngineStatus(): Promise<void> {
  const container = getElementById('page-engine-status');
  container.replaceChildren();
  // Página restrita: o aviso já está na linha da URL (renderTabSummary).
  if (!isCurrentTabAllowed() || currentTab?.id === undefined) return;
  try {
    const message: RuntimeMessage = { type: 'pingContentScript' };
    const reply = (await chrome.tabs.sendMessage(currentTab.id, message)) as { alive?: boolean } | undefined;
    if (reply?.alive) return;
  } catch {
    // Sem resposta: content script ausente ou de uma versão anterior.
  }
  const tabId = currentTab.id;
  container.append(
    createElement('span', { class: 'status-warn' }, createIcon('warning'), ` ${t('popup.pageEngineInactive')} `),
    createElement('a', {
      href: '#',
      onclick: (e: Event) => {
        e.preventDefault();
        void chrome.tabs.reload(tabId);
        window.close();
      },
    }, createIcon('reload', { size: 11 }), ` ${t('popup.reloadTab')}`),
  );
}

async function reloadTabWithoutCache(): Promise<void> {
  if (currentTab?.id === undefined) return;
  await chrome.tabs.reload(currentTab.id, { bypassCache: true });
  window.close();
}

// ───────────── Escuta ─────────────

function isListeningOnCurrentTab(state: ListenState): boolean {
  return state.active && (state.scope.type === 'global' || state.scope.tabId === currentTab?.id);
}

/**
 * Botão da escuta (o relógio chama de novo a cada segundo enquanto grava): "Escutar esta aba" ou
 * ponto pulsando + "Parar (mm:ss)". A explicação fica no title/aria-describedby; a linha de estado
 * só aparece com algo a dizer (capturadas nesta escuta, escuta em outra aba).
 */
function renderListenControls(): void {
  const state = listenState;
  if (!state) return;
  const button = getElementById<HTMLButtonElement>('listen-toggle');
  const status = getElementById('listen-status');
  const elapsed = formatElapsedClock(Date.now() - (state.startedAt ?? Date.now()));
  button.replaceChildren(...createCaptureButtonContent(state.active, 'radio',
    state.active ? t('popup.listenStopWithTime', { time: elapsed }) : t('popup.listenThisTab')));
  button.classList.toggle('is-recording', state.active);
  button.classList.toggle('btn-primary', !state.active);
  button.setAttribute('aria-pressed', String(state.active));
  button.title = state.active ? t('popup.listenStopTitle') : t('popup.listenHint');
  status.className = `listen-status popup-capture-status${state.active && isListeningOnCurrentTab(state) ? ' is-capturing mono' : ''}${state.active ? '' : ' hidden'}`;
  status.textContent = !state.active
    ? t('popup.listenHint')
    : isListeningOnCurrentTab(state)
      ? t('popup.capturedCount', { count: capturedSessionCount })
      : t('popup.recordingOtherTab', { tabId: state.scope.type === 'tab' ? state.scope.tabId : '' });
  getElementById('open-listen').replaceChildren(
    createIcon('scroll-text', { size: 12 }),
    createElement('span', { class: 'popup-recordings-text' }, t('popup.viewRecordings')),
    createElement('span', { class: 'popup-recordings-count mono' }, `(${capturedTotalCount})`),
  );
}

/** Conteúdo dos dois botões de captura: ícone (parado) ou ponto pulsando (gravando) + rótulo curto. */
function createCaptureButtonContent(isRecording: boolean, idleIcon: Parameters<typeof createIcon>[0], label: string): Node[] {
  return [
    isRecording ? createElement('span', { class: 'popup-rec-dot', 'aria-hidden': 'true' }) : createIcon(idleIcon, { size: 14 }),
    createElement('span', { class: 'popup-capture-label' }, label),
  ];
}

/** Lê a escuta e reconta as gravações (total e desta escuta). */
async function refreshListenState(): Promise<void> {
  listenState = await getListenState();
  const exchanges = await getCapturedExchanges().catch((): CapturedExchange[] => []);
  capturedTotalCount = exchanges.length;
  const state = listenState;
  capturedSessionCount = exchanges.filter((exchange) => isExchangeInListenSession(exchange, state)).length;
  renderListenControls();
  window.clearInterval(listenClockTimer);
  listenClockTimer = state.active ? window.setInterval(renderListenControls, 1000) : undefined;
}

/** Gravações novas chegam pelo canal do service worker: atualiza as contagens sem reler o banco. */
function watchCapturedExchanges(): void {
  const channel = new BroadcastChannel(CAPTURE_CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<CaptureChannelMessage>) => {
    if (event.data.type === 'exchangesCleared') {
      capturedTotalCount = 0;
      capturedSessionCount = 0;
    } else if (event.data.type === 'exchangeAdded') {
      capturedTotalCount++;
      if (listenState && isExchangeInListenSession(event.data.exchange, listenState)) capturedSessionCount++;
    }
    renderListenControls();
  };
}

async function switchListening(): Promise<void> {
  const state = await getListenState();
  if (state.active) {
    await saveListenState({ ...state, active: false });
    return;
  }
  if (currentTab?.id === undefined || !isCurrentTabAllowed()) return;
  await saveListenState({
    active: true,
    engine: state.engine,
    scope: { type: 'tab', tabId: currentTab.id, tabTitle: currentTab.title, tabUrl: currentTab.url },
    startedAt: Date.now(),
  });
}

// ───────────── Gravar sessão ─────────────

function formatSessionSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} kB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Botão "Gravar sessão" / ponto pulsando + "Parar (mm:ss)" (o relógio chama de novo a cada segundo).
 * A explicação fica no title/aria-describedby; a linha de estado só aparece gravando ou quando a
 * última sessão desta aba parou sozinha no limite.
 */
function renderSessionControls(): void {
  const button = getElementById<HTMLButtonElement>('session-toggle');
  const status = getElementById('session-status');
  const recording = sessionRecording;
  const isThisTab = !!recording && recording.tabId === currentTab?.id;
  const elapsedMs = recording ? Date.now() - recording.startedAt : 0;
  button.replaceChildren(...createCaptureButtonContent(!!recording, 'video',
    recording ? t('popup.sessionStopWithTime', { time: formatElapsedClock(elapsedMs) }) : t('popup.sessionRecord')));
  button.classList.toggle('is-recording', !!recording);
  button.setAttribute('aria-pressed', String(!!recording));
  button.title = recording ? t('popup.sessionStopTitle') : t('popup.sessionHint');
  button.disabled = !recording && !isCurrentTabAllowed();
  const sizeBytes = recording && latestTabSession?.id === recording.sessionId ? latestTabSession.sizeBytes : 0;
  const isNearLimit = !!recording && isSessionNearLimit(elapsedMs, sizeBytes);
  status.className = `listen-status popup-capture-status${isThisTab ? ' is-capturing mono' : ''}${isNearLimit ? ' is-near-limit' : ''}`;
  status.title = '';
  if (recording && !isThisTab) {
    status.textContent = t('popup.sessionOtherTab', { tabId: recording.tabId });
  } else if (recording) {
    status.textContent = isNearLimit
      ? t('popup.sessionNearLimit', { max: formatElapsedClock(SESSION_MAX_DURATION_MS), size: formatSessionSize(SESSION_MAX_BYTES) })
      : t('popup.sessionRecordingShort', { size: formatSessionSize(sizeBytes) });
    if (!isNearLimit) status.title = t('popup.sessionRecordingStatus', { max: formatElapsedClock(SESSION_MAX_DURATION_MS), size: formatSessionSize(sizeBytes) });
  } else if (latestTabSession?.stopReason === 'duration' || latestTabSession?.stopReason === 'size') {
    // A última sessão desta aba parou sozinha no limite: avisa (some quando começar outra).
    status.className = 'listen-status popup-capture-status is-near-limit';
    status.textContent = t(latestTabSession.stopReason === 'duration' ? 'popup.sessionStoppedDuration' : 'popup.sessionStoppedSize');
  } else {
    // Parado: o texto fica só para o aria-describedby do botão.
    status.classList.add('hidden');
    status.textContent = t('popup.sessionHint');
  }
  getElementById('open-sessions').replaceChildren(
    createIcon('video', { size: 12 }), createElement('span', { class: 'popup-recordings-text' }, t('popup.viewSessions')),
  );
}

async function refreshSessionRecording(): Promise<void> {
  sessionRecording = await getSessionRecordingState();
  const metas = await getSessionMetas().catch((): SessionMeta[] => []);
  latestTabSession = metas.find((meta) => meta.tabId === currentTab?.id);
  renderSessionControls();
  window.clearInterval(sessionClockTimer);
  sessionClockTimer = sessionRecording ? window.setInterval(renderSessionControls, 1000) : undefined;
}

/** Tamanho da sessão em gravação chega pelo canal do service worker. */
function watchSessionChannel(): void {
  const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<SessionChannelMessage>) => {
    if (event.data.type === 'sessionUpdated' && event.data.meta.tabId === currentTab?.id) {
      latestTabSession = event.data.meta;
      renderSessionControls();
    } else if (event.data.type === 'sessionsRemoved') {
      void refreshSessionRecording();
    }
  };
}

async function switchSessionRecording(): Promise<void> {
  const message: RuntimeMessage = sessionRecording
    ? { type: 'stopSessionRecording' }
    : { type: 'startSessionRecording', tabId: currentTab?.id ?? -1 };
  if (!sessionRecording && (currentTab?.id === undefined || !isCurrentTabAllowed())) return;
  const button = getElementById<HTMLButtonElement>('session-toggle');
  button.disabled = true;
  try {
    await chrome.runtime.sendMessage(message);
  } finally {
    await refreshSessionRecording();
  }
}

// ───────────── Regras desta aba ─────────────

/** Texto do selo da regra: "+2500ms", "mock", "json", "falha", "altera" (o CSS põe em caixa alta). */
function getRuleBadgeText(rule: Rule): string {
  const badge = getRuleHeadlineBadge(rule);
  switch (badge.kind) {
    case 'delay': return `+${badge.delayMs}ms`;
    case 'fail': return t('badge.fail');
    case 'mock': return 'mock';
    case 'stream': return badge.protocol === 'sse' ? 'sse' : 'ws';
    case 'json': return 'json';
    case 'modify': return t('popup.badgeModify');
  }
}

function createRuleHeadlineBadge(rule: Rule): HTMLElement {
  const kind = getRuleHeadlineBadge(rule).kind;
  return createElement('span', { class: `popup-rule-badge mono badge-${kind}` }, getRuleBadgeText(rule));
}

/** Rótulo da linha da regra: o nome sem o método repetido no começo ("GET /x" → "/x"); sem nome, o caminho da URL. */
function getRuleLineLabel(rule: Rule, methodLabel: string): string {
  const name = rule.name.trim();
  if (!name) return rule.match.url ? getShortUrlPath(rule.match.url) : t('popup.noUrl');
  return name.toUpperCase().startsWith(`${methodLabel} `) ? name.slice(methodLabel.length + 1).trim() : name;
}

function createRuleItem(rule: Rule, isGroupDisabled: boolean): HTMLElement {
  const methodLabel = getRuleMethodLabel(rule.match.methods);
  const methodClass = rule.match.methods.length ? `method-${rule.match.methods[0].toLowerCase()}` : 'muted';
  return createElement('div', { class: `rule-item${isGroupDisabled ? ' is-group-disabled' : ''}${rule.enabled ? '' : ' is-off'}` },
    createElement('input', {
      type: 'checkbox', class: 'rule-check', checked: rule.enabled, title: t('popup.ruleToggleTitle'),
      'aria-label': t('panel.ruleToggleAria', { name: rule.name || rule.match.url }),
      onchange: (e: Event) => void saveRuleEnabled(rule.id, (e.target as HTMLInputElement).checked),
    }),
    // <button> (Tab + Enter abrem a regra no painel); o CSS tira a aparência de botão.
    createElement('button', { type: 'button', class: 'grow rule-item-body', title: `${rule.name}\n${rule.match.url}`, onclick: () => void openPanel({ rule: rule.id }) },
      createElement('span', { class: `rule-method mono ${methodClass}` }, methodLabel),
      createElement('span', { class: 'rule-name mono' }, getRuleLineLabel(rule, methodLabel)),
      isGroupDisabled ? createElement('span', { class: 'rule-group-off' }, t('popup.groupDisabled')) : null,
    ),
    createRuleHeadlineBadge(rule),
  );
}

function isGroupExpanded(groupId: string, tabRuleCount: number): boolean {
  return groupExpandedById.get(groupId) ?? tabRuleCount > 0;
}

function createGroupCard(group: RuleGroup, groupRuleCount: number, tabRules: Rule[]): HTMLElement {
  const isExpanded = isGroupExpanded(group.id, tabRules.length);
  const switchGroupExpanded = () => {
    groupExpandedById.set(group.id, !isExpanded);
    void renderRulesByGroup();
  };
  const card = createElement('div', { class: `group-card${isExpanded ? ' is-expanded' : ''}${group.enabled ? '' : ' is-off'}` },
    createElement('div', { class: 'group-item' },
      createElement('label', { class: 'switch popup-group-switch', title: t('popup.groupToggleTitle') },
        createElement('input', {
          type: 'checkbox', checked: group.enabled,
          onchange: (e: Event) => void saveGroupEnabled(group.id, (e.target as HTMLInputElement).checked),
        }),
        createElement('span'),
      ),
      createElement('button', {
        type: 'button', class: 'group-name', title: t('popup.groupExpandTitle'), 'aria-expanded': String(isExpanded), onclick: switchGroupExpanded,
      },
      createIcon('folder', { size: 14, tone: 'ref' }),
      createElement('span', { class: 'group-name-text' }, truncateText(group.name, 30)),
      createIcon(isExpanded ? 'chevron-down' : 'chevron-right', { size: 11 })),
      createAutoDisableBadge({ kind: 'group', id: group.id }),
      createElement('span', { class: 'grow' }),
      createElement('button', {
        type: 'button', class: 'group-expand', title: t('popup.groupExpandTitle'), onclick: switchGroupExpanded,
      }, t('popup.groupRuleCount', { count: groupRuleCount })),
    ),
  );
  if (isExpanded) {
    card.append(tabRules.length
      ? createElement('div', { class: 'group-rules' }, ...tabRules.map((rule) => createRuleItem(rule, !group.enabled)))
      : createElement('div', { class: 'group-rules muted small' }, t('popup.groupEmptyForTab')));
  }
  return card;
}

/**
 * Grupos como cartões (switch, nome, "N regra(s)" que abre/fecha) com as regras desta aba
 * dentro, e depois as regras sem grupo — a mesma organização da lista do painel.
 */
async function renderRulesByGroup(): Promise<void> {
  const container = getElementById('rules-list');
  const counter = getElementById('active-rules-count');
  const tabId = currentTab?.id;
  const [groups, rules] = await Promise.all([getGroups(), getRules()]);
  container.replaceChildren();
  counter.textContent = '';
  if (tabId === undefined) return;

  // Regras de domínio entram quando a página aberta na aba é do host do padrão.
  const tabRules = rules.filter((r) => isRuleApplicableToTab(r, tabId, currentTab?.url));
  const activeCount = applyGroupStateToRules(tabRules, groups).filter((r) => r.enabled).length;
  counter.textContent = t('popup.activeRulesCount', { count: activeCount });
  const groupIds = new Set(groups.map((g) => g.id));

  for (const group of groups) {
    const groupRuleCount = rules.filter((r) => r.groupId === group.id).length;
    container.append(createGroupCard(group, groupRuleCount, tabRules.filter((r) => r.groupId === group.id)));
  }

  // Regra com groupId de um grupo que não existe mais conta como sem grupo, como no painel.
  const ungroupedRules = tabRules.filter((r) => !r.groupId || !groupIds.has(r.groupId));
  if (groups.length > 0 && ungroupedRules.length > 0) {
    container.append(createElement('div', { class: 'popup-subhead' }, t('panel.noGroup')));
  }
  if (ungroupedRules.length > 0) {
    container.append(createElement('div', { class: 'ungrouped-rules' }, ...ungroupedRules.map((r) => createRuleItem(r, false))));
  }
  if (tabRules.length === 0) {
    container.append(createElement('div', { class: 'muted small popup-empty' }, t('popup.noRulesForTab')));
  }
}

/** "+2 injeção(ões)" ao lado da contagem de regras: injeções de JS/CSS que valem na página atual. */
async function renderInjectionsCount(): Promise<void> {
  const counter = getElementById('active-injections-count');
  const [injections, groups, settings] = await Promise.all([getInjections(), getGroups(), getSettings()]);
  const pageInjections = isCurrentTabAllowed() && currentTab?.url
    ? getInjectionsForPageUrl(getEffectiveInjections(injections, groups, settings), currentTab.url)
    : [];
  counter.classList.toggle('hidden', pageInjections.length === 0);
  counter.textContent = pageInjections.length ? t('popup.injectionsCount', { count: pageInjections.length }) : '';
  counter.title = pageInjections.length
    ? t('popup.injectionsCountTitle', { names: pageInjections.map((injection) => injection.name).join(', ') })
    : '';
}

// ───────────── Aplicadas nesta aba (feed ao vivo) ─────────────

/** Pílula da entrada: status + selo da regra ("200 JSON", "429 MOCK"); "×" = falha de rede. */
function getHitStatusLabel(status: number, rule: Rule | undefined): string {
  const statusText = status ? String(status) : '×';
  return rule ? `${statusText} ${getRuleBadgeText(rule)}` : statusText;
}

/** Hora da entrada em 24 h ("17:18:18") nos dois idiomas: cabe na linha sem cortar o caminho. */
function formatHitClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(getCurrentLanguage(), { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
}

async function renderHits(): Promise<void> {
  const container = getElementById('hits-list');
  const [hitLog, rules] = await Promise.all([getHitLog(), getRules()]);
  const hits = currentTab?.id === undefined ? [] : getRecentTabHits(hitLog, currentTab.id, 6);
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  container.replaceChildren();
  // Sem entradas: a seção vira só o título com "nenhuma ainda" ao lado (sem linha vazia embaixo).
  getElementById('hits-empty').classList.toggle('hidden', hits.length > 0);
  getElementById('hits-section').classList.toggle('is-empty', hits.length === 0);
  container.classList.toggle('hidden', hits.length === 0);
  if (hits.length === 0) return;
  for (const hit of hits) {
    const url = getMaskedText(hit.url);
    container.append(
      createElement('div', { class: 'hit', title: `${hit.ruleName}\n${hit.method} ${url}` },
        createElement('span', { class: `hit-method mono method-${hit.method.toLowerCase()}` }, hit.method),
        createElement('span', { class: 'hit-url grow mono' }, getShortUrlPath(url)),
        createElement('span', { class: `hit-status mono${hit.status === 0 ? ' is-failed' : ''}` }, getHitStatusLabel(hit.status, ruleById.get(hit.ruleId))),
        createElement('span', { class: 'hit-time mono' }, formatHitClock(hit.at)),
      ),
    );
  }
}

// ───────────── Viagem no tempo (só o aviso; a configuração fica no painel) ─────────────

/**
 * Aviso de uma linha quando a viagem no tempo está ATIVA nesta aba ("⏱ Viagem ativa 15/01/2030
 * 08:00 · America/Manaus · Desligar"): ela altera a página, então o usuário precisa ver. Desligada, some.
 */
async function renderTimeTravelNotice(): Promise<void> {
  const notice = getElementById('time-travel-notice');
  const tabId = currentTab?.id;
  const travel = tabId === undefined || !isCurrentTabAllowed() ? undefined : await getTimeTravelForTab(tabId);
  notice.classList.toggle('hidden', !travel);
  if (!travel || tabId === undefined) {
    notice.replaceChildren();
    return;
  }
  const summary = describeTimeTravel(travel, getCurrentLanguage()) || t('timeTravel.activeNoChanges');
  notice.title = t('popup.timeTravelActiveTitle', { summary });
  notice.replaceChildren(
    createIcon('clock', { size: 13 }),
    createElement('span', { class: 'grow popup-travel-text' },
      createElement('span', { class: 'popup-travel-label' }, t('popup.timeTravelActive')),
      ` ${summary}`),
    createElement('button', {
      type: 'button', class: 'popup-travel-off', id: 'time-travel-turn-off', 'aria-label': t('timeTravel.turnOffLabel', { tabId }),
      onclick: () => void saveTimeTravelForTab(tabId, undefined),
    }, t('timeTravel.turnOff')),
  );
}

/** Atalhos "Personas · Viagem no tempo": abrem o painel nessas telas, já na aba atual. */
function openPanelViewForCurrentTab(view: 'personas' | 'timeTravel'): void {
  const query: Record<string, string> = { view };
  if (currentTab?.id !== undefined && isCurrentTabAllowed()) query.tab = String(currentTab.id);
  void openPanel(query);
}

// ───────────── Montagem ─────────────

async function renderPopupContent(): Promise<void> {
  renderTabSummary();
  await Promise.all([
    renderGlobalToggle(), renderEnvironmentPill(), refreshListenState(), refreshSessionRecording(), renderRulesByGroup(), renderInjectionsCount(), renderHits(),
    renderCdpStatus(), renderPageEngineStatus(), renderHazardBanner(), renderTimeTravelNotice(),
  ]);
}

function addPopupEventListeners(): void {
  getElementById<HTMLInputElement>('global-toggle').addEventListener('change', async (e) => {
    const settings = await getSettings();
    await saveSettings({ ...settings, enabled: (e.target as HTMLInputElement).checked });
  });
  getElementById('environment-pill').addEventListener('click', () => void switchToNextEnvironment());
  getElementById('privacy-toggle').addEventListener('click', () => void switchPrivacyMask());
  getElementById('open-settings').addEventListener('click', () => void openPanel({ view: 'settings' }));
  getElementById('open-help').addEventListener('click', () => void openPanel({ view: 'help' }));
  getElementById('reload-without-cache').addEventListener('click', () => void reloadTabWithoutCache());
  // Relatório de bug da aba atual: abre a janela própria e fecha o popup.
  getElementById('bug-report').addEventListener('click', () => {
    if (currentTab?.id !== undefined) void openBugReportWindow({ tabId: currentTab.id }).then(() => window.close());
  });
  getElementById('listen-toggle').addEventListener('click', () => void switchListening());
  getElementById('session-toggle').addEventListener('click', () => void switchSessionRecording());
  getElementById('open-sessions').addEventListener('click', (e) => {
    e.preventDefault();
    void openPanel({ view: 'sessions' });
  });
  getElementById('open-listen').addEventListener('click', (e) => {
    e.preventDefault();
    void openPanel({ view: 'listen' });
  });
  getElementById('open-personas').addEventListener('click', (e) => {
    e.preventDefault();
    openPanelViewForCurrentTab('personas');
  });
  getElementById('open-time-travel').addEventListener('click', (e) => {
    e.preventDefault();
    openPanelViewForCurrentTab('timeTravel');
  });
  // Galeria de cenários prontos, com a URL desta aba como sugestão.
  getElementById('open-scenarios').addEventListener('click', (e) => {
    e.preventDefault();
    void openPanel({ scenarios: '1', ...(currentTab?.id !== undefined ? { scenarioTab: String(currentTab.id) } : {}) });
  });
  // Abre o painel com uma regra nova presa a esta aba (o editor completo).
  getElementById('new-tab-rule').addEventListener('click', () => {
    if (currentTab?.id !== undefined && isCurrentTabAllowed()) void openPanel({ newForTab: String(currentTab.id) });
  });
  getElementById('new-global-rule').addEventListener('click', () => void openPanel({ new: 'global' }));
  getElementById('open-panel').addEventListener('click', () => void openPanel());
}

/** Pausas do breakpoint chegam por mensagem do service worker (ficam só na memória dele). */
function watchBreakpointPauses(): void {
  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message.type === 'breakpointPausesChanged') void renderHazardBanner();
  });
}

/** Tudo ao vivo: regras, grupos, configurações, ambientes, LGPD, log, escuta e CDP. */
function watchStorageChanges(): void {
  chrome.storage.onChanged.addListener((changes) => {
    const has = (key: string) => key in changes;
    if (has(STORAGE_KEYS.rules) || has(STORAGE_KEYS.groups)) {
      void renderRulesByGroup();
      void renderHits();
      void renderHazardBanner();
    }
    if (has(STORAGE_KEYS.settings)) {
      void renderGlobalToggle();
      void renderHazardBanner();
    }
    if (has(STORAGE_KEYS.environments) || has(STORAGE_KEYS.activeEnvironmentId)) void renderEnvironmentPill();
    if (has(STORAGE_KEYS.privacy)) {
      void renderPrivacyToggle().then(() => {
        renderTabSummary();
        void renderHits();
      });
    }
    if (has(STORAGE_KEYS.injections) || has(STORAGE_KEYS.groups) || has(STORAGE_KEYS.settings)) void renderInjectionsCount();
    if (has(STORAGE_KEYS.listenState)) void refreshListenState();
    if (has(STORAGE_KEYS.sessionRecording)) void refreshSessionRecording();
    if (has(STORAGE_KEYS.hitLog)) void renderHits();
    if (has(STORAGE_KEYS.cdpStatus)) void renderCdpStatus();
    if (has(STORAGE_KEYS.timeTravelByTab)) void renderTimeTravelNotice();
  });
}

async function initPopup(): Promise<void> {
  void applySavedPaletteAndWatchChanges();
  try {
    await loadSavedLanguage();
  } finally {
    translateStaticElements(); // também revela a página (sem ela, ficaria escondida)
  }
  insertIconsFromDataAttributes();
  watchIconOnlyButtonLabels();
  getElementById('made-by').replaceWith(createMadeByCredit());
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await renderPrivacyToggle();

  addPopupEventListeners();
  watchStorageChanges();
  watchBreakpointPauses();
  watchCapturedExchanges();
  watchSessionChannel();
  initProxyNotice();
  watchChaosNotice(getElementById('chaos-notice'), () => currentTab);
  await renderPopupContent();
  // Idioma trocado nas Configurações com o popup aberto: redesenha no idioma novo.
  watchLanguageChanges(() => {
    translateStaticElements();
    redrawMadeByCredit();
    void renderPrivacyToggle();
    void renderPopupContent();
  });
}

void initPopup();
