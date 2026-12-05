/**
 * Aplica no navegador o proxy por domínio e o Map Remote do motor declarativeNetRequest:
 * - proxy: `chrome.proxy.settings.set` com o script PAC gerado (proxy-config.ts); com o modo
 *   desligado, a extensão desligada ou sem perfil, `chrome.proxy.settings.clear` (devolve o proxy
 *   do sistema ou de quem controlava antes);
 * - credenciais dos perfis HTTP/HTTPS: `chrome.webRequest.onAuthRequired` (permissão opcional
 *   webRequestAuthProvider), uma tentativa por requisição (senha errada não vira laço);
 * - erros do proxy (`chrome.proxy.onProxyError`) vão para o storage.session (a tela Proxy mostra);
 * - Map Remote (dnr e "Corrigir CORS"): regras dinâmicas do declarativeNetRequest na faixa própria.
 *
 * Tudo é recalculado do storage (o service worker pode reiniciar a qualquer hora).
 */
import { MAP_REMOTE_DNR_ID_FIRST, MAP_REMOTE_DNR_ID_LAST, buildMapRemoteDnrRules } from '../shared/map-remote';
import { hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { buildPacScript, isProxySchemeWithCredentials } from '../shared/proxy-config';
import { getMapRemotes, getProxyConfig, getProxyControlLevel, getProxyCredentials, saveProxyLastError } from '../shared/proxy-store';
import { STORAGE_KEYS, getSettings } from '../shared/storage';

let applyQueue: Promise<void> = Promise.resolve();

async function applyProxySettings(): Promise<void> {
  if (!chrome.proxy?.settings) return;
  const [config, settings] = await Promise.all([getProxyConfig(), getSettings()]);
  const isActive = settings.enabled && config.mode !== 'off' && config.profiles.length > 0;
  if (!isActive) {
    // Só limpa o que é nosso: proxy de outra extensão ou política fica como está.
    if (await getProxyControlLevel() === 'controlled_by_this_extension') await chrome.proxy.settings.clear({ scope: 'regular' });
    return;
  }
  await chrome.proxy.settings.set({
    value: { mode: 'pac_script', pacScript: { data: buildPacScript(config), mandatory: true } },
    scope: 'regular',
  });
  await saveProxyLastError(undefined);
}

async function applyMapRemoteDnrRules(): Promise<void> {
  const [mappings, settings] = await Promise.all([getMapRemotes(), getSettings()]);
  const addRules = settings.enabled ? buildMapRemoteDnrRules(mappings) : [];
  const current = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = current.map((rule) => rule.id).filter((id) => id >= MAP_REMOTE_DNR_ID_FIRST && id <= MAP_REMOTE_DNR_ID_LAST);
  if (removeRuleIds.length === 0 && addRules.length === 0) return;
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
}

/** Reaplica proxy e Map Remote (em fila: duas gravações seguidas não se atropelam). */
export function reapplyProxyAndMapRemote(): Promise<void> {
  applyQueue = applyQueue
    .then(() => applyProxySettings().catch((error) => console.warn('[WebHuttBr] proxy:', error)))
    .then(() => applyMapRemoteDnrRules().catch((error) => console.warn('[WebHuttBr] Map Remote:', error)));
  return applyQueue;
}

// ───────────────────────────── credenciais ─────────────────────────────

/** Requisições que já receberam a senha uma vez (a segunda pergunta = senha errada). */
const answeredRequestIds = new Set<string>();
const ANSWERED_REQUESTS_MAX = 500;
let isAuthListenerAdded = false;

async function getProxyCredentialsForChallenge(details: chrome.webRequest.WebAuthenticationChallengeDetails): Promise<chrome.webRequest.AuthCredentials | undefined> {
  if (!details.isProxy || !details.challenger) return undefined;
  if (answeredRequestIds.has(details.requestId)) return undefined;
  const [config, credentials, settings] = await Promise.all([getProxyConfig(), getProxyCredentials(), getSettings()]);
  if (!settings.enabled || config.mode === 'off') return undefined;
  const challengeHost = details.challenger.host.toLowerCase().replace(/^\[|\]$/g, '');
  const profile = config.profiles.find((item) => isProxySchemeWithCredentials(item.scheme) && item.port === details.challenger.port
    && item.host.replace(/^\[|\]$/g, '') === challengeHost && credentials[item.id]);
  if (!profile) return undefined;
  answeredRequestIds.add(details.requestId);
  if (answeredRequestIds.size > ANSWERED_REQUESTS_MAX) answeredRequestIds.delete(answeredRequestIds.values().next().value as string);
  return { username: credentials[profile.id].username, password: credentials[profile.id].password };
}

function addProxyAuthListener(): void {
  if (isAuthListenerAdded || !chrome.webRequest?.onAuthRequired) return;
  isAuthListenerAdded = true;
  chrome.webRequest.onAuthRequired.addListener((details, callback) => {
    void getProxyCredentialsForChallenge(details).then(
      (authCredentials) => callback?.(authCredentials ? { authCredentials } : {}),
      () => callback?.({}),
    );
  }, { urls: ['<all_urls>'] }, ['asyncBlocking']);
}

// ───────────────────────────── início ─────────────────────────────

// Registrado já no carregamento (o navegador acorda o service worker pelo evento): a API só existe
// com a permissão concedida.
addProxyAuthListener();
watchOptionalPermissionChanges(({ permission, isGranted }) => {
  if (permission === 'webRequestAuthProvider' && isGranted) addProxyAuthListener();
});
void hasOptionalPermission('webRequestAuthProvider');

chrome.proxy?.onProxyError.addListener((details) => {
  void saveProxyLastError({ at: Date.now(), error: details.error, details: details.details });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (STORAGE_KEYS.proxyConfig in changes || STORAGE_KEYS.mapRemotes in changes || STORAGE_KEYS.settings in changes) {
    void reapplyProxyAndMapRemote();
  }
});

chrome.runtime.onStartup.addListener(() => void reapplyProxyAndMapRemote());
chrome.runtime.onInstalled.addListener(() => void reapplyProxyAndMapRemote());
