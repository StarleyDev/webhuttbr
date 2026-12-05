import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PANE_IDS, PANE_WIDTH_LIMITS, clampPaneWidth, getPaneWidthAfterDrag, getPaneWidthBounds, getPaneWidthForKey, sanitizePaneWidths,
} from '../src/shared/pane-widths';
import { STORAGE_KEYS, getPaneWidths } from '../src/shared/storage';

describe('limites da largura dos painéis', () => {
  const limits = { min: 240, max: 720, defaultWidth: 300, minRest: 480 };

  it('o máximo é o menor entre o limite do painel e o espaço que sobra para o vizinho', () => {
    expect(getPaneWidthBounds(limits, 1400)).toEqual({ min: 240, max: 720 });
    expect(getPaneWidthBounds(limits, 1024)).toEqual({ min: 240, max: 544 });
  });

  it('sem espaço nem para os dois mínimos, vale o mínimo do painel (o CSS empilha)', () => {
    expect(getPaneWidthBounds(limits, 600)).toEqual({ min: 240, max: 240 });
    expect(clampPaneWidth(500, limits, 600)).toBe(240);
  });

  it('limita e arredonda a largura; valor inválido vira o mínimo', () => {
    expect(clampPaneWidth(100, limits, 1400)).toBe(240);
    expect(clampPaneWidth(900, limits, 1400)).toBe(720);
    expect(clampPaneWidth(400.6, limits, 1400)).toBe(401);
    expect(clampPaneWidth(Number.NaN, limits, 1400)).toBe(240);
  });

  it('janela encolhendo: a largura salva é limitada ao espaço de agora', () => {
    expect(clampPaneWidth(700, limits, 1100)).toBe(620);
    expect(clampPaneWidth(700, limits, 1600)).toBe(700);
  });

  it('todo painel tem mínimo ≤ padrão ≤ máximo e cabe em 1100 px junto do vizinho', () => {
    for (const id of PANE_IDS) {
      const { min, max, defaultWidth, minRest } = PANE_WIDTH_LIMITS[id];
      expect(min).toBeLessThan(max);
      if (defaultWidth !== null) expect(defaultWidth >= min && defaultWidth <= max).toBe(true);
      expect(min + minRest).toBeLessThanOrEqual(1100);
    }
  });
});

describe('teclado e arraste no divisor', () => {
  const bounds = { min: 240, max: 600 };

  it('setas movem o divisor: alargam o painel à esquerda e estreitam o painel à direita', () => {
    expect(getPaneWidthForKey('ArrowRight', 300, bounds, 'end')).toBe(324);
    expect(getPaneWidthForKey('ArrowLeft', 300, bounds, 'end')).toBe(276);
    expect(getPaneWidthForKey('ArrowRight', 300, bounds, 'start')).toBe(276);
    expect(getPaneWidthForKey('ArrowLeft', 300, bounds, 'start')).toBe(324);
  });

  it('Shift dá passo maior; Home/End vão ao mínimo/máximo; nunca passa dos limites', () => {
    expect(getPaneWidthForKey('ArrowRight', 300, bounds, 'end', true)).toBe(396);
    expect(getPaneWidthForKey('Home', 300, bounds, 'start')).toBe(240);
    expect(getPaneWidthForKey('End', 300, bounds, 'end')).toBe(600);
    expect(getPaneWidthForKey('ArrowLeft', 250, bounds, 'end')).toBe(240);
    expect(getPaneWidthForKey('ArrowRight', 590, bounds, 'end')).toBe(600);
  });

  it('outras teclas não mexem', () => {
    expect(getPaneWidthForKey('Enter', 300, bounds, 'end')).toBeUndefined();
    expect(getPaneWidthForKey('ArrowUp', 300, bounds, 'end')).toBeUndefined();
  });

  it('arrastar para a direita alarga o painel à esquerda e estreita o da direita', () => {
    expect(getPaneWidthAfterDrag(300, 50, 'end')).toBe(350);
    expect(getPaneWidthAfterDrag(300, 50, 'start')).toBe(250);
  });
});

describe('larguras salvas', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ignora ids desconhecidos e valores que não são números positivos', () => {
    expect(sanitizePaneWidths({ rules: 420.4, livePreview: '300', listenList: -5, other: 300, helpIndex: Infinity })).toEqual({ rules: 420 });
    expect(sanitizePaneWidths(null)).toEqual({});
    expect(sanitizePaneWidths([300])).toEqual({});
  });

  /** chrome.storage.local falso, só com o que getPaneWidths usa. */
  function stubLocalStorage(initial: Record<string, unknown>): Record<string, unknown> {
    const store = { ...initial };
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.filter((key) => key in store).map((key) => [key, store[key]]))),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); }),
          remove: vi.fn(async (key: string) => { delete store[key]; }),
        },
      },
    });
    return store;
  }

  it('migra a largura da lista da chave antiga (panelLayout) para paneWidths e apaga a antiga', async () => {
    const store = stubLocalStorage({ [STORAGE_KEYS.panelLayout]: { sidebarWidth: 420 } });
    expect(await getPaneWidths()).toEqual({ rules: 420 });
    expect(store[STORAGE_KEYS.paneWidths]).toEqual({ rules: 420 });
    expect(STORAGE_KEYS.panelLayout in store).toBe(false);
  });

  it('com a chave nova presente, não olha a antiga', async () => {
    stubLocalStorage({ [STORAGE_KEYS.paneWidths]: { livePreview: 400 }, [STORAGE_KEYS.panelLayout]: { sidebarWidth: 420 } });
    expect(await getPaneWidths()).toEqual({ livePreview: 400 });
  });

  it('sem nada salvo, tudo no padrão', async () => {
    stubLocalStorage({});
    expect(await getPaneWidths()).toEqual({});
  });
});
