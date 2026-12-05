/**
 * Bundle do player de sessão (session-player.js). Duas utilidades:
 * - o painel carrega este arquivo só ao abrir a aba Sessões e usa `webHuttBrSessionPlayer`;
 * - o HTML exportado leva este mesmo arquivo inline e monta sozinho a sessão embutida na página.
 */
import { formatSessionOffset, mountSessionViewer, type SessionViewerLabels } from './session-viewer';
import { parseSessionExportFile } from '../shared/session-recording';
import { SESSION_PLAYER_GLOBAL_NAME, type SessionPlayerGlobal } from './session-player-api';

const playerGlobal: SessionPlayerGlobal = { mountSessionViewer };
(globalThis as unknown as Record<string, SessionPlayerGlobal>)[SESSION_PLAYER_GLOBAL_NAME] = playerGlobal;

/** Textos do cabeçalho da página exportada (além dos do player). */
interface ExportPageLabels extends SessionViewerLabels {
  heading: string;
  recordedAt: string;
  duration: string;
  masked: string;
  invalidFile: string;
}

function readEmbeddedJson(id: string): unknown {
  const element = document.getElementById(id);
  if (!element?.textContent) return undefined;
  try {
    return JSON.parse(element.textContent);
  } catch {
    return undefined;
  }
}

/** Página exportada: monta o cabeçalho e o player com a sessão embutida. */
function mountEmbeddedSession(): void {
  const root = document.getElementById('session-viewer-root');
  if (!root) return;
  const labels = readEmbeddedJson('webhuttbr-session-labels') as ExportPageLabels | undefined;
  const data = parseSessionExportFile(readEmbeddedJson('webhuttbr-session-data'));
  if (!labels || !data) {
    root.textContent = labels?.invalidFile ?? 'Invalid session file.';
    return;
  }
  const header = document.createElement('header');
  header.className = 'session-export-header';
  const title = document.createElement('h1');
  title.textContent = data.meta.title || data.meta.url;
  const url = document.createElement('div');
  url.className = 'session-export-url mono';
  url.textContent = data.meta.url;
  const meta = document.createElement('div');
  meta.className = 'session-export-meta';
  meta.textContent = [
    `${labels.recordedAt}: ${new Date(data.meta.startedAt).toLocaleString(document.documentElement.lang || undefined)}`,
    `${labels.duration}: ${formatSessionOffset(data.meta.durationMs)}`,
    data.meta.isMasked ? labels.masked : '',
  ].filter(Boolean).join(' · ');
  const brand = document.createElement('div');
  brand.className = 'session-export-brand';
  brand.textContent = labels.heading;
  header.append(brand, title, url, meta);
  const viewerContainer = document.createElement('div');
  root.replaceChildren(header, viewerContainer);
  mountSessionViewer(viewerContainer, data, labels);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountEmbeddedSession);
  else mountEmbeddedSession();
}
