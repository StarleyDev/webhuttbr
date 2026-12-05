/**
 * Busca da paleta de comandos, sem DOM: busca aproximada (letras na ordem, com ou sem acento,
 * maiúsculas ou minúsculas), pontuação e a ordem dos resultados (recentes primeiro).
 */

/** Grupos na ordem em que aparecem; categoria desconhecida (de um módulo futuro) vai para o fim. */
export const COMMAND_CATEGORY_ORDER = ['navigate', 'rules', 'groups', 'collections', 'listen', 'environments', 'settings'] as const;
export type KnownCommandCategory = typeof COMMAND_CATEGORY_ORDER[number];

export interface SearchableCommand {
  id: string;
  category: string;
  title: string;
  /** Outras palavras que acham o comando (sinônimos, o nome em inglês...). Não aparecem na tela. */
  keywords?: string[];
}

export interface CommandSearchResult<T extends SearchableCommand> {
  command: T;
  score: number;
  /** Posições do título que casaram (para destacar). */
  titlePositions: number[];
  isRecent: boolean;
}

/** Texto comparável: sem acento e em minúsculas, com o mapa de volta para as posições originais. */
export function normalizeSearchText(text: string): { text: string; sourceIndexes: number[] } {
  let normalized = '';
  const sourceIndexes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const plain = text[index].normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    for (const char of plain) {
      normalized += char;
      sourceIndexes.push(index);
    }
  }
  return { text: normalized, sourceIndexes };
}

function isWordStart(text: string, index: number): boolean {
  return index === 0 || /[\s\-_/.:()[\]"'·>]/.test(text[index - 1]);
}

/**
 * Pontua um termo (já normalizado) dentro do texto (normalizado). Trecho seguido vale mais que
 * letras soltas; começo de palavra vale mais que meio. undefined = não casa.
 */
export function getFuzzyTermMatch(term: string, text: string): { score: number; positions: number[] } | undefined {
  if (!term) return { score: 0, positions: [] };
  // Trecho seguido: prefere o que começa numa palavra.
  let bestIndex = -1;
  for (let index = text.indexOf(term); index !== -1; index = text.indexOf(term, index + 1)) {
    if (bestIndex === -1) bestIndex = index;
    if (isWordStart(text, index)) {
      bestIndex = index;
      break;
    }
  }
  if (bestIndex !== -1) {
    const positions = Array.from({ length: term.length }, (_, offset) => bestIndex + offset);
    const score = 100 + term.length * 10 + (isWordStart(text, bestIndex) ? 40 : 0) + (bestIndex === 0 ? 20 : 0);
    return { score, positions };
  }
  // Letras na ordem, com saltos: a primeira precisa abrir uma palavra (senão "pag" acharia
  // "grupo: catálogo"); as seguintes procuram primeiro um começo de palavra adiante.
  const positions: number[] = [];
  let score = 0;
  let from = 0;
  for (const char of term) {
    let found = -1;
    for (let index = from; index < text.length; index++) {
      if (text[index] !== char || (positions.length === 0 && !isWordStart(text, index))) continue;
      if (found === -1) found = index;
      if (index === from || isWordStart(text, index)) {
        found = index;
        break;
      }
    }
    if (found === -1) return undefined;
    const previous = positions[positions.length - 1];
    score += previous !== undefined && found === previous + 1 ? 8 : isWordStart(text, found) ? 6 : 1;
    if (previous !== undefined) score -= Math.min(found - previous - 1, 10) * 0.5;
    positions.push(found);
    from = found + 1;
  }
  return { score, positions };
}

/**
 * Pontua o comando para a busca (vários termos separados por espaço: todos precisam casar, no
 * título ou nas palavras-chave). undefined = fora do resultado.
 */
export function getCommandMatch(command: SearchableCommand, query: string): { score: number; titlePositions: number[] } | undefined {
  const terms = normalizeSearchText(query.trim()).text.split(/\s+/).filter(Boolean);
  const title = normalizeSearchText(command.title);
  const extra = normalizeSearchText([command.category, ...(command.keywords ?? [])].join(' ')).text;
  let score = 0;
  const titlePositions = new Set<number>();
  for (const term of terms) {
    const inTitle = getFuzzyTermMatch(term, title.text);
    const inExtra = getFuzzyTermMatch(term, extra);
    // Palavra-chave vale um pouco menos que o título.
    const extraScore = inExtra ? inExtra.score * 0.8 : -Infinity;
    if (inTitle && inTitle.score >= extraScore) {
      score += inTitle.score;
      inTitle.positions.forEach((position) => titlePositions.add(title.sourceIndexes[position]));
    } else if (inExtra) {
      score += extraScore;
    } else {
      return undefined;
    }
  }
  return { score, titlePositions: [...titlePositions].sort((a, b) => a - b) };
}

export function getCategoryRank(category: string): number {
  const index = (COMMAND_CATEGORY_ORDER as readonly string[]).indexOf(category);
  return index === -1 ? COMMAND_CATEGORY_ORDER.length : index;
}

/** Bônus de quem foi usado há pouco: o mais recente ganha mais. */
function getRecentBonus(rank: number): number {
  return rank === -1 ? 0 : Math.max(5, 30 - rank * 3);
}

/**
 * Resultado da paleta. Sem busca: os recentes (na ordem de uso) e depois todos, pela ordem das
 * categorias e de registro. Com busca: os que casam, do maior para o menor ponto (recentes com bônus).
 */
export function searchCommands<T extends SearchableCommand>(commands: T[], query: string, recentIds: string[]): CommandSearchResult<T>[] {
  const recentRank = new Map(recentIds.map((id, index) => [id, index]));
  if (!query.trim()) {
    return commands
      .map((command, index) => ({ command, index }))
      .sort((a, b) => {
        const recentA = recentRank.get(a.command.id) ?? Infinity;
        const recentB = recentRank.get(b.command.id) ?? Infinity;
        if (recentA !== recentB) return recentA - recentB;
        return getCategoryRank(a.command.category) - getCategoryRank(b.command.category) || a.index - b.index;
      })
      .map(({ command }) => ({ command, score: 0, titlePositions: [], isRecent: recentRank.has(command.id) }));
  }
  const results: Array<CommandSearchResult<T> & { index: number }> = [];
  commands.forEach((command, index) => {
    const match = getCommandMatch(command, query);
    if (!match) return;
    const rank = recentRank.get(command.id) ?? -1;
    results.push({ command, score: match.score + getRecentBonus(rank), titlePositions: match.titlePositions, isRecent: rank !== -1, index });
  });
  return results
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ index: _index, ...result }) => result);
}

