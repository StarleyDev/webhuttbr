/**
 * "Explicar esta falha" no inspetor da Escuta: para requisição 4xx/5xx ou erro de rede, a IA local
 * (Gemini Nano) recebe método, URL, status, headers relevantes e um trecho dos bodies (tudo com a
 * máscara LGPD) e devolve uma explicação curta e uma sugestão. Quando faz sentido, oferece criar um
 * mock com a mesma resposta para reproduzir o problema. Lógica e prompt: src/shared/local-ai.ts.
 */
import { createElement, showToast } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { explainExchangeFailure, isExchangeFailureExplainable } from '../shared/local-ai';
import type { CapturedExchange, CapturedExchangeBodies } from '../shared/types';
import { createLocalAiButton, openLocalAiDialog } from './local-ai-dialog';

export interface FailureExplainerOptions {
  /** Cria o mock com esta resposta (abre o editor de regra). */
  onCreateMock: () => void;
}

/** Botão do inspetor (só para falhas; senão, nada). */
export function renderFailureExplainButton(
  exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, options: FailureExplainerOptions,
): HTMLElement | null {
  if (!isExchangeFailureExplainable(exchange)) return null;
  return createLocalAiButton({
    class: 'listen-action-button', labelKey: 'localAi.explainFailure', titleKey: 'localAi.explainFailureTitle',
    onClick: () => void openFailureExplanationDialog(exchange, bodies, options),
  });
}

function openFailureExplanationDialog(exchange: CapturedExchange, bodies: CapturedExchangeBodies | undefined, options: FailureExplainerOptions): Promise<void> {
  return openLocalAiDialog({
    id: 'explain-failure',
    titleKey: 'localAi.explainFailureDialogTitle',
    descriptionText: t('localAi.explainFailureSends'),
    actionLabelKey: 'localAi.explainFailureAction',
    workingKey: 'localAi.explainFailureWorking',
    runPrompt: (api, promptOptions) => explainExchangeFailure(api, exchange, bodies, getCurrentLanguage(), promptOptions),
    renderResult: (result, close) => {
      const copyText = [result.explanation, result.suggestion && `${t('localAi.suggestionTitle')}: ${result.suggestion}`].filter(Boolean).join('\n\n');
      const items: Array<HTMLElement | null> = [
        createElement('div', { class: 'local-ai-section-title' }, t('localAi.explanationTitle')),
        createElement('p', { class: 'local-ai-text local-ai-explanation' }, result.explanation),
        result.suggestion ? createElement('div', { class: 'local-ai-section-title' }, t('localAi.suggestionTitle')) : null,
        result.suggestion ? createElement('p', { class: 'local-ai-text local-ai-suggestion' }, result.suggestion) : null,
        createElement('div', { class: 'row wrap local-ai-result-actions' },
          exchange.response ? createElement('button', {
            type: 'button', class: `btn local-ai-create-mock${result.isMockSuggested ? ' btn-primary' : ''}`, title: t('localAi.createMockTitle'),
            onclick: () => {
              close();
              options.onCreateMock();
            },
          }, createIcon('file-json', { size: 13 }), ` ${t('localAi.createMock')}`) : null,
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
      return items.filter((item): item is HTMLElement => !!item);
    },
  });
}
