/**
 * Player da sessão: vídeo do DOM (rrweb-player) com a linha do tempo e, embaixo, a Rede e o
 * Console sincronizados com o tempo do vídeo (o que ainda não aconteceu fica apagado; clicar numa
 * linha pula o vídeo para aquele momento). Usado pelo painel e pelo HTML exportado, por isso não
 * usa chrome.* nem o i18n: os textos chegam prontos em `labels`.
 */
import RrwebPlayer from 'rrweb-player';
import {
  findLastSessionEntryAtOffset, getSessionTimelineStart, getSessionTimeOffset,
  type SessionConsoleEntry, type SessionData, type SessionNetworkEntry,
} from '../shared/session-recording';

export interface SessionViewerLabels {
  network: string;
  console: string;
  noVideo: string;
  noNetwork: string;
  noConsole: string;
  requestHeaders: string;
  responseHeaders: string;
  requestBody: string;
  responseBody: string;
  failed: string;
  truncated: string;
  jumpTitle: string;
}

export interface SessionViewer {
  /** Pula o vídeo para `offset` ms do início (e atualiza as listas). */
  goToOffset(offset: number): void;
  destroy(): void;
}

type Child = Node | string | null | undefined | false;

/** createElement mínimo (o player exportado não leva o dom.ts do painel, que puxa o i18n). */
function createNode<K extends keyof HTMLElementTagNameMap>(
  tag: K, attributes: Record<string, string | undefined> = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) element.setAttribute(key, value);
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) element.append(child);
  }
  return element;
}

/** Posição no vídeo como m:ss.d (ex.: 1:05.3). */
export function formatSessionOffset(offset: number): string {
  const totalTenths = Math.floor(Math.max(0, offset) / 100);
  const minutes = Math.floor(totalTenths / 600);
  const seconds = Math.floor((totalTenths % 600) / 10);
  return `${minutes}:${String(seconds).padStart(2, '0')}.${totalTenths % 10}`;
}

function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function getStatusClass(entry: SessionNetworkEntry): string {
  if (entry.error || entry.status === undefined) return 'is-failed';
  if (entry.status >= 500) return 'is-5xx';
  if (entry.status >= 400) return 'is-4xx';
  if (entry.status >= 300) return 'is-3xx';
  return 'is-2xx';
}

interface SyncedList {
  offsets: number[];
  rows: HTMLElement[];
  currentIndex: number;
}

