/**
 * Contraste das paletas (WCAG 2.x AA): lê `src/static/styles.css`, resolve as variáveis de cada
 * paleta (`:root`, `:root:not([data-palette])` = Capivara e `:root[data-palette=…]`, com `var()`,
 * `color-mix(in srgb, …)` e `rgb(… / alfa)`) e mede a razão de cada par texto × fundo usado.
 *
 * Texto normal precisa de 4.5:1. Os pares são uma aproximação por cima: cada token de texto é medido
 * contra todas as superfícies em que pode aparecer, então um par que passa aqui passa na tela.
 *
 * Uso: `node scripts/contrast-check.mjs` (sai com código 1 se algum par falhar). O teste
 * `tests/contrast.test.ts` chama `getPaletteContrastFailures` e roda no `npm run check`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PALETTES = ['capivara', 'purple', 'ocean', 'forest', 'ruby', 'indigo', 'light'];

/** Razão mínima do WCAG AA para texto normal (11–13 px, inclusive os 11 px em caixa alta). */
export const MIN_TEXT_RATIO = 4.5;

/**
 * Tokens usados como cor de texto (`color: var(--…)` em styles.css e nos HTML). Fica de fora o
 * `--accent` puro: como texto ele só pinta o "HuttBr" da marca, e logotipo é isento no WCAG (1.4.3).
 */
const TEXT_TOKENS = [
  'text', 'text-muted', 'text-soft', 'text-faint', 'link', 'accent-text', 'ok', 'ok-text', 'warn', 'danger',
  'tone-ref', 'tone-incoming', 'method-get', 'method-post', 'method-put', 'method-patch', 'method-delete', 'method-other',
  'editor-text-subtle', 'editor-text-soft', 'pp-text-strong', 'pp-text-faint', 'pp-title', 'design-text-soft',
  'design-text-faint', 'design-title', 'design-graphql-text', 'brand-text', 'rule-title',
];

/** Superfícies em que esses textos aparecem (fundos de página, cartões, linhas, campos, abas). */
const SURFACE_TOKENS = [
  'bg', 'bg-elevated', 'bg-input', 'bg-sunken', 'bg-hover', 'bg-selected', 'control-hover', 'segmented-bg',
  'toast-bg', 'topbar-bg', 'nav-bg', 'nav-active-bg', 'chip-bg', 'sidebar-bg', 'group-bg', 'group-head-bg', 'rule-bg',
  'table-head-bg', 'editor-segment-bg', 'pp-frame', 'pp-bar', 'pp-control', 'pp-card', 'pp-card-inner', 'pp-feed',
  'design-panel', 'design-row', 'design-hover', 'design-selected',
];

