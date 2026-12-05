/**
 * Erro de sintaxe JSON com a posição, para o lint do editor de código (sublinha a linha do erro).
 * As variáveis {{…}} não contam como erro: cada uma vira um número do mesmo tamanho antes de
 * conferir, então as posições do texto original continuam valendo.
 */

export interface JsonSyntaxError {
  /** Posição (índice no texto) onde o erro começa. */
  from: number;
  /** Posição onde o destaque termina (pelo menos 1 caractere quando há texto). */
  to: number;
  message: string;
}

const TEMPLATE_PATTERN = /\{\{[^{}]*\}\}/g;

/** Troca cada {{…}} por um número do mesmo tamanho (`1000…`): vale como valor e como texto dentro de aspas. */
export function replaceTemplatesKeepingPositions(text: string): string {
  return text.replace(TEMPLATE_PATTERN, (match) => `1${'0'.repeat(match.length - 1)}`);
}

/** O texto parece JSON (começa com `{` ou `[`)? Só então o lint de JSON vale. */
export function isJsonLikeText(text: string): boolean {
  return /^\s*[[{]/.test(text);
}

/**
 * Posição do erro a partir da mensagem do JSON.parse: o V8 diz "at position N" (e às vezes
 * "(line L column C)"); "Unexpected end of JSON input" = fim do texto.
 */
export function getJsonErrorPosition(message: string, text: string): number {
  const position = /position (\d+)/.exec(message);
  if (position) return Math.min(Number(position[1]), text.length);
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  if (lineColumn) {
    const lines = text.split('\n');
    const line = Math.min(Number(lineColumn[1]), lines.length);
    const before = lines.slice(0, line - 1).reduce((sum, current) => sum + current.length + 1, 0);
    return Math.min(before + Number(lineColumn[2]) - 1, text.length);
  }
  return text.length;
}

/**
 * Onde o JSON quebra, por uma varredura própria: o V8 nem sempre diz a posição ("Unexpected token ','
 * … is not valid JSON"). Devolve o índice do primeiro caractere inválido (o fim do texto se faltou
 * algo) ou -1 se a varredura não achou erro.
 */
export function findJsonErrorPosition(text: string): number {
  let index = 0;
  const skipSpaces = () => {
    while (index < text.length && /\s/.test(text[index])) index++;
  };
  const fail = (): never => {
    throw new JsonScanError(Math.min(index, text.length));
  };
  const readString = () => {
    index++; // aspas de abertura
    while (index < text.length && text[index] !== '"') {
      if (text[index] === '\n') fail();
      index += text[index] === '\\' ? 2 : 1;
    }
    if (index >= text.length) fail();
    index++;
  };
  const readValue = (): void => {
    skipSpaces();
    const char = text[index];
    if (char === '{' || char === '[') {
      const isObject = char === '{';
      const close = isObject ? '}' : ']';
      index++;
      skipSpaces();
      if (text[index] === close) {
        index++;
        return;
      }
      for (;;) {
        if (isObject) {
          skipSpaces();
          if (text[index] !== '"') fail();
          readString();
          skipSpaces();
          if (text[index] !== ':') fail();
          index++;
        }
        readValue();
        skipSpaces();
        if (text[index] === ',') {
          index++;
          continue;
        }
        if (text[index] === close) {
          index++;
          return;
        }
        fail();
      }
    }
    if (char === '"') {
      readString();
      return;
    }
    const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(index, index + 400));
    if (!literal) fail();
    index += literal![0].length;
  };
  try {
    readValue();
    skipSpaces();
    return index < text.length ? index : -1;
  } catch (error) {
    if (error instanceof JsonScanError) return error.position;
    throw error;
  }
}

class JsonScanError extends Error {
  constructor(readonly position: number) {
    super(`JSON error at ${position}`);
  }
}

/** Erro de sintaxe do JSON (ignorando {{…}}), ou undefined se for válido, vazio ou não parecer JSON. */
export function getJsonSyntaxError(text: string): JsonSyntaxError | undefined {
  if (!isJsonLikeText(text)) return undefined;
  try {
    JSON.parse(replaceTemplatesKeepingPositions(text));
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const scanned = findJsonErrorPosition(replaceTemplatesKeepingPositions(text));
    const from = scanned >= 0 ? scanned : getJsonErrorPosition(message, text);
    // Destaca o caractere do erro; no fim do texto, o último caractere.
    const start = from >= text.length ? Math.max(0, text.length - 1) : from;
    return { from: start, to: Math.min(text.length, start + 1), message };
  }
}

/** Linha (a partir de 1) de uma posição do texto. */
export function getLineNumberAt(text: string, position: number): number {
  let line = 1;
  for (let index = 0; index < position && index < text.length; index++) {
    if (text[index] === '\n') line++;
  }
  return line;
}
