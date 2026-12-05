/** Tipos de scripts/contrast-check.mjs (usado por tests/contrast.test.ts). */
export interface ContrastPair {
  palette: string;
  foreground: string;
  background: string;
  ratio: number;
  minimum: number;
  colors: string;
}
export const PALETTES: string[];
export const MIN_TEXT_RATIO: number;
export function getContrastRatio(
  foreground: { r: number; g: number; b: number },
  background: { r: number; g: number; b: number },
): number;
export function getPaletteVariables(cssText: string, palette: string): Map<string, string>;
export function getPaletteContrastReport(cssText: string): ContrastPair[];
export function getPaletteContrastFailures(cssText: string): ContrastPair[];
export const PENDING_PAIRS: Array<{ palette: string; foreground: string; background: string }>;
export function isPendingPair(pair: Pick<ContrastPair, 'palette' | 'foreground' | 'background'>): boolean;
