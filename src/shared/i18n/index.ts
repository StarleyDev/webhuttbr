/**
 * Idiomas da interface. `pt-BR.ts` é a referência: `en.ts` é tipado a partir dela, então
 * uma chave sem tradução é erro de compilação. Textos com dados usam `{nome}` (interpolação),
 * nunca concatenação: a ordem das palavras muda de um idioma para outro.
 */
import { STORAGE_KEYS, getLanguagePreference } from '../storage';
import type { Language } from '../types';
import { en } from './en';
import { ptBR, type TranslationKey } from './pt-BR';

export type { TranslationKey };

/** Nome de cada idioma escrito nele mesmo (não se traduz: é assim que o usuário o reconhece). */
export const LANGUAGE_OPTIONS: Array<{ id: Language; name: string }> = [
  { id: 'pt-BR', name: 'Português (Brasil)' },
  { id: 'en', name: 'English' },
];

const DICTIONARIES: Record<Language, Record<TranslationKey, string>> = { 'pt-BR': ptBR, en };

/** Sem escolha salva: português para navegador em português, inglês para os demais. */
export function detectBrowserLanguage(): Language {
  const browserLanguage = (globalThis.navigator?.language ?? '').toLowerCase();
  return browserLanguage.startsWith('pt') ? 'pt-BR' : 'en';
}

let currentLanguage: Language = detectBrowserLanguage();

export function isLanguage(value: unknown): value is Language {
  return LANGUAGE_OPTIONS.some((option) => option.id === value);
}

export function getCurrentLanguage(): Language {
  return currentLanguage;
}

export function setCurrentLanguage(language: Language): void {
  currentLanguage = language;
  if (typeof document !== 'undefined') document.documentElement.lang = language;
}

/** Texto da chave no idioma atual, com `{nome}` trocado pelos valores. */
export function t(key: TranslationKey, values?: Record<string, string | number>): string {
  const text = DICTIONARIES[currentLanguage][key] ?? ptBR[key];
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match));
}

/** Nome que a regra nova recebe, em qualquer idioma (o usuário pode ter trocado depois de criá-la). */
export function isDefaultRuleName(name: string): boolean {
  return Object.values(DICTIONARIES).some((dictionary) => dictionary['rule.defaultName'] === name);
}

/** Lê o idioma salvo (ou o do navegador) e passa a usá-lo. */
export async function loadSavedLanguage(): Promise<Language> {
  const saved = await getLanguagePreference();
  setCurrentLanguage(isLanguage(saved) ? saved : detectBrowserLanguage());
  return currentLanguage;
}

/** Chama `onChange` quando o idioma é trocado nas Configurações (em qualquer aba). */
export function watchLanguageChanges(onChange: (language: Language) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.language in changes)) return;
    const value: unknown = changes[STORAGE_KEYS.language].newValue;
    const language = isLanguage(value) ? value : detectBrowserLanguage();
    if (language === currentLanguage) return;
    setCurrentLanguage(language);
    onChange(language);
  });
}

/**
 * Traduz o HTML estático: `data-i18n` (texto), `data-i18n-title`, `data-i18n-placeholder`,
 * `data-i18n-aria-label` e `data-i18n-alt`. O texto vai num <span> próprio quando o elemento tem ícone.
 */
export function translateStaticElements(root: ParentNode = document): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const text = t(element.dataset.i18n as TranslationKey);
    const textNodes = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
    textNodes.forEach((node) => node.remove());
    element.append(text);
  }
  const attributes: Array<[string, string]> = [
    ['i18nTitle', 'title'], ['i18nPlaceholder', 'placeholder'], ['i18nAriaLabel', 'aria-label'], ['i18nAlt', 'alt'],
  ];
  for (const [datasetKey, attribute] of attributes) {
    const selector = `[data-${datasetKey.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}]`;
    for (const element of root.querySelectorAll<HTMLElement>(selector)) {
      element.setAttribute(attribute, t(element.dataset[datasetKey] as TranslationKey));
    }
  }
  if (root === document) document.documentElement.classList.remove('i18n-pending');
}
