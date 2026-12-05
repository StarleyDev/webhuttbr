/**
 * Aviso inline de permissão opcional (Código JS, injeção JS): explica para que serve e tem o botão
 * "Permitir", que faz o pedido nativo do navegador no clique (gesto do usuário). Recusou: o aviso
 * fica e o mesmo botão tenta de novo. Concedida por qualquer caminho (este botão, Salvar, Testar,
 * Configurações em outra aba): o aviso some sozinho.
 */
import { createElement, showToast } from '../shared/dom';
import { type TranslationKey, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { type OptionalPermission, requestOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';

interface PermissionNoticeOptions {
  permission: OptionalPermission;
  titleKey: TranslationKey;
  textKey: TranslationKey;
  /** Depois de concedida por este botão (o aviso já some sozinho; quem chama redesenha o que precisar). */
  onGranted?: () => void;
}

let isRemovingNoticesOnGrant = false;

/** Um ouvinte só para a página: concedida a permissão, tira todos os avisos dela que estão na tela. */
function removeNoticesWhenGranted(): void {
  if (isRemovingNoticesOnGrant) return;
  isRemovingNoticesOnGrant = true;
  watchOptionalPermissionChanges(({ permission, isGranted }) => {
    if (!isGranted) return;
    document.querySelectorAll(`.permission-notice[data-permission="${permission}"]`).forEach((notice) => notice.remove());
  });
}

export function renderPermissionNotice({ permission, titleKey, textKey, onGranted }: PermissionNoticeOptions): HTMLElement {
  removeNoticesWhenGranted();
  const status = createElement('span', { class: 'small permission-notice-status', role: 'status' });
  const notice = createElement('div', { class: 'card stack permission-notice', 'data-permission': permission },
    createElement('div', { class: 'permission-notice-title' }, createIcon('shield', { size: 14 }), t(titleKey)),
    createElement('p', { class: 'small' }, t(textKey)),
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn btn-primary permission-notice-allow',
        // Sem await antes do pedido: o navegador só aceita dentro do gesto do clique.
        onclick: () => void requestOptionalPermission(permission).then((isGranted) => {
          if (!isGranted) {
            status.textContent = t('permissions.denied');
            status.className = 'small permission-notice-status status-warn';
            return;
          }
          showToast(t('permissions.grantedToast'));
          notice.remove();
          onGranted?.();
        }),
      }, createIcon('check'), ` ${t('permissions.allow')}`),
      status,
    ),
  );
  return notice;
}
