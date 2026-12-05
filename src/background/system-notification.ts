/**
 * Notificação do sistema (permissão opcional `notifications`): ícone da extensão, título e texto.
 * Resolve sempre (sem a API ou com erro, simplesmente não mostra).
 */
export function showSystemNotification(notificationId: string, title: string, message: string): Promise<void> {
  return new Promise((resolve) => {
    if (!chrome.notifications?.create) {
      resolve();
      return;
    }
    try {
      chrome.notifications.create(notificationId, {
        type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'), title, message,
      }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}
