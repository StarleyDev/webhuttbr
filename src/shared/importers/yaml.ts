/**
 * Leitor de YAML pequeno, sem dependência, para os contratos OpenAPI/Swagger. Cobre o que esses
 * arquivos usam: mapas e listas em bloco (inclusive `- chave: valor`), listas e mapas em linha
 * (`[a, b]`, `{a: 1}`), textos com e sem aspas (também em várias linhas), blocos `|` e `>` com
 * `-`/`+`, comentários, `---`, âncoras (`&nome`), referências (`*nome`) e `<<: *base`.
 * Não cobre chaves complexas (`? `), vários documentos (lê só o primeiro) nem tags próprias
 * (`!!str` é ignorada). Erro de sintaxe lança `YamlParseError` com o número da linha.
 */

export class YamlParseError extends Error {}

interface Line {
  /** Número da linha no arquivo (1 = primeira), para a mensagem de erro. */
  number: number;
  indent: number;
  /** Texto sem a indentação (com o comentário, que sai só ao ler o valor). */
  text: string;
  /** Linha original inteira (blocos `|`/`>` precisam dos espaços). */
  raw: string;
}

/** Limite de aninhamento: um arquivo malicioso não estoura a pilha. */
const MAX_DEPTH = 200;

/** Posição do `#` que começa um comentário (fora de aspas, depois de espaço); -1 = sem comentário. */
function findCommentStart(text: string): number {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (quote === '"' && char === '\\') i++;
      else if (char === quote) {
        if (quote === "'" && text[i + 1] === "'") i++;
        else quote = '';
      }
    } else if (char === '"' || char === "'") {
      // Aspas só abrem um texto no começo de um valor (depois de espaço, `[`, `{`, `,` ou `:`).
      if (i === 0 || /[\s[{,:]/.test(text[i - 1])) quote = char;
    } else if (char === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return i;
    }
  }
  return -1;
}

function stripComment(text: string): string {
  const start = findCommentStart(text);
  return (start < 0 ? text : text.slice(0, start)).trimEnd();
}

/**
 * Posição do `:` que separa chave e valor (seguido de espaço ou fim), fora de aspas e de
 * colchetes; -1 = a linha não é `chave: valor`.
 */
function findKeySeparator(text: string): number {
  let i = 0;
  if (text[0] === '"' || text[0] === "'") {
    const quote = text[0];
    for (i = 1; i < text.length; i++) {
      if (quote === '"' && text[i] === '\\') i++;
      else if (text[i] === quote) {
        if (quote === "'" && text[i + 1] === "'") i++;
        else break;
      }
    }
    i++;
    const rest = text.slice(i);
    const match = /^\s*:(\s|$)/.exec(rest);
    return match ? i + rest.indexOf(':') : -1;
  }
  if (text[0] === '[' || text[0] === '{') return -1;
  for (; i < text.length; i++) {
    if (text[i] === '#' && i > 0 && /\s/.test(text[i - 1])) return -1;
    if (text[i] === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) return i;
  }
  return -1;
}

function isSequenceItem(text: string): boolean {
  return text === '-' || text.startsWith('- ') || text.startsWith('-\t');
}

function unquoteDouble(text: string, lineNumber: number): string {
  const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', b: '\b', f: '\f', ' ': ' ', e: '\x1b', N: '\u0085', _: ' ' };
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== '\\') {
      result += char;
      continue;
    }
    const next = text[++i];
    if (next === 'x' || next === 'u' || next === 'U') {
      const size = next === 'x' ? 2 : next === 'u' ? 4 : 8;
      const code = parseInt(text.slice(i + 1, i + 1 + size), 16);
      if (!Number.isFinite(code)) throw new YamlParseError(`YAML: escape inválido na linha ${lineNumber}`);
      result += String.fromCodePoint(code);
      i += size;
    } else if (next === '\n') {
      // Barra no fim da linha: junta sem espaço.
      while (text[i + 1] === ' ') i++;
    } else if (next !== undefined && next in ESCAPES) {
      result += ESCAPES[next];
    } else {
      throw new YamlParseError(`YAML: escape inválido na linha ${lineNumber}`);
    }
  }
  return result;
}

