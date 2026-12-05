/**
 * Aba "Sessões" do painel: lista das sessões gravadas (data, aba, duração, tamanho), o player com
 * a Rede e o Console sincronizados, e a exportação em .json ou .html autocontido. O player
 * (rrweb-player) fica em session-player.js e só é carregado quando a aba é aberta.
 */
import { createElement, getElementById, showToast } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { showConfirmDialog } from '../shared/app-dialog';
import { getCurrentLanguage, t } from '../shared/i18n';
import { formatElapsedClock } from '../shared/popup-model';
import { maskSensitiveText } from '../shared/sensitive-data';
import { SESSION_CHANNEL_NAME, clearSessions, getSessionData, getSessionMetas, removeSession, type SessionChannelMessage } from '../shared/session-db';
import {
  SESSION_MAX_BYTES, SESSION_MAX_DURATION_MS, buildSessionExportFile, buildSessionPlayerHtml,
  type SessionData, type SessionMeta, type SessionRecordingState,
} from '../shared/session-recording';
import { STORAGE_KEYS, getSessionRecordingState } from '../shared/storage';
import type { RuntimeMessage } from '../shared/types';
import { getLoadedSessionPlayer, type SessionPlayerGlobal } from '../session-player/session-player-api';
import type { SessionViewer, SessionViewerLabels } from '../session-player/session-viewer';
import { isSensitiveDataMaskEnabled } from './privacy-mask';
import { createSessionBugReportButton } from './bug-report-button';
import { createSessionSummaryButton } from './session-summary';
import { createPaneResizer } from './pane-resizer';

let metas: SessionMeta[] = [];
let selectedSessionId: string | undefined;
let recordingState: SessionRecordingState | undefined;
let viewer: SessionViewer | undefined;
/** Sessão aberta no player (para não remontar à toa a cada atualização da lista). */
let viewerSessionId: string | undefined;
let playerLoading: Promise<SessionPlayerGlobal> | undefined;
let isViewVisible = false;
let listRenderScheduled = false;

function formatSessionSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getDisplayText(text: string): string {
  return isSensitiveDataMaskEnabled() ? maskSensitiveText(text) : text;
}

function isRecording(meta: SessionMeta): boolean {
  return recordingState?.sessionId === meta.id;
}

function getStopReasonText(meta: SessionMeta): string | undefined {
  switch (meta.stopReason) {
    case 'duration': return t('sessions.stopReasonDuration');
    case 'size': return t('sessions.stopReasonSize');
    case 'tabClosed': return t('sessions.stopReasonTabClosed');
    default: return undefined;
  }
}

/** Textos do player (o bundle do player não tem o i18n: recebe prontos). */
function getViewerLabels(): SessionViewerLabels {
  return {
    network: t('sessions.network'),
    console: t('sessions.console'),
    noVideo: t('sessions.noVideo'),
    noNetwork: t('sessions.noNetwork'),
    noConsole: t('sessions.noConsole'),
    requestHeaders: t('sessions.requestHeaders'),
    responseHeaders: t('sessions.responseHeaders'),
    requestBody: t('sessions.requestBody'),
    responseBody: t('sessions.responseBody'),
    failed: t('sessions.failed'),
    truncated: t('sessions.truncated'),
    jumpTitle: t('sessions.jumpTitle'),
  };
}

/** Carrega o bundle do player e o CSS do rrweb-player (uma vez por painel). */
function loadSessionPlayer(): Promise<SessionPlayerGlobal> {
  const loaded = getLoadedSessionPlayer();
  if (loaded) return Promise.resolve(loaded);
  playerLoading ??= new Promise((resolve, reject) => {
    document.head.append(createElement('link', { rel: 'stylesheet', href: 'vendor/rrweb-player.css' }));
    const script = createElement('script', { src: 'session-player.js' });
    script.addEventListener('load', () => {
      const player = getLoadedSessionPlayer();
      if (player) resolve(player);
      else reject(new Error('session-player.js'));
    });
    script.addEventListener('error', () => {
      playerLoading = undefined;
      reject(new Error('session-player.js'));
    });
    document.head.append(script);
  });
  return playerLoading;
}

// ───────────────────────────── lista ─────────────────────────────

function createSessionBadges(meta: SessionMeta): HTMLElement {
  const stopReason = getStopReasonText(meta);
  return createElement('div', { class: 'session-badges' },
    isRecording(meta) && createElement('span', { class: 'badge session-badge-recording' }, t('sessions.recording')),
    stopReason && meta.stopReason !== 'user' && createElement('span', { class: 'badge session-badge-stopped', title: stopReason }, stopReason),
    meta.isMasked && createElement('span', { class: 'badge session-badge-masked', title: t('sessions.maskedTitle') }, createIcon('lock', { size: 10 }), ` ${t('sessions.masked')}`),
  );
}

