import { createElement, formatTime, getElementById, truncateText } from '../shared/dom';
import { applySavedPaletteAndWatchChanges } from '../shared/appearance';
import { createMadeByCredit, redrawMadeByCredit } from '../shared/brand';
import { createIcon, insertIconsFromDataAttributes } from '../shared/icons';
import { loadSavedLanguage, t, translateStaticElements, watchLanguageChanges } from '../shared/i18n';
import { isRuleApplicableToTab } from '../shared/match';
import {
  STORAGE_KEYS,
  getGroups,
  getHitLog,
  getListenState,
  getRules,
  getSettings,
  saveListenState,
  updateGroups,
  updateRules,
  saveSettings,
} from '../shared/storage';
import type { CdpErrorInfo, CdpStatus, Rule, RuleGroup, RuntimeMessage } from '../shared/types';

let currentTab: chrome.tabs.Tab | undefined;

/**
 * Abre o painel (ou foca o já aberto) mostrando o destino. Quem faz é o service worker:
 * o popup fecha ao perder o foco e não sobreviveria até mandar o destino ao painel.
 */
async function openPanel(query: Record<string, string> = {}): Promise<void> {
  const message: RuntimeMessage = { type: 'openPanelWithTarget', query };
  await chrome.runtime.sendMessage(message).catch(() => undefined);
  window.close();
}

function renderScopeBadge(rule: Rule): HTMLElement {
  return rule.scope.type === 'global'
    ? createElement('span', { class: 'badge badge-global' }, t('badge.global'))
    : createElement('span', { class: 'badge badge-tab' }, t('badge.tab'));
}

async function toggleRuleEnabled(ruleId: string, enabled: boolean): Promise<void> {
  await updateRules((rules) => rules.map((r) => (r.id === ruleId ? { ...r, enabled, updatedAt: Date.now() } : r)));
}

async function toggleGroupEnabled(groupId: string, enabled: boolean): Promise<void> {
  await updateGroups((groups) => groups.map((g) => (g.id === groupId ? { ...g, enabled } : g)));
}

async function renderListenControls(): Promise<void> {
  const state = await getListenState();
  const button = getElementById<HTMLButtonElement>('listen-toggle');
  const status = getElementById('listen-status');
  const isListeningHere = state.active
    && (state.scope.type === 'global' || state.scope.tabId === currentTab?.id);

  button.replaceChildren(createIcon(state.active ? 'square' : 'radio'), ` ${state.active ? t('listen.stop') : t('popup.listenThisTab')}`);
  button.className = `btn ${state.active ? 'btn-danger' : 'btn-primary'}`;
  status.className = `small grow ${isListeningHere ? 'status-error' : 'muted'}`;
  const recordingKey = state.scope.type === 'global'
    ? (state.engine === 'cdp' ? 'popup.recordingAllTabsFull' : 'popup.recordingAllTabs')
    : (state.engine === 'cdp' ? 'popup.recordingThisTabFull' : 'popup.recordingThisTab');
  status.textContent = !state.active
    ? t('popup.listenHint')
    : isListeningHere
      ? t(recordingKey)
      : t('popup.recordingOtherTab', { tabId: state.scope.type === 'tab' ? state.scope.tabId : '' });
}

async function toggleListening(): Promise<void> {
  const state = await getListenState();
  if (state.active) {
    await saveListenState({ ...state, active: false });
    return;
  }
  if (currentTab?.id === undefined) return;
  await saveListenState({
    active: true,
    engine: state.engine,
    scope: { type: 'tab', tabId: currentTab.id, tabTitle: currentTab.title, tabUrl: currentTab.url },
    startedAt: Date.now(),
  });
}

function renderGroupItem(group: RuleGroup, ruleCount: number): HTMLElement {
  return createElement('div', { class: 'group-item' },
    createElement('label', { class: 'switch' },
      createElement('input', {
        type: 'checkbox', checked: group.enabled,
        onchange: (e: Event) => void toggleGroupEnabled(group.id, (e.target as HTMLInputElement).checked),
      }),
      createElement('span'),
    ),
    createElement('span', { class: 'rule-name grow row', style: 'gap: 5px' }, createIcon('folder', { tone: 'ref' }), truncateText(group.name, 36)),
    createElement('span', { class: 'muted small' }, t('popup.groupRuleCount', { count: ruleCount })),
  );
}