/** Texto em várias linhas (aspas ou sem aspas): quebra simples vira espaço; linha vazia, quebra. */
function foldLines(lines: string[]): string {
  let result = '';
  let pendingBreaks = 0;
  lines.forEach((line, index) => {
    const text = index === 0 ? line.trimEnd() : line.trim();
    if (index > 0 && text === '') {
      pendingBreaks++;
      return;
    }
    if (index > 0) result += pendingBreaks ? '\n'.repeat(pendingBreaks) : ' ';
    pendingBreaks = 0;
    result += text;
  });
  return result + '\n'.repeat(pendingBreaks);
}

/** Texto sem aspas: null, booleano, número ou texto (como o YAML 1.2 "core"). */
function resolvePlainScalar(text: string): unknown {
  const value = text.trim();
  if (value === '' || value === '~' || /^(null|Null|NULL)$/.test(value)) return null;
  if (/^(true|True|TRUE)$/.test(value)) return true;
  if (/^(false|False|FALSE)$/.test(value)) return false;
  if (/^[-+]?\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (/^0x[0-9a-fA-F]+$/.test(value)) return parseInt(value.slice(2), 16);
  if (/^0o[0-7]+$/.test(value)) return parseInt(value.slice(2), 8);
  if (/^[-+]?(\.\d+|\d+(\.\d*)?)([eE][-+]?\d+)?$/.test(value)) return Number(value);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(value)) return value.startsWith('-') ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(value)) return NaN;
  return value;
}

class YamlReader {
  private readonly lines: Line[];
  private index = 0;
  private readonly anchors = new Map<string, unknown>();

