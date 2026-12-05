/**
 * Boas-vindas da instalação (o service worker abre o painel com `?welcome=1`): o que a extensão
 * faz, os dois motores e os primeiros passos. Fechou uma vez (por qualquer caminho), não volta.
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { isWelcomeDismissed, saveWelcomeDismissed } from '../shared/storage';

export interface WelcomeActions {
  onOpenScenarios: () => void;
  onRecordTraffic: () => void;
  onOpenHelp: () => void;
}

function renderWelcomeDialog(actions: WelcomeActions, onClosed: () => void): void {
  const dialog = createElement('dialog', { class: 'welcome-dialog', 'aria-labelledby': 'welcome-title', 'aria-describedby': 'welcome-points' });
  /** Grava que foi vista e tira do DOM. Também no evento `close` (Esc), que chega depois, numa outra tarefa. */
  const dismissWelcome = () => {
    if (!dialog.isConnected) return;
    void saveWelcomeDismissed();
    dialog.close();
    dialog.remove();
    onClosed();
  };
  /** Fecha a janela e depois segue para o destino escolhido (a galeria entra na fila depois desta). */
  const closeAndRun = (action?: () => void) => () => {
    dismissWelcome();
    action?.();
  };

  dialog.append(
    createElement('div', { class: 'stack welcome-content' },
      createElement('div', { class: 'row welcome-head' },
        createElement('img', { src: 'icons/icon-128.png', alt: '', class: 'welcome-mascot' }),
        createElement('h2', { class: 'grow', id: 'welcome-title' }, t('welcome.title')),
        createElement('button', { class: 'icon-button', type: 'button', id: 'welcome-close', title: t('welcome.close'), 'aria-label': t('welcome.close'), onclick: closeAndRun() },
          createIcon('x', { size: 16 })),
      ),
      createElement('ul', { class: 'welcome-points', id: 'welcome-points' },
        createElement('li', {}, t('welcome.point1')),
        createElement('li', {}, t('welcome.point2')),
        createElement('li', {}, t('welcome.point3')),
      ),
      createElement('div', { class: 'welcome-engines' },
        createElement('div', { class: 'welcome-engine' },
          createElement('span', { class: 'welcome-engine-name' }, t('welcome.enginePageName')), t('welcome.enginePageText')),
        createElement('div', { class: 'welcome-engine' },
          createElement('span', { class: 'welcome-engine-name' }, t('welcome.engineCdpName')), t('welcome.engineCdpText')),
      ),
      createElement('div', { class: 'welcome-actions' },
        createElement('button', { class: 'btn btn-primary', type: 'button', id: 'welcome-scenarios', autofocus: true, onclick: closeAndRun(actions.onOpenScenarios) },
          createIcon('layout-template'), t('welcome.startWithScenario')),
        createElement('button', { class: 'btn', type: 'button', id: 'welcome-record', onclick: closeAndRun(actions.onRecordTraffic) },
          createIcon('radio', { tone: 'incoming' }), t('welcome.recordTraffic')),
        // Ação (abre a aba Ajuda), não navegação: papel de botão para o leitor de tela.
        createElement('a', {
          href: '#', class: 'welcome-help-link', id: 'welcome-help', role: 'button',
          onclick: (e: Event) => { e.preventDefault(); closeAndRun(actions.onOpenHelp)(); },
        }, createIcon('help', { size: 12 }), t('welcome.openHelp')),
      ),
    ),
  );
  // Esc, X ou um dos atalhos: em todos os casos ela não volta mais.
  dialog.addEventListener('close', dismissWelcome);
  document.body.append(dialog);
  dialog.showModal();
}

/** Boas-vindas aberta ou esperando na fila das janelas (evita abrir duas). */
let isWelcomePending = false;

/**
 * Mostra a boas-vindas se ela ainda não foi fechada, na fila das janelas próprias (app-dialog).
 * Devolve true se abriu.
 */
export async function showWelcomeIfNotDismissed(actions: WelcomeActions): Promise<boolean> {
  if (isWelcomePending || await isWelcomeDismissed()) return false;
  isWelcomePending = true;
  void runInDialogQueue(() => new Promise<void>((resolve) => renderWelcomeDialog(actions, resolve)))
    .finally(() => { isWelcomePending = false; });
  return true;
}