function renderRuleItem(rule: Rule, isGroupDisabled: boolean): HTMLElement {
  return createElement('div', { class: `rule-item${isGroupDisabled ? ' is-group-disabled' : ''}` },
    createElement('label', { class: 'switch' },
      createElement('input', {
        type: 'checkbox',
        checked: rule.enabled,
        onchange: (e: Event) => void toggleRuleEnabled(rule.id, (e.target as HTMLInputElement).checked),
      }),
      createElement('span'),
    ),
    createElement('div', { class: 'grow', onclick: () => void openPanel({ rule: rule.id }) },
      createElement('div', { class: 'rule-name' }, truncateText(rule.name, 40)),
      isGroupDisabled ? createElement('div', { class: 'status-warn small' }, t('popup.groupDisabled')) : null,
      createElement('div', { class: 'muted small mono' }, truncateText(rule.match.url || t('popup.noUrl'), 48)),
    ),
    renderScopeBadge(rule),
    rule.engine === 'cdp' && createElement('span', { class: 'badge badge-cdp' }, 'cdp'),
    rule.mode === 'mock' && createElement('span', { class: 'badge badge-mock' }, 'mock'),
  );
}

/**
 * Grupos com as regras desta aba dentro de cada um (na ordem de prioridade), e depois as
 * regras sem grupo — a mesma organização da lista do painel. Cada grupo e cada regra têm seu switch.
 */
async function renderRulesByGroup(): Promise<void> {
  const container = getElementById('rules-list');
  container.replaceChildren();
  if (currentTab?.id === undefined) return;
  const tabId = currentTab.id;

  const [groups, rules] = await Promise.all([getGroups(), getRules()]);
  const tabRules = rules.filter((r) => isRuleApplicableToTab(r, tabId));
  const groupIds = new Set(groups.map((g) => g.id));

  for (const group of groups) {
    container.append(renderGroupItem(group, rules.filter((r) => r.groupId === group.id).length));
    const groupRules = tabRules.filter((r) => r.groupId === group.id);
    if (groupRules.length > 0) {
      container.append(createElement('div', { class: 'group-rules' }, ...groupRules.map((r) => renderRuleItem(r, !group.enabled))));
    }
  }

  // Regra com groupId de um grupo que não existe mais conta como sem grupo, como no painel.
  const ungroupedRules = tabRules.filter((r) => !r.groupId || !groupIds.has(r.groupId));
  if (groups.length > 0 && ungroupedRules.length > 0) {
    container.append(createElement('div', { class: 'muted small group-label' }, t('panel.noGroup')));
  }
  ungroupedRules.forEach((r) => container.append(renderRuleItem(r, false)));

  if (tabRules.length === 0) {
    container.append(createElement('div', { class: 'muted small' }, t('popup.noRulesForTab')));
  }
}

async function renderHits(): Promise<void> {
  const container = getElementById('hits-list');
  container.replaceChildren();
  const hits = (await getHitLog()).filter((h) => h.tabId === currentTab?.id).slice(-8).reverse();
  if (hits.length === 0) {
    container.append(createElement('div', { class: 'muted small' }, t('popup.noHits')));
    return;
  }
  for (const hit of hits) {
    container.append(
      createElement('div', { class: 'hit', title: `${hit.ruleName}\n${hit.method} ${hit.url}` },
        createElement('span', { class: 'muted' }, formatTime(hit.at)),
        createElement('span', { class: 'mono' }, String(hit.status)),
        createElement('span', { class: 'mono' }, hit.method),
        createElement('span', { class: 'url grow mono' }, hit.url),
      ),
    );
  }
}

/** Texto do último erro do CDP no idioma atual (o service worker grava só os dados). */
function formatCdpError(error: CdpErrorInfo | string): string {
  if (typeof error === 'string') return error; // formato antigo, gravado antes desta versão
  return error.tabId === undefined ? error.message : t('cdp.tabError', { tabId: error.tabId, error: error.message });
}

