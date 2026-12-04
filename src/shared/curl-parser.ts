import { t } from './i18n';
import type { CurlRequest, HeaderEntry } from './types';

export class CurlParseError extends Error {}

function decodeAnsiCEscape(text: string, index: number): { value: string; nextIndex: number } {
  const char = text[index];
  const simple: Record<string, string> = {
    n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v', '?': '?',
  };
  if (char in simple) return { value: simple[char], nextIndex: index + 1 };
  const hexMatch =
    char === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(text.slice(index + 1)) :
    char === 'u' ? /^[0-9a-fA-F]{1,4}/.exec(text.slice(index + 1)) :
    char === 'U' ? /^[0-9a-fA-F]{1,8}/.exec(text.slice(index + 1)) : null;
  if (hexMatch) {
    return { value: String.fromCodePoint(parseInt(hexMatch[0], 16)), nextIndex: index + 1 + hexMatch[0].length };
  }
  return { value: '\\' + char, nextIndex: index + 1 };
}

/** Converte o formato "Copy as cURL (cmd)" do Windows (escapes com ^) para o formato bash. */
function convertWindowsCmdToBash(command: string): string {
  if (!/\^"/.test(command) && !/\^\r?\n/.test(command)) return command;
  return command
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^(.)/g, '$1')
    .replace(/\\"/g, '"');
}

/** Divide o comando em argumentos como o bash faria (aspas simples, duplas, $'...' e \). */
export function splitShellArguments(command: string): string[] {
  const text = convertWindowsCmdToBash(command).trim();
  const args: string[] = [];
  let current = '';
  let hasToken = false;
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      i += text[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) args.push(current);
      current = '';
      hasToken = false;
      i++;
      continue;
    }
    hasToken = true;

    if (char === '$' && text[i + 1] === "'") {
      i += 2;
      while (i < text.length && text[i] !== "'") {
        if (text[i] === '\\') {
          const decoded = decodeAnsiCEscape(text, i + 1);
          current += decoded.value;
          i = decoded.nextIndex;
        } else {
          current += text[i++];
        }
      }
      if (i >= text.length) throw new CurlParseError(t('curl.ansiQuoteOpen'));
      i++;
      continue;
    }
    if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) throw new CurlParseError(t('curl.singleQuoteOpen'));
      current += text.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && /["\\$`\n]/.test(text[i + 1] ?? '')) {
          if (text[i + 1] !== '\n') current += text[i + 1];
          i += 2;
        } else {
          current += text[i++];
        }
      }
      if (i >= text.length) throw new CurlParseError(t('curl.doubleQuoteOpen'));
      i++;
      continue;
    }
    if (char === '\\') {
      current += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    current += char;
    i++;
  }
  if (hasToken) args.push(current);
  return args;
}

function parseHeaderLine(line: string): HeaderEntry | undefined {
  const separator = line.indexOf(':');
  if (separator <= 0) return undefined;
  return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() };
}

function setHeader(headers: HeaderEntry[], name: string, value: string): void {
  const existing = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  if (existing) existing.value = value;
  else headers.push({ name, value });
}

/** Opções que recebem valor e não interessam para a requisição (são descartadas). */
const IGNORED_OPTIONS_WITH_VALUE = new Set([
  '-o', '--output', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '--retry', '-x', '--proxy',
  '--cacert', '--cert', '--key', '-c', '--cookie-jar', '--resolve', '--limit-rate', '-T', '--upload-file',
]);

const DATA_OPTIONS = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json']);

