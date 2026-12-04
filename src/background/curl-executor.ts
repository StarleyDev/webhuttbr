import type { CurlExecutionResult, CurlRequest, HeaderEntry } from '../shared/types';

/**
 * Headers que o fetch não deixa definir (forbidden headers). Os que importam para
 * reproduzir o cURL são aplicados por uma regra temporária do declarativeNetRequest.
 */
const HEADERS_SET_BY_DNR = new Set(['cookie', 'origin', 'referer', 'user-agent']);
const HEADERS_DROPPED = new Set([
  'host', 'connection', 'content-length', 'accept-encoding', 'keep-alive', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'expect', 'date', 'via',
]);

/** Ids reservados para as regras DNR temporárias do executor de cURL. */
const DNR_RULE_ID = 9_000_001;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Uma execução por vez: a regra DNR temporária vale por domínio, não por requisição. */
let executionQueue: Promise<unknown> = Promise.resolve();

function isTextContentType(contentType: string): boolean {
  return /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|.*\+json|.*\+xml))/i.test(contentType)
    || contentType === '';
}

async function applyForbiddenHeadersRule(url: string, headers: HeaderEntry[]): Promise<boolean> {
  const forbidden = headers.filter((h) => HEADERS_SET_BY_DNR.has(h.name.toLowerCase()));
  if (forbidden.length === 0) return false;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [DNR_RULE_ID],
    addRules: [{
      id: DNR_RULE_ID,
      priority: 1,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        requestHeaders: forbidden.map((h) => ({
          header: h.name,
          operation: chrome.declarativeNetRequest.HeaderOperation.SET,
          value: h.value,
        })),
      },
      condition: {
        requestDomains: [new URL(url).hostname],
        // Só requisições da própria extensão: fora de abas e iniciadas por ela (não por outra extensão).
        tabIds: [chrome.tabs.TAB_ID_NONE],
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: [
          chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
          chrome.declarativeNetRequest.ResourceType.OTHER,
        ],
      },
    }],
  });
  return true;
}

async function removeForbiddenHeadersRule(): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DNR_RULE_ID] }).catch(() => undefined);
}

async function runCurlRequest(request: CurlRequest): Promise<CurlExecutionResult> {
  const startedAt = performance.now();
  const fetchHeaders = request.headers.filter((h) => {
    const name = h.name.toLowerCase();
    return !HEADERS_SET_BY_DNR.has(name) && !HEADERS_DROPPED.has(name) && !name.startsWith('sec-');
  });

  let usedDnr = false;
  try {
    usedDnr = await applyForbiddenHeadersRule(request.url, request.headers);
    const response = await fetch(request.url, {
      method: request.method,
      headers: fetchHeaders.map((h) => [h.name, h.value] as [string, string]),
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      // Cookies vêm do próprio cURL (header Cookie), para a execução ser reproduzível.
      credentials: 'omit',
      redirect: 'follow',
      cache: 'no-store',
    });

    const headers: HeaderEntry[] = [];
    response.headers.forEach((value, name) => headers.push({ name, value }));
    const contentType = response.headers.get('content-type') ?? '';
    const buffer = await response.arrayBuffer();

    let body = '';
    let isBinary = !isTextContentType(contentType);
    if (!isBinary) {
      try {
        body = new TextDecoder('utf-8', { fatal: true }).decode(buffer.slice(0, MAX_BODY_BYTES));
      } catch {
        isBinary = true;
      }
    }
    if (isBinary) body = '';

    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers,
      body,
      isBinary,
      isTruncated: !isBinary && buffer.byteLength > MAX_BODY_BYTES,
      totalBytes: buffer.byteLength,
      contentType,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      ok: false, status: 0, statusText: '', headers: [], body: '', isBinary: false,
      isTruncated: false, totalBytes: 0, contentType: '',
      durationMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (usedDnr) await removeForbiddenHeadersRule();
  }
}

/** Executa a requisição importada do cURL a partir do service worker (sem CORS da página). */
export function executeCurlRequest(request: CurlRequest): Promise<CurlExecutionResult> {
  const execution = executionQueue.then(() => runCurlRequest(request));
  executionQueue = execution.catch(() => undefined);
  return execution;
}
