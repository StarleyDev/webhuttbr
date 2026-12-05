/**
 * Link de cenário compartilhado: o content script da página /importar do site manda o fragmento;
 * aqui ele é guardado no storage.session (só as páginas da extensão leem) e o painel abre com
 * `?sharedImport=1`, onde o usuário vê o que vem e confirma. Nada é importado sem a confirmação.
 */
import { isSharePayload, SHARE_IMPORT_PAGE_PATTERN, SHARE_LINK_MAX_LENGTH } from '../shared/scenario-share-link';
import { STORAGE_KEYS } from '../shared/storage';
import { openPanelWithTarget } from './panel-opener';

/** Guarda o payload e abre o painel. Só aceita o que veio da página /importar do site. */
export async function openSharedScenarioImport(payload: unknown, senderUrl: string | undefined): Promise<{ ok: boolean }> {
  const pageUrl = senderUrl ? senderUrl.split('#')[0].split('?')[0] : '';
  if (!SHARE_IMPORT_PAGE_PATTERN.test(pageUrl)) return { ok: false };
  if (typeof payload !== 'string' || payload.length > SHARE_LINK_MAX_LENGTH || !isSharePayload(payload)) return { ok: false };
  await chrome.storage.session.set({ [STORAGE_KEYS.sharedScenarioImport]: payload });
  await openPanelWithTarget({ view: 'rules', sharedImport: '1' });
  return { ok: true };
}
