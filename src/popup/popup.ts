import { createElement, formatTime, getElementById, showToast, truncateText } from '../shared/dom';
import { applySavedPaletteAndWatchChanges } from '../shared/appearance';
import { createMadeByCredit, redrawMadeByCredit } from '../shared/brand';
import { CAPTURE_CHANNEL_NAME, getCapturedExchanges, type CaptureChannelMessage } from '../shared/capture-db';
import { createIcon, insertIconsFromDataAttributes } from '../shared/icons';
import { loadSavedLanguage, t, translateStaticElements, watchLanguageChanges } from '../shared/i18n';
import { isRuleApplicableToTab } from '../shared/match';
import { applyGroupStateToRules } from '../shared/page-rules';
import {
  QUICK_RULE_METHODS, QUICK_RULE_STATUSES, createQuickTabRule, formatElapsedClock, getEnvironmentPillLabel,
  getNextEnvironmentId, getRecentTabHits, getRuleHeadlineBadge, getRuleMethodLabel, getShortUrlPath,
  isExchangeInListenSession, isExtensionAllowedOnUrl, isProductionEnvironmentName, removeHighDelaysFromRule,
} from '../shared/popup-model';
import { getRuleHazards } from '../shared/rule-hazards';
import { maskSensitiveText } from '../shared/sensitive-data';
import {
  STORAGE_KEYS,
  getActiveEnvironmentId,
  getEnvironments,
  getGroups,
  getHitLog,
  getListenState,
  getPrivacySettings,
  getRules,
  getSettings,
  saveActiveEnvironmentId,
  saveListenState,
  savePrivacySettings,
  saveRule,
  saveSettings,
  updateGroups,
  updateRules,
} from '../shared/storage';
import type { CdpErrorInfo, CdpStatus, CapturedExchange, ListenState, Rule, RuleGroup, RuntimeMessage } from '../shared/types';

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
  button.replaceChildren(createIcon(isMaskingSensitiveData ? 'shield-check' : 'shield', { size: 14 }));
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
  banner.classList.toggle('hidden', hazards.length === 0);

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
}

/** "Zerar": depois de confirmar, os atrasos ≥1 s dessas regras (e dos passos da sequência) viram 0. */
async function clearHighDelaysOnTab(ruleIds: string[]): Promise<void> {
  if (!confirm(t('popup.confirmClearDelays', { count: ruleIds.length }))) return;
  const ids = new Set(ruleIds);
  await updateRules((rules) => rules.map((rule) => (ids.has(rule.id) ? { ...removeHighDelaysFromRule(rule), updatedAt: Date.now() } : rule)));
}

// ───────────── Aba atual e motor ─────────────

function renderTabSummary(): void {
  const title = currentTab?.title || currentTab?.url || t('popup.tabWithoutAccess');
  getElementById('tab-title').textContent = getMaskedText(title);
  getElementById('tab-title').title = getMaskedText(title);
  const url = currentTab?.url ?? '';
  getElementById('tab-url').textContent = getMaskedText(url);
  getElementById('tab-url').title = getMaskedText(url);
  const tabIdPill = getElementById('tab-id');
  tabIdPill.textContent = currentTab?.id !== undefined ? `#${currentTab.id}` : '';
  tabIdPill.classList.toggle('hidden', currentTab?.id === undefined);

  const isAllowed = isCurrentTabAllowed();
  getElementById<HTMLButtonElement>('listen-toggle').disabled = !isAllowed;
  getElementById<HTMLButtonElement>('new-tab-rule').disabled = !isAllowed;
  getElementById<HTMLButtonElement>('reload-without-cache').disabled = currentTab?.id === undefined;
  if (!isAllowed) getElementById('quick-rule-drawer').classList.add('hidden');
}

/** Texto do último erro do CDP no idioma atual (o service worker grava só os dados). */
function formatCdpError(error: CdpErrorInfo | string): string {
  if (typeof error === 'string') return error; // formato antigo, gravado antes desta versão
  return error.tabId === undefined ? error.message : t('cdp.tabError', { tabId: error.tabId, error: error.message });
}