  constructor(text: string) {
    const rawLines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
    this.lines = [];
    let started = false;
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i];
      const trimmed = raw.trim();
      // Diretivas (`%YAML`) e o início do documento; o segundo `---` ou `...` encerram.
      if (!started && (trimmed.startsWith('%') || trimmed === '' || trimmed.startsWith('#'))) {
        this.lines.push({ number: i + 1, indent: 0, text: '', raw: '' });
        continue;
      }
      if (/^---(\s|$)/.test(raw)) {
        if (started) break;
        started = true;
        const rest = raw.slice(3).trim();
        this.lines.push({ number: i + 1, indent: 0, text: rest.startsWith('#') ? '' : rest, raw: rest });
        continue;
      }
      if (/^\.\.\.(\s|$)/.test(raw)) break;
      started = true;
      const indent = /^ */.exec(raw)![0].length;
      if (raw[indent] === '\t' && trimmed !== '') throw new YamlParseError(`YAML: tab na indentação, linha ${i + 1}`);
      this.lines.push({ number: i + 1, indent, text: raw.slice(indent).trimEnd(), raw });
    }
  }

  /** Próxima linha com conteúdo (pula vazias e só de comentário). */
  private peekLine(): Line | undefined {
    while (this.index < this.lines.length) {
      const line = this.lines[this.index];
      if (line.text !== '' && !line.text.startsWith('#')) return line;
      this.index++;
    }
    return undefined;
  }

  readDocument(): unknown {
    const first = this.peekLine();
    if (!first) return null;
    const value = this.readNode(first.indent, 0);
    const rest = this.peekLine();
    if (rest) throw new YamlParseError(`YAML: conteúdo inesperado na linha ${rest.number}`);
    return value;
  }

  /** Nó em bloco que começa na próxima linha, com indentação >= `minIndent`. */
  private readNode(minIndent: number, depth: number): unknown {
    if (depth > MAX_DEPTH) throw new YamlParseError('YAML: aninhamento profundo demais');
    const line = this.peekLine();
    if (!line || line.indent < minIndent) return null;
    if (isSequenceItem(line.text)) return this.readSequence(line.indent, depth);
    if (findKeySeparator(line.text) >= 0) return this.readMapping(line.indent, depth);
    this.index++;
    return this.readInlineValue(stripComment(line.text), line, line.indent - 1, depth);
  }

  private readSequence(indent: number, depth: number): unknown[] {
    const items: unknown[] = [];
    for (let line = this.peekLine(); line && line.indent === indent && isSequenceItem(line.text); line = this.peekLine()) {
      const rest = line.text.slice(1);
      const content = rest.trimStart();
      if (stripComment(content) === '') {
        this.index++;
        items.push(this.readNode(indent + 1, depth + 1));
        continue;
      }
      // `- chave: valor` e `- - item`: a linha vira um nó indentado na coluna do conteúdo.
      const column = indent + 1 + (rest.length - content.length);
      if (isSequenceItem(content) || findKeySeparator(content) >= 0) {
        this.lines[this.index] = { ...line, indent: column, text: content };
        items.push(this.readNode(column, depth + 1));
        continue;
      }
      this.index++;
      items.push(this.readInlineValue(stripComment(content), line, indent, depth));
    }
    return items;
  }

  private readMapping(indent: number, depth: number): Record<string, unknown> {
    const map: Record<string, unknown> = {};
    for (let line = this.peekLine(); line && line.indent === indent; line = this.peekLine()) {
      if (isSequenceItem(line.text)) break;
      const separator = findKeySeparator(line.text);
      if (separator < 0) throw new YamlParseError(`YAML: esperava "chave: valor" na linha ${line.number}`);
      const key = this.readKey(line.text.slice(0, separator).trim(), line.number);
      const valueText = stripComment(line.text.slice(separator + 1).trim());
      this.index++;
      let value: unknown;
      if (valueText === '' || /^&\S+$/.test(valueText) || /^!\S*$/.test(valueText)) {
        const anchor = /^&(\S+)$/.exec(valueText)?.[1];
        const next = this.peekLine();
        // `chave:` seguida de lista na mesma coluna também é permitido.
        if (next && (next.indent > indent || (next.indent === indent && isSequenceItem(next.text)))) {
          value = this.readNode(next.indent > indent ? indent + 1 : indent, depth + 1);
        } else {
          value = null;
        }
        if (anchor) this.anchors.set(anchor, value);
      } else {
        value = this.readInlineValue(valueText, line, indent, depth);
      }
      if (key === '<<') {
        const sources = Array.isArray(value) ? value : [value];
        for (const source of sources) {
          if (typeof source === 'object' && source !== null && !Array.isArray(source)) {
            for (const [name, item] of Object.entries(source)) if (!(name in map)) map[name] = item;
          }
        }
        continue;
      }
      map[key] = value;
    }
    return map;
  }

  private readKey(text: string, lineNumber: number): string {
    if (text.startsWith('"')) return unquoteDouble(text.slice(1, -1), lineNumber);
    if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
    return text;
  }

  /**
   * Valor depois de `chave:` ou `- `: âncora, referência, bloco `|`/`>`, lista/mapa em linha
   * (que pode continuar nas linhas seguintes), texto com aspas ou sem. `parentIndent` é a
   * coluna da chave/do hífen: as linhas de continuação precisam ficar mais à direita.
   */
  private readInlineValue(text: string, line: Line, parentIndent: number, depth: number): unknown {
    let value = text;
    const anchor = /^&(\S+)\s+/.exec(value);
    if (anchor) value = value.slice(anchor[0].length);
    value = value.replace(/^!\S*\s+/, '');
    let result: unknown;
    const alias = /^\*(\S+)$/.exec(value);
    if (alias) {
      if (!this.anchors.has(alias[1])) throw new YamlParseError(`YAML: âncora "${alias[1]}" não definida (linha ${line.number})`);
      result = this.anchors.get(alias[1]);
    } else if (/^[|>]/.test(value)) {
      result = this.readBlockScalar(value, line, parentIndent);
    } else if (value.startsWith('[') || value.startsWith('{')) {
      result = this.readFlowCollection(value, line, parentIndent, depth);
    } else if (value.startsWith('"') || value.startsWith("'")) {
      result = this.readQuotedScalar(value, line);
    } else {
      // Texto sem aspas pode continuar nas linhas seguintes, mais indentadas.
      const parts = [value];
      for (let next = this.lines[this.index]; next && (next.text === '' || (next.indent > parentIndent && !next.text.startsWith('#'))); next = this.lines[this.index]) {
        if (next.text !== '' && (findKeySeparator(next.text) >= 0 || isSequenceItem(next.text))) break;
        parts.push(stripComment(next.text));
        this.index++;
      }
      while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
      result = parts.length > 1 ? foldLines(parts) : resolvePlainScalar(value);
    }
    if (anchor) this.anchors.set(anchor[1], result);
    return result;
  }

  private readQuotedScalar(start: string, line: Line): string {
    const quote = start[0];
    const parts: string[] = [];
    let text = start.slice(1);
    let currentLine = line;
    for (;;) {
      const end = this.findClosingQuote(text, quote);
      if (end >= 0) {
        parts.push(text.slice(0, end));
        const rest = stripComment(text.slice(end + 1)).trim();
        if (rest !== '') throw new YamlParseError(`YAML: texto depois das aspas na linha ${currentLine.number}`);
        break;
      }
      parts.push(text);
      const next = this.lines[this.index];
      if (!next) throw new YamlParseError(`YAML: aspas sem fechar (linha ${line.number})`);
      this.index++;
      currentLine = next;
      text = next.raw.trim();
    }
    const joined = foldLines(parts);
    return quote === '"' ? unquoteDouble(joined, line.number) : joined.replace(/''/g, "'");
  }

  private findClosingQuote(text: string, quote: string): number {
    for (let i = 0; i < text.length; i++) {
      if (quote === '"' && text[i] === '\\') i++;
      else if (text[i] === quote) {
        if (quote === "'" && text[i + 1] === "'") i++;
        else return i;
      }
    }
    return -1;
  }

  private readBlockScalar(header: string, line: Line, parentIndent: number): string {
    const match = /^([|>])([-+]?)(\d?)([-+]?)\s*$/.exec(header);
    if (!match) throw new YamlParseError(`YAML: bloco inválido na linha ${line.number}`);
    const isLiteral = match[1] === '|';
    const chomping = match[2] || match[4];
    let blockIndent = match[3] ? parentIndent + Number(match[3]) : -1;
    const content: string[] = [];
    while (this.index < this.lines.length) {
      const next = this.lines[this.index];
      const isBlank = next.raw.trim() === '';
      if (!isBlank) {
        if (blockIndent < 0) blockIndent = next.indent;
        if (next.indent < blockIndent || next.indent <= parentIndent) break;
      }
      content.push(isBlank ? '' : next.raw.slice(blockIndent));
      this.index++;
    }
    let trailingBreaks = 0;
    while (content.length && content[content.length - 1] === '') {
      content.pop();
      trailingBreaks++;
    }
    let text: string;
    if (isLiteral) {
      text = content.join('\n');
    } else {
      // Dobrado: linhas seguidas viram uma com espaço; linha vazia vira quebra; linha mais
      // indentada mantém as quebras dela.
      text = '';
      content.forEach((part, index) => {
        if (index === 0) {
          text = part;
          return;
        }
        const previous = content[index - 1];
        if (part === '') text += '\n';
        else if (previous === '') text += part;
        else text += (/^\s/.test(part) || /^\s/.test(previous) ? '\n' : ' ') + part;
      });
    }
    if (content.length === 0) return chomping === '+' ? '\n'.repeat(trailingBreaks) : '';
    if (chomping === '-') return text;
    if (chomping === '+') return `${text}\n${'\n'.repeat(trailingBreaks)}`;
    return `${text}\n`;
  }

  /** `[...]`/`{...}` em linha; junta as linhas seguintes até fechar. */
  private readFlowCollection(start: string, line: Line, parentIndent: number, depth: number): unknown {
    let text = start;
    for (;;) {
      const parser = new FlowParser(text, line.number, (name) => {
        if (!this.anchors.has(name)) throw new YamlParseError(`YAML: âncora "${name}" não definida (linha ${line.number})`);
        return this.anchors.get(name);
      }, depth);
      const result = parser.parseComplete();
      if (result.complete) return result.value;
      const next = this.lines[this.index];
      if (!next || (next.text !== '' && next.indent <= parentIndent && !/^[\]}]/.test(next.text))) {
        throw new YamlParseError(`YAML: "${start[0]}" sem fechar (linha ${line.number})`);
      }
      this.index++;
      text += ` ${stripComment(next.text)}`;
    }
  }
}