function createSessionItem(meta: SessionMeta): HTMLElement {
  const date = new Date(meta.startedAt).toLocaleString(getCurrentLanguage());
  const title = getDisplayText(meta.title || meta.url);
  const item = createElement('div', {
    class: `card session-item${meta.id === selectedSessionId ? ' selected' : ''}${isRecording(meta) ? ' is-recording' : ''}`,
    'data-session-id': meta.id,
    role: 'button',
    tabindex: 0,
  },
  createElement('div', { class: 'session-item-head' },
    createElement('span', { class: 'session-item-title grow', title }, title),
    createElement('button', {
      type: 'button', class: 'icon-button session-remove', title: t('sessions.removeTitle'), 'aria-label': t('sessions.removeTitle'),
      onclick: (event: Event) => {
        event.stopPropagation();
        void removeSessionWithConfirm(meta);
      },
    }, createIcon('trash', { size: 13, tone: 'guard' })),
  ),
  createElement('div', { class: 'session-item-url mono', title: getDisplayText(meta.url) }, getDisplayText(meta.url)),
  createElement('div', { class: 'session-item-meta mono' },
    `${date} · ${t('sessions.tabLabel', { tabId: meta.tabId })} · ${formatElapsedClock(meta.durationMs)} · ${formatSessionSize(meta.sizeBytes)}`),
  createElement('div', { class: 'session-item-counts' },
    t('sessions.counts', { dom: meta.domEventCount, network: meta.networkCount, console: meta.consoleCount })),
  createSessionBadges(meta),
  );
  const select = () => selectSession(meta.id);
  item.addEventListener('click', select);
  item.addEventListener('keydown', (event) => {
    // Só no próprio item: Enter no botão de remover (filho) segue com o botão.
    if (event.target === item && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      select();
    }
  });
  return item;
}

function renderSessionList(): void {
  const list = getElementById('sessions-list');
  if (metas.length === 0) {
    list.replaceChildren(createElement('div', { class: 'empty session-empty' }, t('sessions.empty')));
    return;
  }
  list.replaceChildren(...metas.map(createSessionItem));
}

function scheduleSessionListRender(): void {
  if (listRenderScheduled) return;
  listRenderScheduled = true;
  requestAnimationFrame(() => {
    listRenderScheduled = false;
    if (isViewVisible) renderSessionList();
  });
}

async function removeSessionWithConfirm(meta: SessionMeta): Promise<void> {
  if (isRecording(meta)) await stopRecordingFromPanel();
  if (!await showConfirmDialog({
    title: t('dialog.removeSessionTitle'), message: t('sessions.removeConfirm', { title: getDisplayText(meta.title || meta.url) }),
    confirmLabel: t('dialog.erase'), tone: 'danger',
  })) return;
  await removeSession(meta.id);
  notifySessionsRemoved();
  if (selectedSessionId === meta.id) selectedSessionId = undefined;
  await refreshSessionMetas();
}

async function clearAllSessionsWithConfirm(): Promise<void> {
  if (metas.length === 0 || !await showConfirmDialog({
    title: t('dialog.clearSessionsTitle'), message: t('sessions.clearAllConfirm'), confirmLabel: t('dialog.erase'), tone: 'danger',
  })) return;
  await clearSessions(recordingState?.sessionId);
  notifySessionsRemoved();
  if (selectedSessionId !== recordingState?.sessionId) selectedSessionId = undefined;
  await refreshSessionMetas();
}

function notifySessionsRemoved(): void {
  const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
  const message: SessionChannelMessage = { type: 'sessionsRemoved' };
  channel.postMessage(message);
  channel.close();
}

async function stopRecordingFromPanel(): Promise<void> {
  const message: RuntimeMessage = { type: 'stopSessionRecording' };
  await chrome.runtime.sendMessage(message);
}

// ───────────────────────────── detalhe e player ─────────────────────────────

function destroyViewer(): void {
  viewer?.destroy();
  viewer = undefined;
  viewerSessionId = undefined;
}

function selectSession(sessionId: string): void {
  if (selectedSessionId === sessionId && viewerSessionId === sessionId) return;
  selectedSessionId = sessionId;
  renderSessionList();
  void renderSessionDetail();
}

