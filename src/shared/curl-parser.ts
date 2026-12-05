/**
 * cURL ↔ requisição. Lê os formatos "Copy as cURL" do Chrome (bash e cmd do Windows) e os
 * comandos escritos à mão; o caminho de volta (copiar como cURL bash e cmd) também fica aqui.
 * Os outros formatos de cópia (fetch, axios, HTTPie, PowerShell) estão em `request-snippets.ts`.
 */
import { t } from './i18n';
import type { CurlRequest, HeaderEntry } from './types';

export class CurlParseError extends Error {}

/**
 * O que o comando pedia e não dá para reproduzir aqui (o cURL leria um arquivo do disco): a
 * requisição sai sem essa parte e a tela avisa.
 */
export type CurlParseWarning = 'dataFile' | 'cookieFile' | 'formFile' | 'headerFile' | 'extraUrls';

export interface CurlParseResult {
  request: CurlRequest;
  warnings: CurlParseWarning[];
}

function decodeAnsiCEscape(text: string, index: number): { value: string; nextIndex: number } {
  const char = text[index];
  const simple: Record<string, string> = {
    n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '?': '?',
  };
  if (char in simple) return { value: simple[char], nextIndex: index + 1 };
  // \NNN: octal de 1 a 3 dígitos (um byte), como no bash.
  const octalMatch = /^[0-7]{1,3}/.exec(text.slice(index));
  if (octalMatch) return { value: String.fromCharCode(parseInt(octalMatch[0], 8) & 0xff), nextIndex: index + octalMatch[0].length };
  const hexMatch =
    char === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(text.slice(index + 1)) :
    char === 'u' ? /^[0-9a-fA-F]{1,4}/.exec(text.slice(index + 1)) :
    char === 'U' ? /^[0-9a-fA-F]{1,8}/.exec(text.slice(index + 1)) : null;
  if (hexMatch) {
    return { value: String.fromCodePoint(parseInt(hexMatch[0], 16)), nextIndex: index + 1 + hexMatch[0].length };
  }
  return { value: '\\' + (char ?? ''), nextIndex: index + 1 };
}

/**
 * Formato "Copy as cURL (cmd)" do Windows: argumentos entre ^"...^", com ^ antes de cada caractere
 * especial, " e \ escapados com \ (para o leitor de argumentos do MS CRT), "^ + quebra" continuando
 * o comando e "^ + duas quebras" sendo uma quebra dentro do valor. Também o formato antigo do
 * Chrome ("..." com ^\^" dentro).
 */
export function isWindowsCmdCurl(command: string): boolean {
  return /^\s*curl(?:\.exe)?\s+\^"/i.test(command) || /\s\^\r?\n/.test(command) || /\^\\\^"/.test(command);
}

/**
 * Converte o formato cmd para o bash: tira os ^ (escape do cmd) e deixa \" e \\ para o leitor
 * de aspas duplas, que nesse caso decodifica igual ao MS CRT.
 */