/** Recentes depois de usar `commandId`: ele no topo, sem repetir, no máximo `limit`. */
export function addRecentCommandId(recentIds: string[], commandId: string, limit = 8): string[] {
  return [commandId, ...recentIds.filter((id) => id !== commandId)].slice(0, limit);
}

/**
 * Teclas do atalho para mostrar: "Mod" vira ⌘ no Mac e Ctrl nos outros; Alt vira ⌥ e Shift ⇧ no Mac.
 * Aceita também o texto do chrome.commands ("Alt+Shift+W", "⌥⇧W").
 */
export function formatShortcutKeys(shortcut: string, isMac: boolean): string[] {
  if (!shortcut.includes('+') && /[⌘⌥⇧⌃]/.test(shortcut)) return [...shortcut];
  return shortcut.split('+').filter(Boolean).map((key) => {
    if (key === 'Mod') return isMac ? '⌘' : 'Ctrl';
    if (isMac && key === 'Alt') return '⌥';
    if (isMac && key === 'Shift') return '⇧';
    if (isMac && (key === 'Ctrl' || key === 'MacCtrl')) return '⌃';
    if (key === 'Command') return '⌘';
    return key;
  });
}

/** Atalho da própria paleta: Ctrl+Shift+P (⌘⇧P no Mac). `code`: vale em qualquer layout de teclado. */
export function isCommandPaletteShortcut(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'key' | 'code'>): boolean {
  return (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && (event.code === 'KeyP' || event.key.toLowerCase() === 'p');
}
