/**
 * Botões "Relatório de bug" do painel: na Escuta (aba da requisição aberta ou da gravação) e nas
 * Sessões (aba e sessão escolhidas). Abrem a janela própria do relatório (bug-report.html).
 */
import { openBugReportWindow, type BugReportTarget } from '../shared/bug-report-window';
import { createElement, showToast } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { getListenBugReportTabId } from './listen-view';

async function openBugReportWindowWithToast(target: BugReportTarget): Promise<void> {
  try {
    await openBugReportWindow(target);
  } catch (error) {
    showToast(t('bugReport.openFailed', { error: String(error) }), 'error');
  }
}

/** Liga o botão da barra de filtros da Escuta (#listen-bug-report; texto e ícone vêm do HTML). */
export function initListenBugReportButton(): void {
  document.getElementById('listen-bug-report')
    ?.addEventListener('click', () => void openBugReportWindowWithToast({ tabId: getListenBugReportTabId() }));
}

/** Botão do cabeçalho de uma sessão gravada (passos e console vêm dela). */
export function createSessionBugReportButton(session: { id: string; tabId: number }): HTMLElement {
  return createElement('button', {
    type: 'button', class: 'btn', id: 'session-bug-report', title: t('bugReport.buttonTitle'),
    onclick: () => void openBugReportWindowWithToast({ tabId: session.tabId, sessionId: session.id }),
  }, createIcon('bug', { size: 13, tone: 'guard' }), ` ${t('bugReport.button')}`);
}
