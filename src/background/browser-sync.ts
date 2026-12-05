/**
 * Sincronizar entre computadores (chrome.storage.sync) no service worker: roda uma rodada quando
 * algo sincronizável muda aqui (com espera, para juntar várias mudanças numa escrita só), quando o
 * sync muda (outro computador publicou) e quando o service worker sobe. Desligado = não faz nada
 * além de olhar a chave da opção (nenhum custo por requisição).
 */
import { SYNC_DATA_PREFIX, SYNC_META_PREFIX } from '../shared/browser-sync';
import { getBrowserSyncSettings, removeBrowserSyncBase, runBrowserSync } from '../shared/browser-sync-engine';
import { STORAGE_KEYS } from '../shared/storage';

/** Mudança local: espera um pouco (o editor salva em rajadas) e respeita o limite de escritas por minuto. */
const LOCAL_CHANGE_DELAY_MS = 2_000;
/** Mudança vinda do sync: os itens de uma entidade podem chegar em eventos separados. */
const REMOTE_CHANGE_DELAY_MS = 500;
/** Rodada que ficou pendente (limite de escritas): tenta de novo. */
const PENDING_RETRY_DELAY_MS = 30_000;

const SYNCED_LOCAL_KEYS: string[] = [
  STORAGE_KEYS.rules, STORAGE_KEYS.groups, STORAGE_KEYS.environments, STORAGE_KEYS.appearance, STORAGE_KEYS.privacy,
];

let timer: ReturnType<typeof setTimeout> | undefined;
let isEnabledCache: boolean | undefined;

async function isBrowserSyncEnabled(): Promise<boolean> {
  if (isEnabledCache === undefined) isEnabledCache = (await getBrowserSyncSettings()).enabled;
  return isEnabledCache;
}

function scheduleBrowserSync(delayMs: number): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void runBrowserSync().then((status) => {
      if (status.state === 'pending') scheduleBrowserSync(PENDING_RETRY_DELAY_MS);
    }).catch(() => undefined);
  }, delayMs);
}

export function startBrowserSync(): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.browserSyncSettings in changes) {
      const isEnabled = (changes[STORAGE_KEYS.browserSyncSettings].newValue as { enabled?: boolean } | undefined)?.enabled === true;
      isEnabledCache = isEnabled;
      // Desligou: esquece a base (ao religar, junta os dois lados de novo) e marca "desligado".
      if (!isEnabled) void removeBrowserSyncBase().then(() => runBrowserSync());
      else scheduleBrowserSync(0);
      return;
    }
    if (area === 'local' && SYNCED_LOCAL_KEYS.some((key) => key in changes)) {
      void isBrowserSyncEnabled().then((isEnabled) => {
        if (isEnabled) scheduleBrowserSync(LOCAL_CHANGE_DELAY_MS);
      });
      return;
    }
    if (area === 'sync' && Object.keys(changes).some((key) => key.startsWith(SYNC_META_PREFIX) || key.startsWith(SYNC_DATA_PREFIX))) {
      void isBrowserSyncEnabled().then((isEnabled) => {
        if (isEnabled) scheduleBrowserSync(REMOTE_CHANGE_DELAY_MS);
      });
    }
  });
  void isBrowserSyncEnabled().then((isEnabled) => {
    if (isEnabled) scheduleBrowserSync(REMOTE_CHANGE_DELAY_MS);
  });
}
