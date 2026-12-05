/**
 * Content script só da página /importar do site (web.huttbr.com): avisa a página que a extensão
 * está instalada (atributo no <html>, mostra o botão "Importar no WebHuttBr" e esconde as
 * instruções de instalação) e, no clique do usuário, manda o fragmento do link ao service worker.
 * O fragmento nunca vai ao servidor; o conteúdo só é decodificado e mostrado no painel da extensão.
 */
import type { RuntimeMessage } from '../shared/types';

function getPayloadFromLocation(): string {
  return location.hash.slice(1);
}

function markExtensionInstalled(): void {
  document.documentElement.setAttribute('data-webhuttbr-extension', 'installed');
  for (const element of document.querySelectorAll<HTMLElement>('[data-webhuttbr-import]')) element.hidden = false;
  for (const element of document.querySelectorAll<HTMLElement>('[data-webhuttbr-missing]')) element.hidden = true;
}

function sendPayloadToExtension(): void {
  const payload = getPayloadFromLocation();
  if (!payload) return;
  const message: RuntimeMessage = { type: 'openSharedScenarioImport', payload };
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

function startShareImportPage(): void {
  markExtensionInstalled();
  document.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest?.('[data-webhuttbr-import]');
    if (!button) return;
    event.preventDefault();
    sendPayloadToExtension();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startShareImportPage, { once: true });
else startShareImportPage();