/** Lê um comando cURL e devolve a requisição equivalente (URL, método, headers e body). */
export function parseCurlCommand(command: string): CurlRequest {
  const args = splitShellArguments(command);
  if (args[0]?.toLowerCase() !== 'curl') throw new CurlParseError(t('curl.mustStartWithCurl'));

  let url = '';
  let method = '';
  let useGet = false;
  const headers: HeaderEntry[] = [];
  const dataParts: string[] = [];
  const formParts: string[] = [];

  const readValue = (index: number, option: string): string => {
    const value = args[index + 1];
    if (value === undefined) throw new CurlParseError(t('curl.optionWithoutValue', { option }));
    return value;
  };

  for (let i = 1; i < args.length; i++) {
    let arg = args[i];
    let inlineValue: string | undefined;

    // --opcao=valor
    if (arg.startsWith('--') && arg.includes('=')) {
      inlineValue = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    // -XPOST, -H'...' (opção curta grudada no valor)
    if (/^-[XHdbuAeF]./.test(arg)) {
      inlineValue = arg.slice(2);
      arg = arg.slice(0, 2);
    }
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = readValue(i, arg);
      i++;
      return value;
    };

    if (arg === '-X' || arg === '--request') method = takeValue().toUpperCase();
    else if (arg === '-H' || arg === '--header') {
      const header = parseHeaderLine(takeValue());
      if (header) setHeader(headers, header.name, header.value);
    } else if (DATA_OPTIONS.has(arg)) {
      let value = takeValue();
      if (arg === '--data-urlencode') {
        const eq = value.indexOf('=');
        value = eq >= 0 ? value.slice(0, eq + 1) + encodeURIComponent(value.slice(eq + 1)) : encodeURIComponent(value);
      }
      if (arg === '--json') {
        setHeader(headers, 'Content-Type', 'application/json');
        setHeader(headers, 'Accept', 'application/json');
      }
      dataParts.push(value);
    } else if (arg === '-F' || arg === '--form') formParts.push(takeValue());
    else if (arg === '-b' || arg === '--cookie') setHeader(headers, 'Cookie', takeValue());
    else if (arg === '-A' || arg === '--user-agent') setHeader(headers, 'User-Agent', takeValue());
    else if (arg === '-e' || arg === '--referer') setHeader(headers, 'Referer', takeValue());
    else if (arg === '-u' || arg === '--user') setHeader(headers, 'Authorization', 'Basic ' + btoa(takeValue()));
    else if (arg === '--url') url = takeValue();
    else if (arg === '-G' || arg === '--get') useGet = true;
    else if (arg === '-I' || arg === '--head') method = 'HEAD';
    else if (IGNORED_OPTIONS_WITH_VALUE.has(arg)) {
      if (inlineValue === undefined) i++;
    } else if (arg.startsWith('-')) {
      // Flags sem valor (--compressed, -k, -L, -s, -i, -v...) não mudam a requisição.
    } else if (!url) url = arg;
  }

  if (!url) throw new CurlParseError(t('curl.noUrl'));
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;

  let body: string | undefined;
  if (formParts.length > 0) {
    body = buildMultipartBody(formParts, headers);
  } else if (dataParts.length > 0) {
    const data = dataParts.join('&');
    if (useGet) {
      url += (url.includes('?') ? '&' : '?') + data;
    } else {
      body = data;
      if (!headers.some((h) => h.name.toLowerCase() === 'content-type')) {
        setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      }
    }
  }

  if (!method) method = body !== undefined ? 'POST' : 'GET';
  return { url, method, headers, body };
}

/** -F campo=valor vira um corpo multipart/form-data (arquivos @ não são suportados). */
function buildMultipartBody(formParts: string[], headers: HeaderEntry[]): string {
  const boundary = '----WebHuttBoundary' + Math.random().toString(16).slice(2);
  const lines: string[] = [];
  for (const part of formParts) {
    const eq = part.indexOf('=');
    const name = eq >= 0 ? part.slice(0, eq) : part;
    const value = eq >= 0 ? part.slice(eq + 1) : '';
    lines.push(`--${boundary}`, `Content-Disposition: form-data; name="${name}"`, '', value);
  }
  lines.push(`--${boundary}--`, '');
  setHeader(headers, 'Content-Type', `multipart/form-data; boundary=${boundary}`);
  return lines.join('\r\n');
}

function quoteForShell(value: string): string {
  return "'" + value.replace(/'/g, `'\\''`) + "'";
}

/** Caminho inverso: monta um comando cURL a partir da requisição (para copiar). */
export function buildCurlCommand(request: CurlRequest): string {
  const parts = ['curl', quoteForShell(request.url)];
  if (request.method !== 'GET' || request.body !== undefined) parts.push('-X', request.method);
  for (const header of request.headers) parts.push('-H', quoteForShell(`${header.name}: ${header.value}`));
  if (request.body !== undefined) parts.push('--data-raw', quoteForShell(request.body));
  return parts.join(' \\\n  ');
}
