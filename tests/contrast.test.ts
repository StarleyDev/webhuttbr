import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PALETTES, PENDING_PAIRS, getContrastRatio, getPaletteContrastFailures, getPaletteContrastReport, getPaletteVariables,
} from '../scripts/contrast-check.mjs';

const cssText = readFileSync(new URL('../src/static/styles.css', import.meta.url), 'utf8');

describe('contraste das paletas (WCAG AA)', () => {
  it('calcula a razão do WCAG (preto × branco = 21, cor igual = 1)', () => {
    expect(getContrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 5);
    expect(getContrastRatio({ r: 18, g: 17, b: 16 }, { r: 18, g: 17, b: 16 })).toBeCloseTo(1, 5);
  });

  it('a paleta vence o :root e a Capivara usa :root:not([data-palette])', () => {
    expect(getPaletteVariables(cssText, 'capivara').get('--accent')).toBe('#f97316');
    expect(getPaletteVariables(cssText, 'purple').get('--accent')).toBe('#7c3aed');
    expect(getPaletteVariables(cssText, 'light').get('--bg')).toBe('#f5f6fa');
  });

  it('mede pares de todas as 7 paletas', () => {
    const report = getPaletteContrastReport(cssText);
    expect(new Set(report.map((pair) => pair.palette))).toEqual(new Set(PALETTES));
    expect(PALETTES).toHaveLength(7);
    // Texto do botão primário, placeholder (--text-faint no campo) e um selo entram na conta.
    expect(report.some((pair) => pair.foreground === '--accent-contrast' && pair.background === '--primary-button-bg')).toBe(true);
    expect(report.some((pair) => pair.foreground === '--text-faint' && pair.background === '--bg-input')).toBe(true);
    expect(report.some((pair) => pair.foreground === '.badge-mock')).toBe(true);
  });

  it('pares de decisão pendente continuam abaixo do AA (resolvidos, saem da lista)', () => {
    const report = getPaletteContrastReport(cssText);
    for (const pending of PENDING_PAIRS) {
      const pair = report.find((item) => item.palette === pending.palette && item.foreground === pending.foreground && item.background === pending.background);
      expect(pair && pair.ratio < pair.minimum, JSON.stringify(pending)).toBe(true);
    }
  });

  it('todo par texto × fundo passa de 4.5:1 (fora os de decisão pendente)', () => {
    const failures = getPaletteContrastFailures(cssText)
      .map((pair) => `${pair.palette}: ${pair.foreground} sobre ${pair.background} = ${pair.ratio.toFixed(2)} (${pair.colors})`);
    expect(failures).toEqual([]);
  });
});
