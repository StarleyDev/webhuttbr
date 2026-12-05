/**
 * Primeira experiência: na instalação abre o painel na boas-vindas; na atualização não abre nada,
 * só deixa pendente a faixa discreta "Novidades da vX" (o painel mostra até o usuário fechar).
 */
import { savePendingReleaseNotesVersion } from '../shared/storage';
import { openPanelWithTarget } from './panel-opener';

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === chrome.runtime.OnInstalledReason.INSTALL) {
    void openPanelWithTarget({ welcome: '1' });
    return;
  }
  const version = chrome.runtime.getManifest().version;
  // Recarregar a extensão sem pacote também chega como "update", com a mesma versão.
  if (details.reason === chrome.runtime.OnInstalledReason.UPDATE && details.previousVersion !== version) {
    void savePendingReleaseNotesVersion(version);
  }
});