function convertWindowsCmdToBash(command: string): string {
  if (!isWindowsCmdCurl(command)) return command;
  return command
    .replace(/\^\r?\n\r?\n/g, '\n')
    .replace(/\^\r?\n/g, ' ')
    .replace(/\^([\s\S])/g, '$1');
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

/** "Nome: valor"; "Nome;" é o jeito do cURL de mandar um header vazio. "Nome:" (remover) não vira header. */
function parseHeaderLine(line: string): HeaderEntry | undefined {
  const emptyHeader = /^([^:;\s]+);\s*$/.exec(line);
  if (emptyHeader) return { name: emptyHeader[1], value: '' };
  const separator = line.indexOf(':');
  if (separator <= 0) return undefined;
  const value = line.slice(separator + 1).trim();
  if (!value) return undefined;
  return { name: line.slice(0, separator).trim(), value };
}

function setHeader(headers: HeaderEntry[], name: string, value: string): void {
  const existing = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  if (existing) existing.value = value;
  else headers.push({ name, value });
}

function hasHeader(headers: HeaderEntry[], name: string): boolean {
  return headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
}

/** Opções que recebem valor e não interessam para a requisição (são descartadas com o valor). */
const IGNORED_OPTIONS_WITH_VALUE = new Set([
  '-o', '--output', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '--retry', '--retry-delay', '--retry-max-time',
  '-x', '--proxy', '-U', '--proxy-user', '--noproxy', '--cacert', '--capath', '--cert', '-E', '--cert-type', '--key', '--key-type',
  '--pass', '--ciphers', '-c', '--cookie-jar', '--resolve', '--connect-to', '--limit-rate', '-T', '--upload-file', '-D',
  '--dump-header', '--trace', '--trace-ascii', '--stderr', '-K', '--config', '-C', '--continue-at', '--max-redirs',
  '--max-filesize', '--interface', '--dns-servers', '--doh-url', '--local-port', '--keepalive-time', '--expect100-timeout',
  '-Y', '--speed-limit', '-y', '--speed-time', '-z', '--time-cond', '--unix-socket', '--abstract-unix-socket', '--proto',
  '--proto-redir', '--tls-max', '--hsts', '--alt-svc', '--etag-save', '--etag-compare', '-Q', '--quote', '--aws-sigv4',
  '--happy-eyeballs-timeout-ms', '--parallel-max', '--create-file-mode', '--variable', '--sasl-authzid', '--service-name',
  '--output-dir', '--mail-from', '--mail-rcpt', '--ftp-port', '-P',
]);

const DATA_OPTIONS = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json']);

/** Opções curtas que aceitam o valor grudado (-XPOST, -H'a: b', -d'x'). */
const SHORT_OPTIONS_WITH_VALUE = /^-[XHdbuAeFrxoTmwEKCDU]./;

/** Lê um comando cURL e devolve a requisição equivalente (URL, método, headers e body). */
export function parseCurlCommand(command: string): CurlRequest {
  return parseCurlCommandWithWarnings(command).request;
}

/** Como `parseCurlCommand`, com a lista do que ficou de fora (arquivos do disco, URLs extras). */
export function parseCurlCommandWithWarnings(command: string): CurlParseResult {
  const args = splitShellArguments(command);
  if (!/^curl(?:\.exe)?$/i.test(args[0] ?? '')) throw new CurlParseError(t('curl.mustStartWithCurl'));

  let url = '';
  let method = '';
  let useGet = false;
  const headers: HeaderEntry[] = [];
  const dataParts: string[] = [];
  const formParts: string[] = [];
  const queryParts: string[] = [];
  const cookies: string[] = [];
  const warnings = new Set<CurlParseWarning>();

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
    if (SHORT_OPTIONS_WITH_VALUE.test(arg)) {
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
      const line = takeValue();
      if (line.startsWith('@')) warnings.add('headerFile');
      else {
        const header = parseHeaderLine(line);
        if (header) setHeader(headers, header.name, header.value);
      }
    } else if (DATA_OPTIONS.has(arg)) {
      let value = takeValue();
      // -d @arquivo lê do disco (--data-raw não): sem acesso ao arquivo, a parte fica de fora.
      if (value.startsWith('@') && arg !== '--data-raw' && arg !== '--data-urlencode') {
        warnings.add('dataFile');
        continue;
      }
      if (arg === '--data-urlencode') {
        const eq = value.indexOf('=');
        if (eq < 0 && value.includes('@')) {
          warnings.add('dataFile');
          continue;
        }
        value = eq >= 0 ? value.slice(0, eq + 1) + encodeURIComponent(value.slice(eq + 1)) : encodeURIComponent(value);
      }
      if (arg === '--json') {
        setHeader(headers, 'Content-Type', 'application/json');
        setHeader(headers, 'Accept', 'application/json');
      }
      dataParts.push(value);
    } else if (arg === '-F' || arg === '--form' || arg === '--form-string') {
      const value = takeValue();
      if (arg !== '--form-string' && /^[^=]*=[@<]/.test(value)) warnings.add('formFile');
      else formParts.push(value);
    } else if (arg === '-b' || arg === '--cookie') {
      const value = takeValue();
      // Sem "=", o cURL lê os cookies de um arquivo.
      if (value.includes('=')) cookies.push(value);
      else warnings.add('cookieFile');
    } else if (arg === '-A' || arg === '--user-agent') setHeader(headers, 'User-Agent', takeValue());
    else if (arg === '-e' || arg === '--referer') setHeader(headers, 'Referer', takeValue().replace(/;auto$/, ''));
    else if (arg === '-u' || arg === '--user') setHeader(headers, 'Authorization', 'Basic ' + encodeBase64Utf8(takeValue()));
    else if (arg === '--oauth2-bearer') setHeader(headers, 'Authorization', 'Bearer ' + takeValue());
    else if (arg === '-r' || arg === '--range') setHeader(headers, 'Range', 'bytes=' + takeValue());
    else if (arg === '--url-query') queryParts.push(takeValue());
    else if (arg === '--url') {
      const value = takeValue();
      if (url) warnings.add('extraUrls');
      else url = value;
    } else if (arg === '-G' || arg === '--get') useGet = true;
    else if (arg === '-I' || arg === '--head') method = 'HEAD';
    else if (IGNORED_OPTIONS_WITH_VALUE.has(arg)) {
      if (inlineValue === undefined) i++;
    } else if (arg.startsWith('-') && arg !== '-') {
      // Flags sem valor (--compressed, -k, -L, -s, -i, -v, -sSL...) não mudam a requisição.
    } else if (!url) url = arg;
    else warnings.add('extraUrls');
  }

  if (!url) throw new CurlParseError(t('curl.noUrl'));
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'http://' + url;
  if (cookies.length > 0) setHeader(headers, 'Cookie', cookies.join('; '));
  if (queryParts.length > 0) url += (url.includes('?') ? '&' : '?') + queryParts.join('&');

  let body: string | undefined;
  if (formParts.length > 0) {
    body = buildMultipartBody(formParts, headers);
  } else if (dataParts.length > 0) {
    const data = dataParts.join('&');
    if (useGet) {
      url += (url.includes('?') ? '&' : '?') + data;
    } else {
      body = data;
      if (!hasHeader(headers, 'content-type')) setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    }
  }

  if (!method) method = body !== undefined ? 'POST' : 'GET';
  return { request: { url, method, headers, body }, warnings: [...warnings] };
}

