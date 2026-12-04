/**
 * Paleta de cores da interface (painel e popup). As cores ficam no CSS, em
 * :root[data-palette='...'] (styles.css); aqui só se escolhe qual vale.
 */
import { DEFAULT_APPEARANCE, STORAGE_KEYS, getAppearance } from './storage';
import type { TranslationKey } from './i18n';
import type { Appearance, PaletteId } from './types';

export interface PaletteOption {
  id: PaletteId;
  /** Chaves de tradução (não o texto: o idioma pode mudar com a página aberta). */
  nameKey: TranslationKey;
  descriptionKey: TranslationKey;
  /** Amostras para o cartão de escolha: fundo, cartão, destaque, texto. */
  swatches: { bg: string; elevated: string; accent: string; text: string };
}

export const PALETTE_OPTIONS: PaletteOption[] = [
  { id: 'capybara', nameKey: 'palette.capybara', descriptionKey: 'palette.capybaraDescription',
    swatches: { bg: '#121110', elevated: '#1b1917', accent: '#f97316', text: '#e7e5e4' } },
  { id: 'purple', nameKey: 'palette.purple', descriptionKey: 'palette.purpleDescription',
    swatches: { bg: '#0f1117', elevated: '#171a23', accent: '#7c3aed', text: '#e6e8ef' } },
  { id: 'ocean', nameKey: 'palette.ocean', descriptionKey: 'palette.oceanDescription',
    swatches: { bg: '#0b1220', elevated: '#111a2b', accent: '#0284c7', text: '#e4ecf7' } },
  { id: 'forest', nameKey: 'palette.forest', descriptionKey: 'palette.forestDescription',
    swatches: { bg: '#0c1210', elevated: '#121a17', accent: '#059669', text: '#e3efe8' } },
  { id: 'ruby', nameKey: 'palette.ruby', descriptionKey: 'palette.rubyDescription',
    swatches: { bg: '#130d10', elevated: '#1b1316', accent: '#e11d48', text: '#f3e6ea' } },
  { id: 'indigo', nameKey: 'palette.indigo', descriptionKey: 'palette.indigoDescription',
    swatches: { bg: '#0e0f13', elevated: '#16171d', accent: '#6366f1', text: '#e6e8ef' } },
  { id: 'light', nameKey: 'palette.light', descriptionKey: 'palette.lightDescription',
    swatches: { bg: '#f5f6fa', elevated: '#ffffff', accent: '#7c3aed', text: '#1c2030' } },
];

function isPaletteId(value: unknown): value is PaletteId {
  return PALETTE_OPTIONS.some((option) => option.id === value);
}

/** Aplica a paleta na página atual. Valor desconhecido (dado antigo/corrompido) volta à padrão. */
export function applyPaletteToDocument(palette: unknown): void {
  const id = isPaletteId(palette) ? palette : DEFAULT_APPEARANCE.palette;
  if (id === DEFAULT_APPEARANCE.palette) delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = id;
}

/** Aplica a paleta salva e acompanha mudanças (escolha feita em outra aba do painel). */
export async function applySavedPaletteAndWatchChanges(): Promise<void> {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEYS.appearance in changes)) return;
    applyPaletteToDocument((changes[STORAGE_KEYS.appearance].newValue as Appearance | undefined)?.palette);
  });
  applyPaletteToDocument((await getAppearance()).palette);
}