/** Selos com cor fixa (styles.css, `.badge-*`): fundo translúcido sobre a linha da regra ou o cartão. */
const BADGES = {
  'badge-global': { color: '#a5b4fc', background: 'rgb(99 102 241 / .2)' },
  'badge-orphan': { color: '#fdba74', background: 'rgb(249 115 22 / .15)' },
  'badge-cdp': { color: '#fcd34d', background: 'rgb(245 158 11 / .15)' },
  'badge-mock': { color: '#6ee7b7', background: 'rgb(16 185 129 / .15)' },
  'badge-fail': { color: '#fca5a5', background: 'rgb(239 68 68 / .15)' },
  'badge-request': { color: '#7dd3fc', background: 'rgb(14 165 233 / .15)' },
  'badge-graphql': { color: '#f9a8d4', background: 'rgb(236 72 153 / .15)' },
  'badge-domain': { color: '#5eead4', background: 'rgb(20 184 166 / .15)' },
};
/** Paleta Claro: selos com fundo e texto próprios (styles.css, `:root[data-palette='light'] .badge-*`). */
const LIGHT_BADGES = {
  'badge-global': { color: '#1e40af', background: '#dbeafe' },
  'badge-orphan': { color: '#9a3412', background: '#ffedd5' },
  'badge-cdp': { color: '#92400e', background: '#fef3c7' },
  'badge-mock': { color: '#065f46', background: '#d1fae5' },
  'badge-fail': { color: '#991b1b', background: '#fee2e2' },
  'badge-request': { color: '#075985', background: '#e0f2fe' },
  'badge-graphql': { color: '#9d174d', background: '#fce7f3' },
  'badge-domain': { color: '#115e59', background: '#ccfbf1' },
};
/** Onde os selos aparecem: linha da regra (normal e selecionada), cartões do editor e do popup. */
const BADGE_SURFACES = ['rule-bg', 'bg-elevated', 'bg-selected', 'pp-card'];
/** Selos que usam tokens: [texto, fundo translúcido, superfícies] (`.badge`, `.badge-paused`…). */
const TOKEN_BADGES = {
  badge: ['text-soft', 'color-mix(in srgb, var(--text-muted) 12%, transparent)', BADGE_SURFACES],
  'badge-paused': ['warn', 'color-mix(in srgb, var(--warn) 18%, transparent)', BADGE_SURFACES],
  'badge-breakpoint': ['tone-ref', 'color-mix(in srgb, var(--tone-ref) 15%, transparent)', BADGE_SURFACES],
  'session-badge-stopped': ['warn', 'color-mix(in srgb, var(--warn) 14%, transparent)', ['bg-elevated', 'design-row']],
  'session-badge-masked': ['ok', 'color-mix(in srgb, var(--ok) 14%, transparent)', ['bg-elevated', 'design-row']],
  // Validação do JSON ao vivo: só no editor (cartão e campo).
  'json-live-valid': ['ok', 'color-mix(in srgb, var(--ok) 15%, transparent)', ['bg-elevated', 'bg-input']],
  'json-live-invalid': ['danger', 'color-mix(in srgb, var(--danger) 15%, transparent)', ['bg-elevated', 'bg-input']],
};

// ───────────────────────────── cores ─────────────────────────────

/** @typedef {{ r: number, g: number, b: number, a: number }} Rgba  (0–255, alfa 0–1) */

