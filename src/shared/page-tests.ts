/**
 * Testes da página (tela própria do painel): o que muda na aba escolhida, sem mexer nas regras.
 * - Pseudo-localização e direção RTL: script injetado na aba (troca os textos e o `dir`, desfaz ao desligar).
 * - Imagens quebradas e fontes que não carregam: bloqueio do navegador (declarativeNetRequest) só na aba.
 * - Placeholder de imagem: o mesmo script troca as <img> por um SVG com as dimensões.
 * - Imagens atrasadas: precisa do motor CDP, então vira um grupo de regras preso à aba.
 * Só tipos, normalização e funções puras.
 */
import type { TranslationKey } from './i18n/pt-BR';
import type { Rule } from './types';

/** O que acontece com as imagens da aba. */
export type PageImageMode = 'normal' | 'broken' | 'placeholder';

export interface PageTestsSettings {
  pseudoLocale: boolean;
  /** Página da direita para a esquerda (`<html dir="rtl">`). */
  isRtl: boolean;
  imageMode: PageImageMode;
  /** Requisições de fonte falham (bloqueio do navegador). */
  areFontsBlocked: boolean;
}

export interface TabPageTests extends PageTestsSettings {
  setAt: number;
}

/** Por id da aba (texto), no storage.session. */
export type PageTestsByTab = Record<string, TabPageTests>;

export const DEFAULT_PAGE_TESTS_SETTINGS: PageTestsSettings = { pseudoLocale: false, isRtl: false, imageMode: 'normal', areFontsBlocked: false };

const IMAGE_MODES: PageImageMode[] = ['normal', 'broken', 'placeholder'];

/** Algum teste ligado (sem nenhum, a aba sai da lista). */
export function hasActivePageTests(settings: PageTestsSettings | undefined): boolean {
  return !!settings && (settings.pseudoLocale || settings.isRtl || settings.imageMode !== 'normal' || settings.areFontsBlocked);
}

/** Algum teste que precisa do script na página (os outros são só bloqueio de rede). */
export function hasPageDomTests(settings: PageTestsSettings | undefined): boolean {
  return !!settings && (settings.pseudoLocale || settings.isRtl || settings.imageMode === 'placeholder');
}

/** Lido do storage, conferido campo a campo; undefined se inválido ou sem nenhum teste ligado. */
export function normalizeTabPageTests(value: unknown): TabPageTests | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const settings: TabPageTests = {
    pseudoLocale: raw.pseudoLocale === true,
    isRtl: raw.isRtl === true,
    imageMode: IMAGE_MODES.includes(raw.imageMode as PageImageMode) ? raw.imageMode as PageImageMode : 'normal',
    areFontsBlocked: raw.areFontsBlocked === true,
    setAt: typeof raw.setAt === 'number' && Number.isFinite(raw.setAt) ? raw.setAt : Date.now(),
  };
  return hasActivePageTests(settings) ? settings : undefined;
}

export function normalizePageTestsByTab(value: unknown): PageTestsByTab {
  const byTab: PageTestsByTab = {};
  if (!value || typeof value !== 'object') return byTab;
  for (const [tabId, settings] of Object.entries(value as Record<string, unknown>)) {
    const normalized = /^\d+$/.test(tabId) ? normalizeTabPageTests(settings) : undefined;
    if (normalized) byTab[tabId] = normalized;
  }
  return byTab;
}

/** Configuração mandada ao script da página (`page-tests.js`). */
export interface PageDomTestsConfig {
  pseudoLocale: boolean;
  isRtl: boolean;
  isImagePlaceholder: boolean;
  /** Texto do indicador no canto da página (vazio = sem indicador). */
  indicatorText: string;
}

export function buildPageDomTestsConfig(settings: PageTestsSettings | undefined, indicatorText: string): PageDomTestsConfig {
  const isActive = hasPageDomTests(settings);
  return {
    pseudoLocale: !!settings?.pseudoLocale,
    isRtl: !!settings?.isRtl,
    isImagePlaceholder: settings?.imageMode === 'placeholder',
    indicatorText: isActive || hasActivePageTests(settings) ? indicatorText : '',
  };
}

/** Rótulos curtos dos testes ligados, na ordem da tela (indicador, lista de abas). */
export function getActivePageTestLabelKeys(settings: PageTestsSettings): TranslationKey[] {
  const keys: TranslationKey[] = [];
  if (settings.pseudoLocale) keys.push('pageTests.shortPseudo');
  if (settings.isRtl) keys.push('pageTests.shortRtl');
  if (settings.imageMode === 'broken') keys.push('pageTests.shortImagesBroken');
  if (settings.imageMode === 'placeholder') keys.push('pageTests.shortImagesPlaceholder');
  if (settings.areFontsBlocked) keys.push('pageTests.shortFontsBlocked');
  return keys;
}

/** Regra de sessão do declarativeNetRequest (só os campos usados; o service worker passa ao Chrome). */
export interface PageTestsDnrRule {
  id: number;
  priority: number;
  action: { type: 'block' };
  condition: { tabIds: number[]; resourceTypes: ('image' | 'font')[] };
}

/**
 * Bloqueios das abas: imagens quebradas e fontes que não carregam viram `block` (o navegador falha
 * a requisição com ERR_BLOCKED_BY_CLIENT, como um bloqueador de anúncios). Ids de `firstId` a `lastId`.
 */
export function buildPageTestsDnrRules(byTab: PageTestsByTab, firstId: number, lastId: number): PageTestsDnrRule[] {
  const rules: PageTestsDnrRule[] = [];
  let nextId = firstId;
  for (const [tabIdText, settings] of Object.entries(byTab)) {
    const resourceTypes: ('image' | 'font')[] = [];
    if (settings.imageMode === 'broken') resourceTypes.push('image');
    if (settings.areFontsBlocked) resourceTypes.push('font');
    if (resourceTypes.length === 0) continue;
    if (nextId > lastId) break;
    rules.push({ id: nextId++, priority: 1, action: { type: 'block' }, condition: { tabIds: [Number(tabIdText)], resourceTypes } });
  }
  return rules;
}

/** Atraso padrão do "Atrasar imagens". */
export const IMAGE_DELAY_DEFAULT_MS = 3000;

/**
 * URL de imagem pela extensão do arquivo (antes de `?`/`#`). O CDP não filtra por tipo de recurso
 * nas regras; imagem sem extensão na URL não entra.
 */
export const IMAGE_URL_REGEX = '^[^?#]+\\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)([?#].*)?$';

/** Campos da regra "Imagens atrasadas" (motor CDP, presa à aba); o painel completa id, nome e grupo. */
export function buildImageDelayRuleFields(tab: { id: number; title?: string; url?: string }, delayMs: number): Pick<Rule, 'scope' | 'engine' | 'match' | 'mode' | 'response' | 'delayMs'> {
  return {
    scope: { type: 'tab', tabId: tab.id, tabTitle: tab.title, tabUrl: tab.url },
    engine: 'cdp',
    match: { url: IMAGE_URL_REGEX, matchType: 'regex', methods: ['GET'] },
    mode: 'modify',
    response: { headers: [], body: { type: 'none' } },
    delayMs,
  };
}
