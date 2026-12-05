/**
 * Escopo por domínio: a regra só vale quando a página aberta na aba (o documento de topo, não a
 * URL da requisição) é de um host que casa com o padrão.
 *
 * Regras do padrão (funções puras, sem dependência do navegador):
 * - Só o host, com porta opcional: `meusite.com`, `localhost:3000`, `127.0.0.1:8080`. Esquema e
 *   caminho colados por engano (`https://meusite.com/app`) são ignorados.
 * - Sem diferenciar maiúsculas.
 * - `*.meusite.com` casa com qualquer subdomínio (`app.meusite.com`, `a.b.meusite.com`) e também
 *   com o próprio `meusite.com`. `*` em outra posição vale qualquer sequência dentro do host
 *   (`app-*.meusite.com`). `*` sozinho casa com qualquer host.
 * - Sem porta no padrão = qualquer porta; com porta = só aquela (a porta padrão do esquema,
 *   80/443, conta como a porta da URL quando ela não aparece). Porta `*` = qualquer porta.
 */

export interface DomainPattern {
  host: string;
  /** Ausente = qualquer porta. */
  port?: string;
}

function escapeRegex(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** Tira esquema, caminho, query e espaços: `https://App.com:3000/x` → `app.com:3000`. */
export function normalizeDomainPattern(pattern: string): string {
  return pattern.trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^[^@]*@/, '');
}

/** Padrão em host e porta; vazio ou inválido = undefined. */
export function parseDomainPattern(pattern: string): DomainPattern | undefined {
  const normalized = normalizeDomainPattern(pattern);
  const parts = /^([^:\s]+)(?::(\d{1,5}|\*))?$/.exec(normalized);
  if (!parts) return undefined;
  const [, host, port] = parts;
  if (!/^[a-z0-9.*_-]+$/.test(host) || /^\.|\.\.|\.$/.test(host)) return undefined;
  return port && port !== '*' ? { host, port } : { host };
}

/** O padrão pode ser salvo? (não vazio e no formato host[:porta]). */
export function isDomainPatternValid(pattern: string): boolean {
  return parseDomainPattern(pattern) !== undefined;
}

function isHostMatching(host: string, patternHost: string): boolean {
  if (patternHost === '*') return true;
  if (!patternHost.includes('*')) return host === patternHost;
  // `*.exemplo.com` também vale para o próprio `exemplo.com`.
  if (patternHost.startsWith('*.') && host === patternHost.slice(2)) return true;
  const regex = new RegExp('^' + patternHost.split('*').map(escapeRegex).join('.*') + '$');
  return regex.test(host);
}

function getUrlPort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === 'https:' || url.protocol === 'wss:') return '443';
  if (url.protocol === 'http:' || url.protocol === 'ws:') return '80';
  return '';
}

/**
 * A página (URL do documento de topo da aba) está no escopo do padrão? URL sem host (about:,
 * chrome:, file:) ou padrão inválido = não está.
 */
export function isPageUrlInDomainScope(pageUrl: string | undefined, pattern: string): boolean {
  if (!pageUrl) return false;
  const parsedPattern = parseDomainPattern(pattern);
  if (!parsedPattern) return false;
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return false;
  }
  if (!url.hostname) return false;
  // URL guarda IPv6 entre colchetes; o padrão não aceita `:` no host, então IPv6 nunca casa.
  if (!isHostMatching(url.hostname.toLowerCase(), parsedPattern.host)) return false;
  return parsedPattern.port === undefined || parsedPattern.port === getUrlPort(url);
}

/**
 * Sugestão de padrão a partir de uma URL (aba atual ou cURL): o host com a porta, quando houver
 * porta explícita. Sem host (about:, chrome:) = vazio.
 */
export function getDomainPatternFromUrl(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (!/^(https?|wss?):$/.test(parsed.protocol) || !parsed.hostname) return '';
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return '';
  }
}

/**
 * Curinga sugerido para um host: `*.` + o domínio pai (`api.meusite.com` → `*.meusite.com`), em
 * qualquer porta. Sem lista de sufixos públicos: quando o pai parece um sufixo (`com.br`, `co.uk`)
 * ou o host já é o domínio (`meusite.com`), usa o próprio host. IP e localhost não têm curinga.
 */
export function getWildcardDomainPattern(pattern: string): string | undefined {
  const parsed = parseDomainPattern(pattern);
  if (!parsed || parsed.host.includes('*') || /^[\d.]+$/.test(parsed.host) || parsed.host === 'localhost') return undefined;
  const labels = parsed.host.split('.');
  const parent = labels.slice(1);
  const isParentLikeSuffix = parent.length < 2 || (parent.length === 2 && parent[0].length <= 3 && parent[1].length === 2);
  return `*.${(isParentLikeSuffix ? labels : parent).join('.')}`;
}
