/**
 * Larguras dos painéis laterais arrastáveis do painel (lista de regras, prévia ao vivo, Escuta…):
 * limites de cada um e o cálculo que mantém a largura dentro do espaço disponível. Sem DOM nem
 * chrome.*: o componente que desenha o divisor fica em src/panel/pane-resizer.ts.
 */

/** Painéis com largura ajustável; também são as chaves do objeto salvo em `webhutt.paneWidths`. */
export const PANE_IDS = ['rules', 'livePreview', 'listenList', 'collectionsList', 'sessionsList', 'pausesList', 'helpIndex', 'recordingsList', 'libraryList', 'routinesList'] as const;
export type PaneId = (typeof PANE_IDS)[number];

/** Largura escolhida de cada painel, em px; painel ausente = largura padrão. */
export type PaneWidths = Partial<Record<PaneId, number>>;

export interface PaneWidthLimits {
  /** Menor largura do painel. */
  min: number;
  /** Maior largura do painel (o espaço disponível pode limitar antes). */
  max: number;
  /** Largura padrão (duplo clique volta a ela); null = a proporção do CSS (ex.: 5/12 da Escuta). */
  defaultWidth: number | null;
  /** Espaço mínimo que sobra para a área vizinha (editor, inspetor…), incluindo o vão do divisor. */
  minRest: number;
}

export const PANE_WIDTH_LIMITS: Record<PaneId, PaneWidthLimits> = {
  rules: { min: 240, max: 720, defaultWidth: 300, minRest: 480 },
  livePreview: { min: 260, max: 900, defaultWidth: 360, minRest: 396 },
  listenList: { min: 260, max: 1000, defaultWidth: null, minRest: 340 },
  collectionsList: { min: 220, max: 640, defaultWidth: 300, minRest: 420 },
  sessionsList: { min: 240, max: 640, defaultWidth: 340, minRest: 420 },
  pausesList: { min: 220, max: 600, defaultWidth: 340, minRest: 360 },
  helpIndex: { min: 150, max: 420, defaultWidth: 210, minRest: 420 },
  recordingsList: { min: 220, max: 600, defaultWidth: 300, minRest: 420 },
  libraryList: { min: 220, max: 640, defaultWidth: 300, minRest: 420 },
  routinesList: { min: 220, max: 600, defaultWidth: 300, minRest: 420 },
};

/** Passo das setas ←/→ no divisor (Shift multiplica por 4). */
export const PANE_KEYBOARD_STEP = 24;

export interface PaneWidthBounds {
  min: number;
  max: number;
}

/**
 * Faixa válida da largura com `availableWidth` px no contêiner. Se não couber nem o mínimo dos dois
 * lados, vale o mínimo do painel (o CSS empilha os dois em telas tão estreitas).
 */
export function getPaneWidthBounds(limits: PaneWidthLimits, availableWidth: number): PaneWidthBounds {
  const roomLeft = Math.floor(availableWidth - limits.minRest);
  return { min: limits.min, max: Math.max(limits.min, Math.min(limits.max, roomLeft)) };
}

export function clampPaneWidth(width: number, limits: PaneWidthLimits, availableWidth: number): number {
  const { min, max } = getPaneWidthBounds(limits, availableWidth);
  if (!Number.isFinite(width)) return min;
  return Math.round(Math.min(Math.max(width, min), max));
}

/**
 * Nova largura para a tecla pressionada no divisor; undefined = tecla sem efeito.
 * As setas movem o divisor: com o divisor na borda direita do painel (`edge: 'end'`) → alarga;
 * na borda esquerda (`'start'`, painel à direita, como a prévia ao vivo) → estreita. Home/End vão ao
 * mínimo/máximo da largura (aria-valuemin/aria-valuemax).
 */
export function getPaneWidthForKey(
  key: string, currentWidth: number, bounds: PaneWidthBounds, edge: 'start' | 'end', isLargeStep = false,
): number | undefined {
  const step = PANE_KEYBOARD_STEP * (isLargeStep ? 4 : 1);
  const direction = edge === 'end' ? 1 : -1;
  let width: number;
  if (key === 'ArrowRight') width = currentWidth + step * direction;
  else if (key === 'ArrowLeft') width = currentWidth - step * direction;
  else if (key === 'Home') width = bounds.min;
  else if (key === 'End') width = bounds.max;
  else return undefined;
  return Math.round(Math.min(Math.max(width, bounds.min), bounds.max));
}

/** Largura depois de arrastar `deltaX` px a partir de `startWidth` (positivo = para a direita). */
export function getPaneWidthAfterDrag(startWidth: number, deltaX: number, edge: 'start' | 'end'): number {
  return startWidth + (edge === 'end' ? deltaX : -deltaX);
}

/** Lê o que veio do storage: só ids conhecidos e números positivos (dado corrompido vira padrão). */
export function sanitizePaneWidths(value: unknown): PaneWidths {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const widths: PaneWidths = {};
  for (const id of PANE_IDS) {
    const width = (value as Record<string, unknown>)[id];
    if (typeof width === 'number' && Number.isFinite(width) && width > 0) widths[id] = Math.round(width);
  }
  return widths;
}
