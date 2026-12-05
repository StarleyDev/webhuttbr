/**
 * Eventos entre o content script ISOLATED (tem chrome.*) e o MAIN (roda junto do JS da página).
 * O `detail` vai como string JSON: objetos não atravessam a fronteira entre os mundos.
 */
const prefix = `webhuttbr:${__BUILD_ID__}`;

export const BRIDGE_EVENTS = {
  /** ISOLATED → MAIN: regras do motor "page" para esta aba. */
  rulesUpdated: `${prefix}:rules-updated`,
  /** MAIN → ISOLATED: o MAIN carregou e pede as regras (caso tenha perdido o primeiro envio). */
  rulesRequested: `${prefix}:rules-requested`,
  /** MAIN → ISOLATED: uma regra foi aplicada (vai para o log e o badge). */
  ruleHit: `${prefix}:rule-hit`,
  /** MAIN → ISOLATED: troca de fetch/XHR gravada pelo modo escuta. */
  exchangeCaptured: `${prefix}:exchange-captured`,
  /** MAIN → ISOLATED: conexão WebSocket/SSE (com as mensagens) gravada pelo modo escuta. */
  streamCaptured: `${prefix}:stream-captured`,
  /** MAIN → ISOLATED: mensagem do console ou erro não tratado, durante a gravação de sessão. */
  consoleCaptured: `${prefix}:console-captured`,
  /** MAIN → ISOLATED: rodar o código JS de uma regra (vai id da regra e dados, nunca o código). */
  scriptRunRequested: `${prefix}:script-run-requested`,
  /** ISOLATED → MAIN: resultado do código JS (body/status/headers ou o erro). */
  scriptRunCompleted: `${prefix}:script-run-completed`,
  /** MAIN → ISOLATED: chamada a um mock com memória (CRUD); quem responde é o service worker. */
  crudRequested: `${prefix}:crud-requested`,
  /** ISOLATED → MAIN: resposta do mock com memória. */
  crudCompleted: `${prefix}:crud-completed`,
  /** MAIN → ISOLATED: contar a chamada no limite da regra (429). */
  rateLimitRequested: `${prefix}:rate-limit-requested`,
  /** ISOLATED → MAIN: decisão do limite (segue ou 429). */
  rateLimitCompleted: `${prefix}:rate-limit-completed`,
  /** ISOLATED → MAIN: viagem no tempo desta aba (`{ config }`, null = desligada). */
  timeTravelUpdated: `${prefix}:time-travel-updated`,
  /** MAIN → ISOLATED: conteúdo atual do arquivo local da regra (vai id da regra e a chamada, nunca o arquivo). */
  liveFileRequested: `${prefix}:live-file-requested`,
  /** ISOLATED → MAIN: o conteúdo lido pelo service worker (ou nada: vale a cópia da regra). */
  liveFileCompleted: `${prefix}:live-file-completed`,
} as const;

interface OriginalBridgeApis {
  dispatchEvent: EventTarget['dispatchEvent'];
  CustomEvent: typeof CustomEvent;
  parseJson: typeof JSON.parse;
  stringifyJson: typeof JSON.stringify;
  applyFunction: typeof Reflect.apply;
}

/**
 * Cópias guardadas na primeira injeção, antes do JS da página rodar (document_start).
 * No mundo MAIN o site pode trocar document.dispatchEvent ou JSON.parse depois e ler o que
 * passa pela ponte; usando as cópias, ele não intercepta. Reinjeções reusam as mesmas cópias.
 */
function getOriginalBridgeApis(): OriginalBridgeApis {
  const key = Symbol.for('webhuttbr.originalBridgeApis');
  const scope = globalThis as unknown as Record<symbol, OriginalBridgeApis | undefined>;
  scope[key] ??= {
    dispatchEvent: EventTarget.prototype.dispatchEvent,
    CustomEvent: globalThis.CustomEvent,
    parseJson: JSON.parse,
    stringifyJson: JSON.stringify,
    applyFunction: Reflect.apply,
  };
  return scope[key]!;
}

const originalBridgeApis = getOriginalBridgeApis();

/** Dispara um evento da ponte no document (detail sempre em string JSON). */
export function dispatchBridgeEvent(name: string, detail?: unknown): void {
  const { applyFunction, dispatchEvent, CustomEvent: OriginalCustomEvent, stringifyJson } = originalBridgeApis;
  const init = detail === undefined ? {} : { detail: applyFunction(stringifyJson, JSON, [detail]) as string };
  applyFunction(dispatchEvent, document, [new OriginalCustomEvent(name, init)]);
}

/** Lê o detail de um evento da ponte; undefined se não for JSON válido. */
export function parseBridgeEventDetail<T>(event: Event): T | undefined {
  try {
    const { applyFunction, parseJson } = originalBridgeApis;
    return applyFunction(parseJson, JSON, [(event as CustomEvent<string>).detail]) as T;
  } catch {
    return undefined;
  }
}

/**
 * Marca que o script desta build já rodou neste mundo/frame. Evita rodar duas vezes quando
 * a injeção do manifest e a injeção nas abas abertas (ao instalar/atualizar) coincidem.
 */
export function isAlreadyInjected(world: 'main' | 'isolated'): boolean {
  const key = Symbol.for(`webhuttbr.injected.${world}`);
  const scope = globalThis as unknown as Record<symbol, string | undefined>;
  if (scope[key] === __BUILD_ID__) return true;
  scope[key] = __BUILD_ID__;
  return false;
}
