/**
 * Painel "WebHuttBr" dentro do DevTools (src/devtools/devtools.ts cria a aba com
 * `chrome.devtools.panels.create`). É o próprio panel.html num modo compacto e preso à aba
 * inspecionada: a Escuta mostra só o tráfego dela (gravação com escopo nesta aba) e a lista de
 * regras só as que valem nela (globais, desta aba ou do domínio da página), com o switch de sempre.
 *
 * A aba vem de `chrome.devtools.inspectedWindow.tabId` (dentro do DevTools) ou de `?devtoolsTab=`
 * (o e2e abre a página direto: no navegador headless o DevTools não abre).
 */
import { applyPaletteToDocument } from '../shared/appearance';
import { isPageUrlInDomainScope } from '../shared/domain-scope';
import { t } from '../shared/i18n';
import { STORAGE_KEYS, getAppearance } from '../shared/storage';
import type { Appearance, Rule } from '../shared/types';

/** Áreas do rail que fazem sentido presas a uma aba. */
const DEVTOOLS_VIEWS = new Set(['rules', 'listen', 'log', 'help']);

const params = new URLSearchParams(location.search);

function getInspectedTabIdFromDevtools(): number | undefined {
  try {
    const tabId = chrome.devtools?.inspectedWindow?.tabId;
    return typeof tabId === 'number' ? tabId : undefined;
  } catch {
    return undefined;
  }
}

const inspectedTabId: number | undefined = (() => {
  const fromDevtools = getInspectedTabIdFromDevtools();
  if (fromDevtools !== undefined) return fromDevtools;
  const fromUrl = Number(params.get('devtoolsTab'));
  return params.has('devtools') && params.has('devtoolsTab') && Number.isInteger(fromUrl) ? fromUrl : undefined;
})();

/** Endereço da página inspecionada (regras por domínio); atualizado quando a aba navega. */
let inspectedPageUrl: string | undefined;

/** Aba inspecionada pelo DevTools; undefined fora do DevTools. */
export function getDevtoolsInspectedTabId(): number | undefined {
  return inspectedTabId;
}

export function isDevtoolsMode(): boolean {
  return inspectedTabId !== undefined;
}

/** Regra listada no DevTools: as que valem na aba inspecionada. Fora do DevTools, todas. */
export function isRuleShownInDevtools(rule: Rule): boolean {
  if (inspectedTabId === undefined) return true;
  if (rule.scope.type === 'global') return true;
  if (rule.scope.type === 'tab') return rule.scope.tabId === inspectedTabId;
  return isPageUrlInDomainScope(inspectedPageUrl, rule.scope.pattern);
}

/** Tema do DevTools: claro → paleta clara; escuro → a paleta salva (a clara vira a padrão). */
function getDevtoolsThemeName(): 'default' | 'dark' {
  try {
    const name = chrome.devtools?.panels?.themeName;
    if (name === 'dark' || name === 'default') return name;
  } catch {
    // Fora do DevTools.
  }
  return params.get('devtoolsTheme') === 'dark' ? 'dark' : 'default';
}

function applyDevtoolsPalette(appearance: Appearance | undefined): void {
  const isDark = getDevtoolsThemeName() === 'dark';
  const saved = appearance?.palette;
  applyPaletteToDocument(isDark ? (saved === 'light' ? undefined : saved) : 'light');
}

/** Esconde as áreas que não cabem no DevTools e explica o filtro da lista de regras. */
function applyDevtoolsLayout(): void {
  document.documentElement.classList.add('is-devtools');
  document.querySelectorAll<HTMLElement>('.app-rail .rail-item').forEach((item) => {
    // `hidden` também tira o item das setas do rail; Pausas continua aparecendo quando houver pausa.
    if (!DEVTOOLS_VIEWS.has(item.dataset.view ?? '') && item.dataset.view !== 'pauses') item.classList.add('hidden');
  });
  renderDevtoolsRulesHelp();
}

/** Linha "Regras que valem na aba #N" no topo da lista (redesenhada ao trocar o idioma). */
export function renderDevtoolsRulesHelp(): void {
  if (inspectedTabId === undefined) return;
  const help = document.querySelector<HTMLElement>('#rules-view .sidebar-help');
  if (!help) return;
  help.removeAttribute('data-i18n');
  help.textContent = t('devtools.rulesHelp', { tabId: inspectedTabId });
}

async function refreshInspectedPageUrl(onChanged: () => void): Promise<void> {
  if (inspectedTabId === undefined) return;
  const tab = await chrome.tabs.get(inspectedTabId).catch(() => undefined);
  if (tab?.url !== inspectedPageUrl) {
    inspectedPageUrl = tab?.url;
    onChanged();
  }
}

/**
 * Liga o modo DevTools (sem efeito fora dele). Chamar depois de `applySavedPaletteAndWatchChanges`:
 * o ouvinte de aparência registrado aqui roda depois e o tema do DevTools prevalece.
 */
export function initDevtoolsMode(options: { onInspectedPageChanged: () => void }): void {
  if (inspectedTabId === undefined) return;
  applyDevtoolsLayout();
  void getAppearance().then(applyDevtoolsPalette);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEYS.appearance in changes) applyDevtoolsPalette(changes[STORAGE_KEYS.appearance].newValue as Appearance | undefined);
  });
  try {
    // setThemeChangeHandler (Chrome 99+) ainda não está nos tipos.
    const panels = chrome.devtools?.panels as { setThemeChangeHandler?: (callback: () => void) => void } | undefined;
    panels?.setThemeChangeHandler?.(() => void getAppearance().then(applyDevtoolsPalette));
  } catch {
    // API ausente (versão antiga ou página aberta fora do DevTools).
  }
  void refreshInspectedPageUrl(options.onInspectedPageChanged);
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tabId === inspectedTabId && info.url) void refreshInspectedPageUrl(options.onInspectedPageChanged);
  });
}
