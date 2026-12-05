/**
 * Personas no popup: as personas do site da aba atual, um clique para entrar (com confirmação),
 * "Salvar estado atual" e o link para gerenciar no painel. Monta-se na seção dada e se atualiza
 * sozinha (storage, permissão e idioma).
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { hasOptionalPermission, requestOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import { describePersonaCounts, enterPersonaInTab, savePersonaFromTab } from '../shared/persona-actions';
import { type SitePersona, getPersonaOrigin, getPersonas, getPersonasForOrigin } from '../shared/personas';
import { STORAGE_KEYS } from '../shared/storage';
import type { RuntimeMessage } from '../shared/types';

let section: HTMLElement;
let tab: chrome.tabs.Tab | undefined;
let personas: SitePersona[] = [];
let isCookiesPermissionGranted = false;

function openPersonasInPanel(): void {
  const message: RuntimeMessage = { type: 'openPanelWithTarget', query: { view: 'personas' } };
  void chrome.runtime.sendMessage(message).catch(() => undefined).finally(() => window.close());
}

function renderPopupPersonas(): void {
  const origin = getPersonaOrigin(tab?.url);
  section.classList.toggle('hidden', !origin);
  if (!origin || tab?.id === undefined) return;
  const tabId = tab.id;
  const sitePersonas = getPersonasForOrigin(personas, origin);
  const manageLink = createElement('a', { href: '#', class: 'popup-recordings-link', id: 'open-personas' }, t('personas.manage'));
  manageLink.addEventListener('click', (event) => {
    event.preventDefault();
    openPersonasInPanel();
  });
  const body = !isCookiesPermissionGranted
    ? createElement('div', { class: 'popup-personas-permission' },
      createElement('p', { class: 'small muted' }, t('personas.popupPermission')),
      createElement('button', {
        type: 'button', class: 'btn', id: 'persona-allow-cookies',
        // Sem await antes do pedido: precisa do gesto do clique.
        onclick: () => void requestOptionalPermission('cookies').then((isGranted) => {
          isCookiesPermissionGranted = isGranted;
          renderPopupPersonas();
        }),
      }, createIcon('shield'), ` ${t('permissions.allow')}`))
    : createElement('div', { class: 'popup-personas-body' },
      sitePersonas.length === 0
        ? createElement('p', { class: 'small muted' }, t('personas.popupEmpty'))
        : createElement('ul', { class: 'popup-persona-list', 'aria-label': t('personas.popupListLabel') },
          ...sitePersonas.map((persona) => createElement('li', {},
            createElement('button', {
              type: 'button', class: 'popup-persona-item', 'data-persona-id': persona.id,
              'aria-label': t('personas.enterAria', { name: persona.name }), title: describePersonaCounts(persona),
              onclick: () => void enterPersonaInTab(persona, tabId),
            },
            createIcon('send'),
            createElement('span', { class: 'popup-persona-text' },
              createElement('span', { class: 'popup-persona-name' }, persona.name),
              createElement('span', { class: 'small muted popup-persona-counts' }, describePersonaCounts(persona)))),
          ))),
      createElement('button', {
        type: 'button', class: 'popup-link-btn', id: 'persona-save-current',
        onclick: () => void savePersonaFromTab(tabId),
      }, createIcon('plus'), ` ${t('personas.saveCurrent')}`),
    );
  section.replaceChildren(
    createElement('div', { class: 'popup-section-head' },
      createElement('h3', { class: 'grow' }, t('personas.popupTitle')),
      manageLink,
    ),
    body,
  );
}

/** Redesenha no idioma atual (o popup chama quando o idioma muda). */
export function redrawPopupPersonas(): void {
  if (section) renderPopupPersonas();
}

export async function mountPopupPersonas(target: HTMLElement, currentTab: chrome.tabs.Tab | undefined): Promise<void> {
  section = target;
  tab = currentTab;
  [personas, isCookiesPermissionGranted] = await Promise.all([getPersonas(), hasOptionalPermission('cookies')]);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.personas in changes)) return;
    personas = (changes[STORAGE_KEYS.personas].newValue as SitePersona[] | undefined) ?? [];
    renderPopupPersonas();
  });
  watchOptionalPermissionChanges(({ permission, isGranted }) => {
    if (permission !== 'cookies') return;
    isCookiesPermissionGranted = isGranted;
    renderPopupPersonas();
  });
  renderPopupPersonas();
}