function createDetailHeader(meta: SessionMeta, data?: SessionData): HTMLElement {
  const stopReason = getStopReasonText(meta);
  return createElement('div', { class: 'session-detail-header' },
    createElement('div', { class: 'grow session-detail-titles' },
      createElement('h2', {}, getDisplayText(meta.title || meta.url)),
      createElement('div', { class: 'session-item-url mono' }, getDisplayText(meta.url)),
      createElement('div', { class: 'session-item-meta' },
        [
          new Date(meta.startedAt).toLocaleString(getCurrentLanguage()),
          formatElapsedClock(meta.durationMs),
          formatSessionSize(meta.sizeBytes),
          stopReason && meta.stopReason !== 'user' ? stopReason : '',
        ].filter(Boolean).join(' · ')),
    ),
    isRecording(meta)
      ? createElement('button', { type: 'button', class: 'btn btn-danger', id: 'session-stop', onclick: () => void stopRecordingFromPanel() },
        createIcon('square', { size: 13 }), ` ${t('sessions.stop')}`)
      : createElement('div', { class: 'session-export-actions' },
        createSessionBugReportButton(meta),
        createSessionSummaryButton(data),
        createElement('button', {
          type: 'button', class: 'btn', id: 'session-export-json', disabled: !data,
          onclick: () => data && exportSessionJson(data),
        }, createIcon('file-json', { size: 13, tone: 'outgoing' }), ` ${t('sessions.exportJson')}`),
        createElement('button', {
          type: 'button', class: 'btn btn-primary', id: 'session-export-html', title: t('sessions.exportHtmlTitle'), disabled: !data,
          onclick: () => data && void exportSessionHtml(data),
        }, createIcon('upload', { size: 13 }), ` ${t('sessions.exportHtml')}`),
      ),
  );
}

async function renderSessionDetail(): Promise<void> {
  const detail = getElementById('sessions-detail');
  const meta = metas.find((m) => m.id === selectedSessionId);
  if (!meta) {
    destroyViewer();
    detail.replaceChildren(createElement('div', { class: 'empty' }, t(metas.length ? 'sessions.selectHint' : 'sessions.emptyDetail')));
    return;
  }
  if (isRecording(meta)) {
    destroyViewer();
    detail.replaceChildren(createDetailHeader(meta), createElement('div', { class: 'empty' }, t('sessions.recordingHint')));
    return;
  }
  destroyViewer();
  const sessionId = meta.id;
  viewerSessionId = sessionId;
  try {
    const [player, data] = await Promise.all([loadSessionPlayer(), getSessionData(sessionId)]);
    if (selectedSessionId !== sessionId) return;
    if (!data) {
      detail.replaceChildren(createElement('div', { class: 'empty' }, t('sessions.notFound')));
      return;
    }
    const viewerContainer = createElement('div', { class: 'session-viewer-container' });
    detail.replaceChildren(createDetailHeader(data.meta, data), viewerContainer);
    viewer = player.mountSessionViewer(viewerContainer, data, getViewerLabels());
  } catch (error) {
    viewerSessionId = undefined;
    detail.replaceChildren(createElement('div', { class: 'empty' }, t('sessions.loadFailed', { error: String(error) })));
  }
}

// ───────────────────────────── exportação ─────────────────────────────

