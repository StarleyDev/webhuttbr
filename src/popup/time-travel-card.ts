/**
 * Cartão "Viagem no tempo" do popup: liga/desliga para a aba atual, mostra o selo quando ativa e
 * abre o formulário compacto (data/hora, atalhos, fuso, idioma, motor).
 */
import { createElement } from '../shared/dom';
import { getCurrentLanguage, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { STORAGE_KEYS } from '../shared/storage';
import { type TabTimeTravel, describeTimeTravel } from '../shared/time-travel';
import { createTimeTravelForm } from '../shared/time-travel-form';
import { getTimeTravelForTab, saveTimeTravelForTab } from '../shared/time-travel-store';

let isStorageWatched = false;
let redrawCard: (() => Promise<void>) | undefined;

/** Monta (ou remonta, ao trocar o idioma) o cartão no contêiner, para a aba atual. */
export async function mountTimeTravelCard(container: HTMLElement, tab: chrome.tabs.Tab | undefined, isTabAllowed: boolean): Promise<void> {
  const tabId = tab?.id;
  const form = createTimeTravelForm({ compact: true });
  const toggle = createElement('input', { type: 'checkbox', id: 'time-travel-toggle', 'aria-describedby': 'time-travel-summary' });
  toggle.setAttribute('aria-label', t('timeTravel.toggleLabel'));
  const activeBadge = createElement('span', { class: 'time-travel-active-badge hidden', id: 'time-travel-active-badge' },
    createIcon('clock', { size: 12 }), t('timeTravel.activeBadge'));
  const summary = createElement('div', { class: 'time-travel-summary small', id: 'time-travel-summary' });
  const error = createElement('p', { class: 'small status-error time-travel-error hidden', role: 'alert' });
  const details = createElement('details', { class: 'time-travel-details' },
    createElement('summary', {}, t('timeTravel.configure')));
  const applyButton = createElement('button', { type: 'button', class: 'btn btn-primary btn-sm', id: 'time-travel-apply' }, t('timeTravel.apply'));
  const reloadButton = createElement('button', { type: 'button', class: 'btn btn-sm', id: 'time-travel-reload', title: t('timeTravel.reloadTitle') },
    createIcon('reload', { size: 12 }), t('timeTravel.reload'));
  details.append(form.element, createElement('div', { class: 'row time-travel-actions' }, applyButton, reloadButton));

  container.replaceChildren(
    createElement('div', { class: 'popup-section-head' },
      createElement('h3', { class: 'grow time-travel-title', id: 'time-travel-card-title' }, createIcon('clock', { size: 13, tone: 'ref' }), t('timeTravel.title')),
      activeBadge,
      createElement('label', { class: 'switch' }, toggle, createElement('span')),
    ),
    summary, error, details,
  );
  container.classList.remove('hidden');

  function showError(message: string | undefined): void {
    error.textContent = message ?? '';
    error.classList.toggle('hidden', !message);
  }

  async function renderState(): Promise<void> {
    const travel = tabId === undefined ? undefined : await getTimeTravelForTab(tabId);
    const isActive = !!travel;
    toggle.checked = isActive;
    toggle.disabled = !isTabAllowed;
    applyButton.disabled = !isTabAllowed;
    reloadButton.disabled = !isTabAllowed;
    container.classList.toggle('is-active', isActive);
    activeBadge.classList.toggle('hidden', !isActive);
    summary.textContent = !isTabAllowed
      ? t('timeTravel.tabNotAllowed')
      : travel ? describeTimeTravel(travel, getCurrentLanguage()) || t('timeTravel.activeNoChanges') : t('timeTravel.inactiveHelp');
    if (travel) form.setValue(travel);
  }

  /** Grava a configuração do formulário na aba (liga). false = formulário com erro. */
  async function saveFormToTab(): Promise<boolean> {
    if (tabId === undefined) return false;
    const result = form.readValue();
    if ('error' in result) {
      details.open = true;
      showError(result.error);
      result.field.focus();
      return false;
    }
    showError(undefined);
    const travel: TabTimeTravel = { ...result.value, setAt: Date.now() };
    await saveTimeTravelForTab(tabId, travel);
    return true;
  }

  toggle.addEventListener('change', async () => {
    if (tabId === undefined) return;
    if (toggle.checked) {
      if (!await saveFormToTab()) toggle.checked = false;
    } else {
      showError(undefined);
      await saveTimeTravelForTab(tabId, undefined);
    }
  });
  applyButton.addEventListener('click', () => void saveFormToTab());
  reloadButton.addEventListener('click', () => {
    if (tabId !== undefined) void chrome.tabs.reload(tabId);
  });

  redrawCard = renderState;
  if (!isStorageWatched) {
    isStorageWatched = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'session' && STORAGE_KEYS.timeTravelByTab in changes) void redrawCard?.();
    });
  }
  await renderState();
}
