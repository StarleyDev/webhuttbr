/**
 * O chrome.userScripts está liberado? Sem "Permitir scripts de usuário" (Chrome 138+) ou o Modo do
 * desenvolvedor (Chrome 120–137) ligado, o namespace some ou os métodos lançam erro. Usado pelo
 * service worker (antes de registrar) e pelo painel (aviso com o passo a passo).
 */
export function isUserScriptsApiAvailable(): boolean {
  try {
    chrome.userScripts.getScripts().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
