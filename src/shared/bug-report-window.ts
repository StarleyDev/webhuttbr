/**
 * Abre a janela do relatório de bug (bug-report.html) para uma aba, a partir do popup (aba atual)
 * ou do painel (Escuta e Sessões). Janela própria: o print da aba é tirado dali sem o popup fechar
 * no meio e sem tapar a página.
 */

export interface BugReportTarget {
  /** Aba do relatório; sem ela, a janela pergunta qual. */
  tabId?: number;
  /** Sessão gravada a usar (passos e console); sem ela, a mais recente da aba. */
  sessionId?: string;
}

export const BUG_REPORT_PAGE = 'bug-report.html';

export function getBugReportPageUrl(target: BugReportTarget): string {
  const params = new URLSearchParams();
  if (target.tabId !== undefined) params.set('tabId', String(target.tabId));
  if (target.sessionId) params.set('sessionId', target.sessionId);
  const query = params.toString();
  return chrome.runtime.getURL(BUG_REPORT_PAGE + (query ? `?${query}` : ''));
}

export async function openBugReportWindow(target: BugReportTarget): Promise<void> {
  await chrome.windows.create({ url: getBugReportPageUrl(target), type: 'popup', width: 1180, height: 860, focused: true });
}