function parseHexColor(hex) {
  const h = hex.slice(1);
  const full = h.length <= 4 ? [...h].map((c) => c + c).join('') : h;
  const n = (i) => parseInt(full.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
}

/** Separa os argumentos de uma função CSS no nível de cima (vírgulas dentro de parênteses ficam). */
function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (char === separator && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** color-mix(in srgb, A p%, B q%) do CSS Color 5: interpola com alfa pré-multiplicado. */
function mixColors(argsText, resolveColor) {
  const [space, ...colorArgs] = splitTopLevel(argsText);
  if (space.replace(/\s+/g, ' ') !== 'in srgb') throw new Error(`color-mix fora de srgb: ${space}`);
  const parsed = colorArgs.map((arg) => {
    const match = arg.match(/^(.*?)(?:\s+([\d.]+)%)?$/s);
    return { color: resolveColor(match[1].trim()), percent: match[2] === undefined ? undefined : Number(match[2]) };
  });
  let [p1, p2] = parsed.map((item) => item.percent);
  if (p1 === undefined && p2 === undefined) [p1, p2] = [50, 50];
  else if (p1 === undefined) p1 = 100 - p2;
  else if (p2 === undefined) p2 = 100 - p1;
  const sum = p1 + p2;
  const [w1, w2] = [p1 / sum, p2 / sum];
  const [c1, c2] = [parsed[0].color, parsed[1].color];
  const alpha = c1.a * w1 + c2.a * w2;
  const channel = (key) => (alpha === 0 ? 0 : (c1[key] * c1.a * w1 + c2[key] * c2.a * w2) / alpha);
  return { r: channel('r'), g: channel('g'), b: channel('b'), a: alpha * Math.min(1, sum / 100) };
}

/** Cor composta sobre um fundo opaco. */
function compositeOver(top, bottom) {
  const blend = (key) => top[key] * top.a + bottom[key] * (1 - top.a);
  return { r: blend('r'), g: blend('g'), b: blend('b'), a: 1 };
}

function getRelativeLuminance({ r, g, b }) {
  const linear = (value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function getContrastRatio(foreground, background) {
  const [l1, l2] = [getRelativeLuminance(foreground), getRelativeLuminance(background)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

function formatHexColor({ r, g, b }) {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

// ───────────────────────────── variáveis das paletas ─────────────────────────────

/** Regras do CSS com custom properties: [{ selector, declarations: [[nome, valor]] }], na ordem do arquivo. */
function getCustomPropertyRules(cssText) {
  const withoutComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  for (const match of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim().replace(/\s+/g, ' ');
    const declarations = [...match[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)].map((d) => [d[1], d[2].trim()]);
    if (declarations.length) rules.push({ selector, declarations });
  }
  return rules;
}

/**
 * Variáveis de uma paleta: as comuns (seletores sem data-palette) e, por cima, as da paleta
 * (`:root[data-palette='x']` tem especificidade maior que `:root`, então vence mesmo vindo antes).
 */
export function getPaletteVariables(cssText, palette) {
  const variables = new Map();
  const rules = getCustomPropertyRules(cssText);
  const isPaletteSelector = (selector) => (palette === 'capivara'
    ? selector.includes(':not([data-palette])')
    : selector.includes(`[data-palette='${palette}']`) || selector.includes(`[data-palette="${palette}"]`));
  for (const { selector, declarations } of rules) {
    if (selector.includes('data-palette')) continue;
    declarations.forEach(([name, value]) => variables.set(name, value));
  }
  for (const { selector, declarations } of rules) {
    if (!isPaletteSelector(selector)) continue;
    declarations.forEach(([name, value]) => variables.set(name, value));
  }
  return variables;
}

function createColorResolver(variables) {
  const resolveColor = (value, seen = new Set()) => {
    const text = value.trim();
    const varMatch = text.match(/^var\((--[\w-]+)\s*(?:,\s*(.+))?\)$/s);
    if (varMatch) {
      if (seen.has(varMatch[1])) throw new Error(`Variável circular: ${varMatch[1]}`);
      const next = variables.get(varMatch[1]) ?? varMatch[2];
      if (next === undefined) throw new Error(`Variável sem valor: ${varMatch[1]}`);
      return resolveColor(next, new Set([...seen, varMatch[1]]));
    }
    if (text === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    if (text.startsWith('#')) return parseHexColor(text);
    const rgbMatch = text.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[/,]\s*([\d.]+%?))?\s*\)$/);
    if (rgbMatch) {
      const alphaText = rgbMatch[4];
      const a = alphaText === undefined ? 1 : alphaText.endsWith('%') ? Number(alphaText.slice(0, -1)) / 100 : Number(alphaText);
      return { r: Number(rgbMatch[1]), g: Number(rgbMatch[2]), b: Number(rgbMatch[3]), a };
    }
    const mixMatch = text.match(/^color-mix\((.*)\)$/s);
    if (mixMatch) return mixColors(mixMatch[1], (inner) => resolveColor(inner, seen));
    throw new Error(`Cor não reconhecida: ${text}`);
  };
  return resolveColor;
}

// ───────────────────────────── pares ─────────────────────────────

/** @returns {Array<{ palette: string, foreground: string, background: string, ratio: number, minimum: number, colors: string }>} */
export function getPaletteContrastReport(cssText) {
  const report = [];
  for (const palette of PALETTES) {
    const variables = getPaletteVariables(cssText, palette);
    const resolveColor = createColorResolver(variables);
    const pageBackground = resolveColor('var(--bg)');
    const resolveOpaque = (value, base = pageBackground) => compositeOver(resolveColor(value), base);
    const addPair = (foreground, background, fgColor, bgColor, minimum = MIN_TEXT_RATIO) => {
      report.push({
        palette, foreground, background, minimum,
        ratio: getContrastRatio(fgColor, bgColor),
        colors: `${formatHexColor(fgColor)} / ${formatHexColor(bgColor)}`,
      });
    };

    for (const surface of SURFACE_TOKENS) {
      const bgColor = resolveOpaque(`var(--${surface})`);
      for (const token of TEXT_TOKENS) {
        addPair(`--${token}`, `--${surface}`, resolveOpaque(`var(--${token})`, bgColor), bgColor);
      }
    }
    // Texto branco dos botões primários e dos segmentados/chips ativos, no fundo próprio e no hover.
    for (const surface of ['primary-button-bg', 'primary-button-bg-hover']) {
      const bgColor = resolveOpaque(`var(--${surface})`);
      addPair('--accent-contrast', `--${surface}`, resolveOpaque('var(--accent-contrast)', bgColor), bgColor);
    }
    // Texto selecionado.
    const selection = resolveOpaque('var(--selection-bg)');
    addPair('--selection-text', '--selection-bg', resolveOpaque('var(--selection-text)', selection), selection);

    // Selos: fundo translúcido sobre cada superfície em que aparecem.
    for (const surface of BADGE_SURFACES) {
      const surfaceColor = resolveOpaque(`var(--${surface})`);
      const fixedBadges = palette === 'light' ? LIGHT_BADGES : BADGES;
      for (const [name, badge] of Object.entries(fixedBadges)) {
        const bgColor = compositeOver(resolveColor(badge.background), surfaceColor);
        addPair(`.${name}`, `--${surface}`, resolveOpaque(badge.color, bgColor), bgColor);
      }
    }
    for (const [name, [token, background, surfaces]] of Object.entries(TOKEN_BADGES)) {
      for (const surface of surfaces) {
        const bgColor = compositeOver(resolveColor(background), resolveOpaque(`var(--${surface})`));
        addPair(`.${name}`, `--${surface}`, resolveOpaque(`var(--${token})`, bgColor), bgColor);
      }
    }
  }
  return report;
}

/**
 * Pares abaixo do AA com decisão pendente (não reprovam o teste; o script os lista como aviso).
 * Hoje vazio: o texto branco do botão primário ganhou fundo próprio (--primary-button-bg).
 */
export const PENDING_PAIRS = [];

export function isPendingPair(pair) {
  return PENDING_PAIRS.some((pending) => pending.palette === pair.palette
    && pending.foreground === pair.foreground && pending.background === pair.background);
}

/** Pares abaixo do mínimo, fora os de decisão pendente. */
export function getPaletteContrastFailures(cssText) {
  return getPaletteContrastReport(cssText).filter((pair) => pair.ratio < pair.minimum && !isPendingPair(pair));
}

// ───────────────────────────── linha de comando ─────────────────────────────

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cssText = readFileSync(path.join(root, 'src/static/styles.css'), 'utf8');
  const report = getPaletteContrastReport(cssText);
  const failures = getPaletteContrastFailures(cssText);
  const pending = report.filter((pair) => pair.ratio < pair.minimum && isPendingPair(pair));
  if (process.argv.includes('--verbose')) {
    for (const pair of report) console.log(`${pair.palette.padEnd(9)} ${pair.ratio.toFixed(2).padStart(5)}  ${pair.foreground} sobre ${pair.background}  (${pair.colors})`);
  }
  for (const pair of failures) {
    console.log(`✗ ${pair.palette.padEnd(9)} ${pair.ratio.toFixed(2).padStart(5)} < ${pair.minimum}  ${pair.foreground} sobre ${pair.background}  (${pair.colors})`);
  }
  for (const pair of pending) {
    console.log(`! ${pair.palette.padEnd(9)} ${pair.ratio.toFixed(2).padStart(5)} < ${pair.minimum}  ${pair.foreground} sobre ${pair.background}  (${pair.colors}) — decisão pendente`);
  }
  console.log(`${report.length - failures.length - pending.length}/${report.length} pares com contraste AA em ${PALETTES.length} paletas.`);
  process.exitCode = failures.length ? 1 : 0;
}