/** Linha do motor: ponto + qual motor age nesta aba + pílula "Discreto"/"CDP" (estado real do service worker). */
async function renderCdpStatus(): Promise<void> {
  const container = getElementById('cdp-status');
  const message: RuntimeMessage = { type: 'getCdpStatus' };
  const status = (await chrome.runtime.sendMessage(message)) as CdpStatus;
  container.replaceChildren();
  const errorLine = getElementById('cdp-error');
  errorLine.textContent = status.lastError ? formatCdpError(status.lastError) : '';
  errorLine.classList.toggle('hidden', !status.lastError);

  if (status.suspendedByUser) {
    container.append(
      createElement('span', { class: 'engine-dot is-warn' }),
      createElement('span', { class: 'status-warn grow' }, t('popup.cdpPaused')),
      createElement('a', {
        href: '#',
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
  const isAttached = currentTab?.id !== undefined && status.attachedTabIds.includes(currentTab.id);
  container.append(
    createElement('span', { class: `engine-dot${isAttached ? ' is-cdp' : ''}` }),
    createElement('span', { class: 'grow' }, isAttached ? t('popup.cdpActive') : t('popup.pageEngineOnly')),
    isAttached
      ? createElement('span', { class: 'popup-pill is-cdp', title: t('popup.engineCdpTitle') }, t('popup.engineCdp'))
      : createElement('span', { class: 'popup-pill', title: t('popup.engineDiscreetTitle') }, t('popup.engineDiscreet')),
  );
}

/** Content script vivo na aba? Sem ele o motor página não age (aba aberta antes da extensão). */
async function renderPageEngineStatus(): Promise<void> {
  const container = getElementById('page-engine-status');
  container.replaceChildren();
  if (!isCurrentTabAllowed() || currentTab?.id === undefined) {
    container.append(createElement('span', { class: 'muted' }, t('popup.pageNotAllowed')));
    return;
  }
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

/** Botão e descrição da escuta (o relógio chama de novo a cada segundo enquanto grava). */
function renderListenControls(): void {
  const state = listenState;
  if (!state) return;
  const button = getElementById<HTMLButtonElement>('listen-toggle');
  const status = getElementById('listen-status');
  const elapsed = formatElapsedClock(Date.now() - (state.startedAt ?? Date.now()));
  button.replaceChildren(
    createIcon(state.active ? 'square' : 'radio', { size: 14 }),
    ` ${state.active ? t('popup.listenStopWithTime', { time: elapsed }) : t('popup.listenThisTab')}`,
  );
  button.classList.toggle('is-recording', state.active);
  button.classList.toggle('btn-primary', !state.active);
  status.className = `small listen-status ${state.active && isListeningOnCurrentTab(state) ? 'status-error' : 'muted'}`;
  status.textContent = !state.active
    ? t('popup.listenHint')
    : isListeningOnCurrentTab(state)
      ? t('popup.capturedCount', { count: capturedSessionCount })
      : t('popup.recordingOtherTab', { tabId: state.scope.type === 'tab' ? state.scope.tabId : '' });
  getElementById('open-listen').textContent = t('popup.viewRecordingsCount', { count: capturedTotalCount });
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

// ───────────── Regras desta aba ─────────────

function createRuleHeadlineBadge(rule: Rule): HTMLElement {
  const badge = getRuleHeadlineBadge(rule);
  switch (badge.kind) {
    case 'delay': return createElement('span', { class: 'badge badge-delay' }, `+${badge.delayMs}ms`);
    case 'fail': return createElement('span', { class: 'badge badge-fail' }, t('badge.fail'));
    case 'mock': return createElement('span', { class: 'badge badge-mock' }, 'mock');
    case 'json': return createElement('span', { class: 'badge badge-request' }, 'json');
    case 'modify': return createElement('span', { class: 'badge' }, t('popup.badgeModify'));
  }
}

function createRuleItem(rule: Rule, isGroupDisabled: boolean): HTMLElement {
  const methodLabel = getRuleMethodLabel(rule.match.methods);
  const methodClass = rule.match.methods.length ? `method-${rule.match.methods[0].toLowerCase()}` : 'muted';
  return createElement('div', { class: `rule-item${isGroupDisabled ? ' is-group-disabled' : ''}${rule.enabled ? '' : ' is-off'}` },
    createElement('input', {
      type: 'checkbox', class: 'rule-check', checked: rule.enabled, title: t('popup.ruleToggleTitle'),
      onchange: (e: Event) => void saveRuleEnabled(rule.id, (e.target as HTMLInputElement).checked),
    }),
    createElement('div', { class: 'grow rule-item-body', title: `${rule.name}\n${rule.match.url}`, onclick: () => void openPanel({ rule: rule.id }) },
      createElement('div', { class: 'rule-item-line' },
        createElement('span', { class: `rule-method mono ${methodClass}` }, methodLabel),
        createElement('span', { class: 'rule-path mono' }, rule.match.url ? getShortUrlPath(rule.match.url) : t('popup.noUrl')),
      ),
      createElement('div', { class: 'rule-name' }, truncateText(rule.name, 44),
        isGroupDisabled ? createElement('span', { class: 'status-warn' }, ` · ${t('popup.groupDisabled')}`) : null),
    ),
    createRuleHeadlineBadge(rule),
  );
}

function isGroupExpanded(groupId: string, tabRuleCount: number): boolean {
  return groupExpandedById.get(groupId) ?? tabRuleCount > 0;
}

function createGroupCard(group: RuleGroup, groupRuleCount: number, tabRules: Rule[]): HTMLElement {
  const isExpanded = isGroupExpanded(group.id, tabRules.length);
  const card = createElement('div', { class: `group-card${isExpanded ? ' is-expanded' : ''}${group.enabled ? '' : ' is-off'}` },
    createElement('div', { class: 'group-item' },
      createElement('label', { class: 'switch', title: t('popup.groupToggleTitle') },
        createElement('input', {
          type: 'checkbox', checked: group.enabled,
          onchange: (e: Event) => void saveGroupEnabled(group.id, (e.target as HTMLInputElement).checked),
        }),
        createElement('span'),
      ),
      createElement('span', { class: 'group-name grow' }, createIcon('folder', { tone: 'ref' }), truncateText(group.name, 30)),
      createElement('button', {
        type: 'button', class: 'group-expand', title: t('popup.groupExpandTitle'), 'aria-expanded': String(isExpanded),
        onclick: () => {
          groupExpandedById.set(group.id, !isExpanded);
          void renderRulesByGroup();
        },
      }, t('popup.groupRuleCount', { count: groupRuleCount }), createIcon(isExpanded ? 'chevron-up' : 'chevron-down', { size: 12 })),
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

  const tabRules = rules.filter((r) => isRuleApplicableToTab(r, tabId));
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

// ───────────── Aplicadas nesta aba (feed ao vivo) ─────────────

function getStatusClass(status: number): string {
  if (status === 0 || status >= 500) return 'status-error';
  if (status >= 400) return 'status-warn';
  return 'status-ok';
}

async function renderHits(): Promise<void> {
  const container = getElementById('hits-list');
  const hits = currentTab?.id === undefined ? [] : getRecentTabHits(await getHitLog(), currentTab.id, 6);
  container.replaceChildren();
  if (hits.length === 0) {
    container.append(createElement('div', { class: 'muted small popup-empty' }, t('popup.noHits')));
    return;
  }
  for (const hit of hits) {
    const url = getMaskedText(hit.url);
    container.append(
      createElement('div', { class: 'hit', title: `${hit.ruleName}\n${hit.method} ${url}` },
        createElement('span', { class: `hit-method mono method-${hit.method.toLowerCase()}` }, hit.method),
        createElement('span', { class: 'hit-url grow mono' }, getShortUrlPath(url)),
        createElement('span', { class: `hit-status mono ${getStatusClass(hit.status)}` }, hit.status ? String(hit.status) : '×'),
        createElement('span', { class: 'hit-time muted' }, formatTime(hit.at)),
      ),
    );
  }
}

// ───────────── Gaveta "Regra rápida da aba" ─────────────

function fillQuickRuleOptions(): void {
  const methodSelect = getElementById<HTMLSelectElement>('quick-rule-method');
  const selectedMethod = methodSelect.value;
  methodSelect.replaceChildren(
    createElement('option', { value: '' }, t('popup.quickRuleAnyMethod')),
    ...QUICK_RULE_METHODS.map((method) => createElement('option', { value: method }, method)),
  );
  methodSelect.value = selectedMethod || 'GET';
  const statusSelect = getElementById<HTMLSelectElement>('quick-rule-status');
  const selectedStatus = statusSelect.value;
  const statusNames: Record<number, string> = { 200: 'OK', 401: 'Unauthorized', 429: 'Too Many Requests', 500: 'Server Error' };
  statusSelect.replaceChildren(...QUICK_RULE_STATUSES.map((status) =>
    createElement('option', { value: String(status) }, `${status} ${statusNames[status]}`)));
  statusSelect.value = selectedStatus || '200';
}

function switchQuickRuleDrawer(isOpen: boolean): void {
  const drawer = getElementById('quick-rule-drawer');
  drawer.classList.toggle('hidden', !isOpen);
  getElementById('new-tab-rule').setAttribute('aria-expanded', String(isOpen));
  if (isOpen) {
    getElementById('quick-rule-error').classList.add('hidden');
    getElementById<HTMLInputElement>('quick-rule-path').focus();
    drawer.scrollIntoView({ block: 'nearest' });
  }
}

async function saveQuickTabRule(): Promise<void> {
  if (currentTab?.id === undefined || !isCurrentTabAllowed()) return;
  const path = getElementById<HTMLInputElement>('quick-rule-path').value.trim();
  const error = getElementById('quick-rule-error');
  if (!path) {
    error.textContent = t('popup.quickRulePathRequired');
    error.classList.remove('hidden');
    getElementById<HTMLInputElement>('quick-rule-path').focus();
    return;
  }
  await saveRule(createQuickTabRule({
    method: getElementById<HTMLSelectElement>('quick-rule-method').value,
    path,
    status: Number(getElementById<HTMLSelectElement>('quick-rule-status').value),
    delayMs: Number(getElementById<HTMLInputElement>('quick-rule-delay').value),
    tab: { id: currentTab.id, title: currentTab.title, url: currentTab.url },
  }));
  getElementById<HTMLInputElement>('quick-rule-path').value = '';
  switchQuickRuleDrawer(false);
  showToast(t('popup.quickRuleSaved'));
}

// ───────────── Montagem ─────────────

async function renderPopupContent(): Promise<void> {
  renderTabSummary();
  fillQuickRuleOptions();
  await Promise.all([
    renderGlobalToggle(), renderEnvironmentPill(), refreshListenState(), renderRulesByGroup(), renderHits(),
    renderCdpStatus(), renderPageEngineStatus(), renderHazardBanner(),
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
  getElementById('listen-toggle').addEventListener('click', () => void switchListening());
  getElementById('open-listen').addEventListener('click', (e) => {
    e.preventDefault();
    void openPanel({ view: 'listen' });
  });
  getElementById('new-tab-rule').addEventListener('click', () => {
    switchQuickRuleDrawer(getElementById('quick-rule-drawer').classList.contains('hidden'));
  });
  getElementById('close-quick-rule').addEventListener('click', () => switchQuickRuleDrawer(false));
  getElementById('quick-rule-drawer').addEventListener('submit', (e) => {
    e.preventDefault();
    void saveQuickTabRule();
  });
  getElementById('quick-rule-open-editor').addEventListener('click', (e) => {
    e.preventDefault();
    if (currentTab?.id !== undefined) void openPanel({ newForTab: String(currentTab.id) });
  });
  getElementById('new-global-rule').addEventListener('click', () => void openPanel({ new: 'global' }));
  getElementById('open-panel').addEventListener('click', () => void openPanel());
}

/** Tudo ao vivo: regras, grupos, configurações, ambientes, LGPD, log, escuta e CDP. */
function watchStorageChanges(): void {
  chrome.storage.onChanged.addListener((changes) => {
    const has = (key: string) => key in changes;
    if (has(STORAGE_KEYS.rules) || has(STORAGE_KEYS.groups)) {
      void renderRulesByGroup();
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
    if (has(STORAGE_KEYS.listenState)) void refreshListenState();
    if (has(STORAGE_KEYS.hitLog)) void renderHits();
    if (has(STORAGE_KEYS.cdpStatus)) void renderCdpStatus();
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
  getElementById('made-by').replaceWith(createMadeByCredit());
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await renderPrivacyToggle();

  addPopupEventListeners();
  watchStorageChanges();
  watchCapturedExchanges();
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