/** -u usuário:senha em Basic (UTF-8, como o cURL manda). */
function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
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

/** Caracteres que não ficam bem entre aspas simples (controle): vão como $'...' com escapes. */
const CONTROL_CHARACTERS = /[\0-\x1F\x7F]/;

/** Aspas do bash: '...' normalmente; $'...' com \n, \t, \uXXXX quando há caractere de controle. */
export function quoteForPosixShell(value: string): string {
  if (!CONTROL_CHARACTERS.test(value)) return "'" + value.replace(/'/g, `'\\''`) + "'";
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/[\0-\x1F\x7F]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return "$'" + escaped + "'";
}

/**
 * Aspas do cmd do Windows, iguais às do "Copy as cURL (cmd)" do Chrome: \ e " escapados para o
 * MS CRT, ^ antes do que o cmd interpretaria, %^ para não expandir variáveis e quebra de linha
 * como ^ + duas quebras.
 */
export function quoteForWindowsCmd(value: string): string {
  return '^"' + value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[^a-zA-Z0-9\s_\-:=+~'/.,?;()*`]/g, '^$&')
    .replace(/%(?=[a-zA-Z0-9_])/g, '%^')
    .replace(/\r?\n/g, '^\n\n') + '^"';
}

/** Linhas do comando: "curl URL" e depois cada opção com o valor ("-H 'a: b'"). */
function buildCurlLines(request: CurlRequest, quote: (value: string) => string): string[] {
  const lines = [`curl ${quote(request.url)}`];
  if (request.method !== 'GET' || request.body !== undefined) lines.push(`-X ${request.method}`);
  for (const header of request.headers) lines.push(`-H ${quote(`${header.name}: ${header.value}`)}`);
  if (request.body !== undefined) lines.push(`--data-raw ${quote(request.body)}`);
  return lines;
}

/** Caminho inverso: monta um comando cURL (bash) a partir da requisição (para copiar). */
export function buildCurlCommand(request: CurlRequest): string {
  return buildCurlLines(request, quoteForPosixShell).join(' \\\n  ');
}

/** O mesmo comando no formato do cmd do Windows (^ no fim da linha continua o comando). */
export function buildWindowsCmdCurlCommand(request: CurlRequest): string {
  return buildCurlLines(request, quoteForWindowsCmd).join(' ^\n  ');
}