/** Lista/mapa em linha: `[a, "b", {c: 1}]`. */
class FlowParser {
  private pos = 0;
  private isTruncated = false;

  constructor(
    private readonly text: string,
    private readonly lineNumber: number,
    private readonly resolveAlias: (name: string) => unknown,
    private readonly depth: number,
  ) {}

  parseComplete(): { complete: boolean; value?: unknown } {
    const value = this.parseValue(this.depth);
    if (this.isTruncated) return { complete: false };
    this.skipSpaces();
    if (this.pos < this.text.length) throw new YamlParseError(`YAML: texto depois de "]"/"}" na linha ${this.lineNumber}`);
    return { complete: true, value };
  }

  private skipSpaces(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) this.pos++;
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_DEPTH) throw new YamlParseError('YAML: aninhamento profundo demais');
    this.skipSpaces();
    const char = this.text[this.pos];
    if (char === undefined) {
      this.isTruncated = true;
      return null;
    }
    if (char === '[') return this.parseSequence(depth);
    if (char === '{') return this.parseMapping(depth);
    if (char === '"' || char === "'") return this.parseQuoted();
    if (char === '*') {
      const match = /^\*([^\s,\]}]+)/.exec(this.text.slice(this.pos));
      this.pos += match ? match[0].length : 1;
      return this.resolveAlias(match?.[1] ?? '');
    }
    return resolvePlainScalar(this.parsePlain(false));
  }

  private parsePlain(isKey: boolean): string {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === ',' || char === ']' || char === '}') break;
      if (char === ':' && (isKey || /[\s,\]}]/.test(this.text[this.pos + 1] ?? ' '))) break;
      this.pos++;
    }
    return this.text.slice(start, this.pos).trim();
  }

  private parseQuoted(): string {
    const quote = this.text[this.pos++];
    const start = this.pos;
    for (; this.pos < this.text.length; this.pos++) {
      const char = this.text[this.pos];
      if (quote === '"' && char === '\\') this.pos++;
      else if (char === quote) {
        if (quote === "'" && this.text[this.pos + 1] === "'") this.pos++;
        else break;
      }
    }
    if (this.pos >= this.text.length) {
      this.isTruncated = true;
      return '';
    }
    const raw = this.text.slice(start, this.pos++);
    return quote === '"' ? unquoteDouble(raw, this.lineNumber) : raw.replace(/''/g, "'");
  }

  private parseSequence(depth: number): unknown[] {
    this.pos++;
    const items: unknown[] = [];
    for (;;) {
      this.skipSpaces();
      if (this.pos >= this.text.length) {
        this.isTruncated = true;
        return items;
      }
      if (this.text[this.pos] === ']') {
        this.pos++;
        return items;
      }
      items.push(this.parseValue(depth + 1));
      if (this.isTruncated) return items;
      this.skipSpaces();
      if (this.text[this.pos] === ',') this.pos++;
      else if (this.text[this.pos] !== ']' && this.pos < this.text.length) {
        throw new YamlParseError(`YAML: esperava "," ou "]" na linha ${this.lineNumber}`);
      }
    }
  }

  private parseMapping(depth: number): Record<string, unknown> {
    this.pos++;
    const map: Record<string, unknown> = {};
    for (;;) {
      this.skipSpaces();
      if (this.pos >= this.text.length) {
        this.isTruncated = true;
        return map;
      }
      if (this.text[this.pos] === '}') {
        this.pos++;
        return map;
      }
      const keyChar = this.text[this.pos];
      const key = keyChar === '"' || keyChar === "'" ? this.parseQuoted() : this.parsePlain(true);
      if (this.isTruncated) return map;
      this.skipSpaces();
      let value: unknown = null;
      if (this.text[this.pos] === ':') {
        this.pos++;
        this.skipSpaces();
        if (this.text[this.pos] !== ',' && this.text[this.pos] !== '}') value = this.parseValue(depth + 1);
        if (this.isTruncated) return map;
      }
      map[key] = value;
      this.skipSpaces();
      if (this.text[this.pos] === ',') this.pos++;
      else if (this.text[this.pos] !== '}' && this.pos < this.text.length) {
        throw new YamlParseError(`YAML: esperava "," ou "}" na linha ${this.lineNumber}`);
      }
    }
  }
}

/** Lê o primeiro documento do texto YAML. Lança `YamlParseError` se a sintaxe estiver quebrada. */
export function parseYaml(text: string): unknown {
  return new YamlReader(text).readDocument();
}
