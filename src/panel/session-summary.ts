/**
 * "Resumir sessão" nas Sessões gravadas: a IA local (Gemini Nano) recebe as ações do usuário, a rede
 * e o console (mascarados) e devolve um resumo e os passos para reproduzir. O resultado pode ir para
 * o Relatório de bug (fica em `webhutt.sessionAiSummaries`, storage.session, e a janela do relatório
 * usa no lugar dos passos automáticos). Lógica e prompt: src/shared/local-ai.ts.
 */
import { openBugReportWindow } from '../shared/bug-report-window';
import { createElement, showToast } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { saveSessionAiSummary, summarizeRecordedSession } from '../shared/local-ai';
import type { SessionData } from '../shared/session-recording';
import { createLocalAiButton, openLocalAiDialog } from './local-ai-dialog';

/** Botão do cabeçalho de uma sessão gravada (desligado até a sessão carregar). */
export function createSessionSummaryButton(data: SessionData | undefined): HTMLButtonElement {
  const button = createLocalAiButton({
    class: 'btn', id: 'session-ai-summary', labelKey: 'localAi.summarizeSession', titleKey: 'localAi.summarizeSessionTitle',
    onClick: () => {
      if (data) void openSessionSummaryDialog(data);
    },
  });
  button.disabled = !data;
  return button;
}

function openSessionSummaryDialog(data: SessionData): Promise<void> {
  return openLocalAiDialog({
    id: 'session-summary',
    titleKey: 'localAi.summarizeSessionDialogTitle',
    descriptionText: t('localAi.summarizeSessionSends', { requests: data.network.length, console: data.console.length }),
    actionLabelKey: 'localAi.summarizeSessionAction',
    workingKey: 'localAi.summarizeSessionWorking',
    runPrompt: (api, promptOptions) => summarizeRecordedSession(api, data, getCurrentLanguage(), promptOptions),
    renderResult: (result, close) => {
      const copyText = [result.summary, result.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')].filter(Boolean).join('\n\n');
      return [
        createElement('div', { class: 'local-ai-section-title' }, t('localAi.summaryTitle')),
        createElement('p', { class: 'local-ai-text local-ai-summary' }, result.summary || '—'),
        createElement('div', { class: 'local-ai-section-title' }, t('localAi.stepsTitle')),
        result.steps.length
          ? createElement('ol', { class: 'local-ai-steps' }, ...result.steps.map((step) => createElement('li', {}, step)))
          : createElement('p', { class: 'help' }, t('localAi.noSteps')),
        createElement('div', { class: 'row wrap local-ai-result-actions' },
          createElement('button', {
            type: 'button', class: 'btn btn-primary local-ai-to-bug-report', title: t('localAi.toBugReportTitle'),
            onclick: async () => {
              try {
                await saveSessionAiSummary(data.meta.id, result);
                close();
                await openBugReportWindow({ tabId: data.meta.tabId, sessionId: data.meta.id });
              } catch (error) {
                showToast(t('bugReport.openFailed', { error: String(error) }), 'error');
              }
            },
          }, createIcon('bug', { size: 13 }), ` ${t('localAi.toBugReport')}`),
          createElement('button', {
            type: 'button', class: 'btn local-ai-copy',
            onclick: async () => {
              await navigator.clipboard.writeText(copyText).catch(() => undefined);
              showToast(t('localAi.copied'));
            },
          }, createIcon('copy', { size: 13 }), ` ${t('localAi.copy')}`),
        ),
        createElement('p', { class: 'help' }, t('localAi.checkAnswer')),
      ];
    },
  });
}