async function renderCdpStatus(): Promise<void> {
  const container = getElementById('cdp-status');
  container.replaceChildren();
  const message: RuntimeMessage = { type: 'getCdpStatus' };
  const status = (await chrome.runtime.sendMessage(message)) as CdpStatus;

  if (status.suspendedByUser) {
    container.append(
      createElement('span', { class: 'status-warn' }, `${t('popup.cdpPaused')} `),
      createElement('a', {
        href: '#',
        onclick: async (e: Event) => {
          e.preventDefault();
          const resume: RuntimeMessage = { type: 'resumeCdpEngine' };
          await chrome.runtime.sendMessage(resume);
          void renderCdpStatus();
        },
      }, createIcon('reload'), ` ${t('popup.cdpResume')}`),
    );
    return;
  }
  const isAttached = currentTab?.id !== undefined && status.attachedTabIds.includes(currentTab.id);
  container.append(
    isAttached
      ? createElement('span', { class: 'status-ok row', style: 'gap: 5px' }, createIcon('circle-dot'), t('popup.cdpActive'))
      : createElement('span', { class: 'muted row', style: 'gap: 5px' }, createIcon('circle'), t('popup.pageEngineOnly')),
  );
  if (status.lastError) {
    container.append(createElement('div', { class: 'status-error small' }, formatCdpError(status.lastError)));
  }
}

/** Content script vivo na aba? Sem ele o motor página não age (aba aberta antes da extensão). */
async function renderPageEngineStatus(): Promise<void> {
  const container = getElementById('page-engine-status');
  container.replaceChildren();
  if (currentTab?.id === undefined || !/^(https?|file):/i.test(currentTab.url ?? '')) {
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

async function renderGlobalToggle(): Promise<void> {
  const settings = await getSettings();
  const toggle = getElementById<HTMLInputElement>('global-toggle');
  toggle.checked = settings.enabled;
  getElementById('global-label').textContent = settings.enabled ? t('popup.enabled') : t('popup.disabled');
}

async function renderPopupContent(): Promise<void> {
  await Promise.all([
    renderGlobalToggle(), renderListenControls(), renderRulesByGroup(), renderHits(),
    renderCdpStatus(), renderPageEngineStatus(),
  ]);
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
  getElementById('tab-title').textContent = currentTab?.title || currentTab?.url || t('popup.tabWithoutAccess');

  getElementById<HTMLInputElement>('global-toggle').addEventListener('change', async (e) => {
    const settings = await getSettings();
    await saveSettings({ ...settings, enabled: (e.target as HTMLInputElement).checked });
  });
  getElementById('new-tab-rule').addEventListener('click', () => {
    if (currentTab?.id !== undefined) void openPanel({ newForTab: String(currentTab.id) });
  });
  getElementById('new-global-rule').addEventListener('click', () => void openPanel({ new: 'global' }));
  getElementById('open-panel').addEventListener('click', () => void openPanel());
  getElementById('open-settings').addEventListener('click', () => void openPanel({ view: 'settings' }));
  getElementById('open-help').addEventListener('click', () => void openPanel({ view: 'help' }));
  getElementById('listen-toggle').addEventListener('click', () => void toggleListening());
  getElementById('open-listen').addEventListener('click', (e) => {
    e.preventDefault();
    void openPanel({ view: 'listen' });
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (STORAGE_KEYS.rules in changes || STORAGE_KEYS.groups in changes) {
      void renderRulesByGroup();
    }
    if (STORAGE_KEYS.listenState in changes) void renderListenControls();
    if (STORAGE_KEYS.settings in changes) void renderGlobalToggle();
    if (STORAGE_KEYS.hitLog in changes) void renderHits();
    if (STORAGE_KEYS.cdpStatus in changes) void renderCdpStatus();
  });

  await renderPopupContent();
  // Idioma trocado nas Configurações com o popup aberto: redesenha no idioma novo.
  watchLanguageChanges(() => {
    translateStaticElements();
    redrawMadeByCredit();
    getElementById('tab-title').textContent = currentTab?.title || currentTab?.url || t('popup.tabWithoutAccess');
    void renderPopupContent();
  });
}

void initPopup();