function getSessionFileName(meta: SessionMeta, extension: string): string {
  const stamp = new Date(meta.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `webhuttbr-sessao-${stamp}.${extension}`;
}

function downloadTextFile(text: string, fileName: string, type: string): void {
  const blob = new Blob([text], { type });
  const link = createElement('a', { href: URL.createObjectURL(blob), download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function exportSessionJson(data: SessionData): void {
  downloadTextFile(JSON.stringify(buildSessionExportFile(data)), getSessionFileName(data.meta, 'json'), 'application/json');
  showToast(t('sessions.exportDone'));
}

async function fetchExtensionText(path: string): Promise<string> {
  const response = await fetch(chrome.runtime.getURL(path));
  if (!response.ok) throw new Error(path);
  return response.text();
}

/** .html autocontido: o player (session-player.js) e o CSS vão inline, sem nada de fora. */
async function exportSessionHtml(data: SessionData): Promise<void> {
  try {
    const [playerScript, styles, playerStyles] = await Promise.all([
      fetchExtensionText('session-player.js'), fetchExtensionText('styles.css'), fetchExtensionText('vendor/rrweb-player.css'),
    ]);
    const html = buildSessionPlayerHtml({
      data,
      title: `${t('sessions.exportHeading')} — ${data.meta.title || data.meta.url}`,
      language: getCurrentLanguage(),
      labels: {
        ...getViewerLabels(),
        heading: t('sessions.exportHeading'),
        recordedAt: t('sessions.recordedAt'),
        duration: t('sessions.duration'),
        masked: t('sessions.maskedTitle'),
        invalidFile: t('sessions.invalidFile'),
      },
      // As fontes do styles.css são da extensão (fonts/…): fora dela, caem nas fontes do sistema.
      css: `${styles}\n${playerStyles}`,
      playerScript,
    });
    downloadTextFile(html, getSessionFileName(data.meta, 'html'), 'text/html');
    showToast(t('sessions.exportDone'));
  } catch (error) {
    showToast(t('sessions.loadFailed', { error: String(error) }), 'error');
  }
}

// ───────────────────────────── estado ─────────────────────────────

async function refreshSessionMetas(): Promise<void> {
  metas = await getSessionMetas().catch((): SessionMeta[] => []);
  if (!isViewVisible) return;
  renderSessionList();
  if (selectedSessionId !== viewerSessionId || !metas.some((m) => m.id === selectedSessionId)) void renderSessionDetail();
}

function setSessionsTabRecording(isActive: boolean): void {
  document.querySelector('.app-rail .rail-item[data-view="sessions"]')?.classList.toggle('is-recording', isActive);
}

/** Uma sessão mudou (lote novo, parada): atualiza a lista e, se ela terminou, abre o player. */
function updateSessionMeta(meta: SessionMeta): void {
  const index = metas.findIndex((m) => m.id === meta.id);
  const wasRecording = index >= 0 && metas[index].endedAt === undefined;
  if (index >= 0) metas[index] = meta;
  else metas = [meta, ...metas];
  if (!isViewVisible) return;
  scheduleSessionListRender();
  // Terminou de gravar, ou é a sessão escolhida que ainda não estava na lista (gravação recém-começada).
  const isNewSelected = index < 0 && meta.id === selectedSessionId;
  if (meta.id === selectedSessionId && ((wasRecording && meta.endedAt !== undefined) || isNewSelected)) void renderSessionDetail();
}

/** Título, explicação e "Limpar tudo" (redesenhados quando o idioma muda). */
function renderSessionsHeader(): void {
  document.getElementById('sessions-head')?.replaceChildren(
    createElement('div', { class: 'grow' },
      createElement('h2', {}, t('sessions.title')),
      createElement('p', { class: 'log-subtitle' }, t('sessions.subtitle', {
        duration: formatElapsedClock(SESSION_MAX_DURATION_MS), size: formatSessionSize(SESSION_MAX_BYTES),
      })),
    ),
    createElement('button', { type: 'button', class: 'btn', id: 'sessions-clear', onclick: () => void clearAllSessionsWithConfirm() },
      createIcon('eraser', { size: 13, tone: 'guard' }), ` ${t('sessions.clearAll')}`),
  );
}

export async function initSessionsView(): Promise<void> {
  const sidebar = createElement('aside', { class: 'sessions-sidebar' },
    createElement('div', { class: 'log-head sessions-head', id: 'sessions-head' }),
    createElement('div', { id: 'sessions-list', class: 'sessions-list' }),
  );
  const layout = createElement('div', { class: 'sessions-layout' },
    sidebar,
    createElement('section', { id: 'sessions-detail', class: 'sessions-detail' }),
  );
  sidebar.append(createPaneResizer({
    paneId: 'sessionsList', container: layout, getPane: () => sidebar, cssVariable: '--sessions-list-width', edge: 'end',
    labelKey: 'paneResizer.sessions',
  }));
  getElementById('sessions-view').replaceChildren(layout);
  renderSessionsHeader();
  recordingState = await getSessionRecordingState();
  setSessionsTabRecording(!!recordingState);

  const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<SessionChannelMessage>) => {
    if (event.data.type === 'sessionUpdated') updateSessionMeta(event.data.meta);
    else void refreshSessionMetas();
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !(STORAGE_KEYS.sessionRecording in changes)) return;
    recordingState = changes[STORAGE_KEYS.sessionRecording].newValue as SessionRecordingState | undefined;
    setSessionsTabRecording(!!recordingState);
    if (!isViewVisible) return;
    scheduleSessionListRender();
    // Começou uma gravação: mostra ela; parou: o lote final chega pelo canal e o player abre.
    if (recordingState) selectSession(recordingState.sessionId);
  });
}

/** Aba Sessões visível ou escondida (o player é desmontado ao sair, para parar o vídeo). */
export function setSessionsViewVisible(isVisible: boolean): void {
  if (isViewVisible === isVisible) return;
  isViewVisible = isVisible;
  if (!isVisible) {
    destroyViewer();
    return;
  }
  void (async () => {
    metas = await getSessionMetas().catch((): SessionMeta[] => []);
    if (!isViewVisible) return;
    selectedSessionId ??= recordingState?.sessionId ?? metas[0]?.id;
    renderSessionList();
    void renderSessionDetail();
  })();
}

/** Idioma ou máscara LGPD mudou: redesenha os textos (o player é remontado com os textos novos). */
export function redrawSessionsView(): void {
  renderSessionsHeader();
  if (!isViewVisible) return;
  renderSessionList();
  destroyViewer();
  void renderSessionDetail();
}