export function mountSessionViewer(container: HTMLElement, data: SessionData, labels: SessionViewerLabels): SessionViewer {
  const timelineStart = getSessionTimelineStart(data);
  const networkOffsets = data.network.map((entry) => getSessionTimeOffset(entry.startedAt, timelineStart));
  const consoleOffsets = data.console.map((entry) => getSessionTimeOffset(entry.at, timelineStart));

  const playerHost = createNode('div', { class: 'session-player-host' });
  const networkTab = createNode('button', { type: 'button', class: 'active', role: 'tab', 'aria-selected': 'true', 'data-session-tab': 'network' },
    `${labels.network} (${data.network.length})`);
  const consoleTab = createNode('button', { type: 'button', role: 'tab', 'aria-selected': 'false', 'data-session-tab': 'console' },
    `${labels.console} (${data.console.length})`);
  const networkList = createNode('div', { class: 'session-sync-list', 'data-session-list': 'network' });
  const consoleList = createNode('div', { class: 'session-sync-list hidden', 'data-session-list': 'console' });
  const detail = createNode('div', { class: 'session-entry-detail hidden' });
  const viewer = createNode('div', { class: 'session-viewer' },
    playerHost,
    createNode('div', { class: 'session-sync' },
      createNode('div', { class: 'segmented session-sync-tabs', role: 'tablist' }, networkTab, consoleTab),
      networkList,
      consoleList,
      detail,
    ),
  );
  container.replaceChildren(viewer);

  /** Métodos do componente Svelte (os tipos do svelte não vêm junto com o rrweb-player). */
  type SvelteComponentApi = { $set(props: Record<string, unknown>): void; $destroy(): void };
  let player: (RrwebPlayer & SvelteComponentApi) | undefined;
  let currentOffset = 0;

  function goToOffset(offset: number): void {
    currentOffset = offset;
    player?.goto(offset, false);
    updateSyncedLists(offset);
  }

  // ── listas ──

  function createNetworkRow(entry: SessionNetworkEntry, index: number): HTMLElement {
    const statusText = entry.error ? labels.failed : String(entry.status ?? '');
    const row = createNode('button', { type: 'button', class: 'session-sync-row', title: labels.jumpTitle, 'data-session-index': String(index) },
      createNode('span', { class: 'session-sync-time mono' }, formatSessionOffset(networkOffsets[index])),
      createNode('span', { class: `session-network-status mono ${getStatusClass(entry)}` }, statusText),
      createNode('span', { class: 'session-network-method mono' }, entry.method),
      createNode('span', { class: 'session-sync-text mono' }, entry.url),
    );
    row.addEventListener('click', () => {
      goToOffset(networkOffsets[index]);
      showNetworkDetail(entry);
      selectRow(networkList, row);
    });
    return row;
  }

  function createConsoleRow(entry: SessionConsoleEntry, index: number): HTMLElement {
    const row = createNode('button', { type: 'button', class: `session-sync-row is-${entry.level}`, title: labels.jumpTitle, 'data-session-index': String(index) },
      createNode('span', { class: 'session-sync-time mono' }, formatSessionOffset(consoleOffsets[index])),
      createNode('span', { class: 'session-console-level mono' }, entry.source === 'console' ? entry.level : entry.source),
      createNode('span', { class: 'session-sync-text mono' }, entry.text),
    );
    row.addEventListener('click', () => {
      goToOffset(consoleOffsets[index]);
      detail.classList.add('hidden');
      selectRow(consoleList, row);
    });
    return row;
  }

  function selectRow(list: HTMLElement, row: HTMLElement): void {
    list.querySelectorAll('.session-sync-row.selected').forEach((element) => element.classList.remove('selected'));
    row.classList.add('selected');
  }

  function createHeadersBlock(title: string, headers: SessionNetworkEntry['requestHeaders'] | undefined): Child {
    if (!headers?.length) return null;
    return createNode('details', {},
      createNode('summary', {}, `${title} (${headers.length})`),
      createNode('pre', { class: 'session-detail-pre mono' }, headers.map((header) => `${header.name}: ${header.value}`).join('\n')),
    );
  }

  function createBodyBlock(title: string, body: string | undefined): Child {
    if (body === undefined || body === '') return null;
    return createNode('details', { open: '' },
      createNode('summary', {}, title),
      createNode('pre', { class: 'session-detail-pre mono' }, tryFormatJson(body)),
    );
  }

  function showNetworkDetail(entry: SessionNetworkEntry): void {
    detail.replaceChildren(createNode('div', { class: 'session-detail-body' },
      createNode('div', { class: 'session-detail-head mono' },
        `${entry.method} ${entry.url}`),
      createNode('div', { class: 'session-detail-meta' },
        [
          entry.error ? `${labels.failed}: ${entry.error}` : `${entry.status ?? ''} ${entry.statusText ?? ''}`.trim(),
          entry.durationMs !== undefined ? `${entry.durationMs} ms` : '',
          entry.resourceType,
          entry.appliedRuleName ? `WebHuttBr: ${entry.appliedRuleName}` : '',
          entry.bodyTruncated ? labels.truncated : '',
        ].filter(Boolean).join(' · ')),
      createHeadersBlock(labels.requestHeaders, entry.requestHeaders),
      createBodyBlock(labels.requestBody, entry.requestBody),
      createHeadersBlock(labels.responseHeaders, entry.responseHeaders),
      createBodyBlock(labels.responseBody, entry.responseBody),
    ));
    detail.classList.remove('hidden');
  }

  const network: SyncedList = { offsets: networkOffsets, rows: data.network.map(createNetworkRow), currentIndex: -2 };
  const consoleSync: SyncedList = { offsets: consoleOffsets, rows: data.console.map(createConsoleRow), currentIndex: -2 };
  if (network.rows.length) networkList.append(...network.rows);
  else networkList.append(createNode('div', { class: 'session-sync-empty' }, labels.noNetwork));
  if (consoleSync.rows.length) consoleList.append(...consoleSync.rows);
  else consoleList.append(createNode('div', { class: 'session-sync-empty' }, labels.noConsole));

  /** Marca o que já aconteceu no tempo atual e rola até a última linha que aconteceu. */
  function updateSyncedList(list: SyncedList, scrollContainer: HTMLElement, offset: number): void {
    const index = findLastSessionEntryAtOffset(list.offsets, offset);
    if (index === list.currentIndex) return;
    list.currentIndex = index;
    list.rows.forEach((row, rowIndex) => {
      row.classList.toggle('is-future', rowIndex > index);
      row.classList.toggle('is-current', rowIndex === index);
    });
    const currentRow = list.rows[index];
    if (currentRow && !scrollContainer.classList.contains('hidden')) {
      const top = currentRow.offsetTop - scrollContainer.offsetTop;
      if (top < scrollContainer.scrollTop || top > scrollContainer.scrollTop + scrollContainer.clientHeight - currentRow.offsetHeight) {
        scrollContainer.scrollTop = Math.max(0, top - scrollContainer.clientHeight / 2);
      }
    }
  }

  function updateSyncedLists(offset: number): void {
    updateSyncedList(network, networkList, offset);
    updateSyncedList(consoleSync, consoleList, offset);
  }

  function showSyncTab(tab: 'network' | 'console'): void {
    networkTab.classList.toggle('active', tab === 'network');
    consoleTab.classList.toggle('active', tab === 'console');
    networkTab.setAttribute('aria-selected', String(tab === 'network'));
    consoleTab.setAttribute('aria-selected', String(tab === 'console'));
    networkList.classList.toggle('hidden', tab !== 'network');
    consoleList.classList.toggle('hidden', tab !== 'console');
    detail.classList.add('hidden');
    network.currentIndex = -2;
    consoleSync.currentIndex = -2;
    updateSyncedLists(currentOffset);
  }
  networkTab.addEventListener('click', () => showSyncTab('network'));
  consoleTab.addEventListener('click', () => showSyncTab('console'));

  // ── vídeo ──

  /** Tamanho do vídeo: a largura do container, em 16:9, sem passar de 55% da altura da janela. */
  function getPlayerSize(): { width: number; height: number } {
    const width = Math.max(320, playerHost.clientWidth || container.clientWidth || 800);
    const height = Math.max(200, Math.min(Math.round(width * 0.5625), Math.round(window.innerHeight * 0.55)));
    return { width, height };
  }

  let resizeObserver: ResizeObserver | undefined;
  // O rrweb precisa de pelo menos 2 eventos (meta + snapshot) para montar o vídeo.
  if (data.dom.length >= 2) {
    try {
      player = new RrwebPlayer({
        target: playerHost,
        props: {
          events: data.dom as never,
          ...getPlayerSize(),
          autoPlay: false,
          showController: true,
          skipInactive: true,
          mouseTail: false,
        },
      }) as RrwebPlayer & SvelteComponentApi;
      player.addEventListener('ui-update-current-time', (detail) => {
        const offset = (detail as { payload?: number }).payload;
        if (typeof offset !== 'number') return;
        currentOffset = offset;
        updateSyncedLists(offset);
      });
      let lastWidth = playerHost.clientWidth;
      resizeObserver = new ResizeObserver(() => {
        if (!player || Math.abs(playerHost.clientWidth - lastWidth) < 8) return;
        lastWidth = playerHost.clientWidth;
        player.$set(getPlayerSize());
        player.triggerResize();
      });
      resizeObserver.observe(playerHost);
    } catch (error) {
      player = undefined;
      playerHost.replaceChildren(createNode('div', { class: 'session-no-video' }, `${labels.noVideo} (${String(error)})`));
    }
  } else {
    playerHost.replaceChildren(createNode('div', { class: 'session-no-video' }, labels.noVideo));
  }
  updateSyncedLists(0);

  return {
    goToOffset,
    destroy() {
      resizeObserver?.disconnect();
      try {
        player?.getReplayer().destroy();
        player?.$destroy();
      } catch {
        // Player já desmontado.
      }
      player = undefined;
      container.replaceChildren();
    },
  };
}
