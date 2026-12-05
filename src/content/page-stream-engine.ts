/**
 * Motor página para WebSocket e Server-Sent Events: troca window.WebSocket e window.EventSource
 * por construtores compatíveis. Com uma regra `stream` que casa a URL, simula a conexão (mock)
 * ou conecta de verdade e altera as mensagens recebidas (modify); sem regra, devolve o objeto
 * nativo do construtor original.
 *
 * Os objetos simulados herdam do protótipo nativo (`instanceof WebSocket` continua valendo) e
 * guardam o estado num WeakMap; getters e métodos caem no nativo quando o objeto não é nosso
 * (ex.: subclasse da página construída sem regra).
 */
import {
  applyIncomingStreamAction,
  resolveWebSocketUrl,
  startStreamMessagePlayback,
} from '../shared/stream-mock';
import type { BodyAction, PageEngineRule, StreamMock } from '../shared/types';
import type { StreamConnectionRecorder } from './page-stream-capture';

export interface StreamEngineContext {
  /** As regras da aba já chegaram? */
  isRulesLoaded: () => boolean;
  /** Resolve quando as regras chegam (ou no tempo máximo de espera). */
  rulesReady: Promise<void>;
  /** Regra `stream` do protocolo que casa a URL (já conta a aplicação). undefined = sem regra. */
  findStreamRuleAndRegisterHit: (url: string, protocol: StreamMock['protocol']) => PageEngineRule | undefined;
  reportStreamRuleHit: (rule: PageEngineRule, url: string, status: number) => void;
  warnStreamRuleFailure: (rule: PageEngineRule | undefined, url: string, error: unknown) => void;
  /**
   * Escuta ativa na aba: as conexões passam pelo objeto substituto (mesmo sem regra) para gravar as
   * mensagens. Só vale depois que as regras chegaram.
   */
  isStreamCaptureActive: () => boolean;
  /** Gravador da conexão (chamado só com a escuta ativa). */
  createStreamRecorder: (url: string, protocol: StreamMock['protocol'], rule: PageEngineRule | undefined) => StreamConnectionRecorder;
}

interface OriginalStreamApis {
  WebSocket?: typeof WebSocket;
  EventSource?: typeof EventSource;
}

/** Construtores nativos, guardados na primeira injeção (reinjeção não empilha o patch). */
function getOriginalStreamApis(): OriginalStreamApis {
  const key = Symbol.for('webhuttbr.originalStreamApis');
  const scope = window as unknown as Record<symbol, OriginalStreamApis | undefined>;
  scope[key] ??= { WebSocket: window.WebSocket, EventSource: window.EventSource };
  return scope[key]!;
}

type EventHandler = ((this: EventTarget, event: Event) => unknown) | null;
type AnyFunction = (...args: unknown[]) => unknown;
/** Construtor nativo ou `new.target` (Reflect.construct aceita qualquer construtor). */
type AnyConstructor = Function & { prototype: object };

/** `on<tipo>` como no nativo: um handler por tipo, chamado pelo listener registrado na criação. */
function installEventHandlerListeners(target: EventTarget, handlers: Map<string, EventHandler>, types: string[]): void {
  for (const type of types) {
    EventTarget.prototype.addEventListener.call(target, type, (event) => {
      const handler = handlers.get(type);
      if (typeof handler === 'function') handler.call(target, event);
    });
  }
}

/**
 * Define no protótipo falso um getter (e setter) que usa o estado do objeto simulado e, sem
 * estado (objeto nativo), o descritor original.
 */
function defineStateAccessor<S>(
  prototype: object,
  originalPrototype: object,
  states: WeakMap<object, S>,
  name: string,
  read: (state: S) => unknown,
  write?: (state: S, value: unknown) => void,
): void {
  const original = Object.getOwnPropertyDescriptor(originalPrototype, name);
  Object.defineProperty(prototype, name, {
    configurable: true,
    enumerable: true,
    get(this: object) {
      const state = states.get(this);
      return state ? read(state) : original?.get?.call(this);
    },
    set: write || original?.set
      ? function (this: object, value: unknown) {
          const state = states.get(this);
          if (state && write) write(state, value);
          else original?.set?.call(this, value);
        }
      : undefined,
  });
}

/** Método do protótipo falso: no objeto simulado chama `run`; no nativo, o método original. */
function defineStateMethod<S>(
  prototype: object,
  originalPrototype: object,
  states: WeakMap<object, S>,
  name: string,
  run: (target: EventTarget, state: S, args: unknown[]) => unknown,
): void {
  const original = (originalPrototype as Record<string, unknown>)[name] as AnyFunction | undefined;
  Object.defineProperty(prototype, name, {
    configurable: true,
    writable: true,
    value: { [name](this: EventTarget, ...args: unknown[]) {
      const state = states.get(this);
      return state ? run(this, state, args) : original?.apply(this, args);
    } }[name],
  });
}

/**
 * Construtor substituto: `decide` devolve o objeto (nativo ou simulado). Mantém nome, constantes,
 * protótipo e `instanceof` (vale para objetos nativos e simulados).
 */
function buildReplacementConstructor(
  name: string,
  Original: AnyConstructor,
  prototype: object,
  constants: Record<string, number>,
  decide: (newTarget: AnyConstructor, args: unknown[]) => object,
): unknown {
  const Replacement = function (this: unknown, ...args: unknown[]) {
    if (!new.target) throw new TypeError(`Failed to construct '${name}': Please use the 'new' operator, this DOM object constructor cannot be called as a function.`);
    return decide(new.target as AnyConstructor, args);
  };
  Object.defineProperty(Replacement, 'name', { value: name });
  Object.defineProperty(Replacement, 'length', { value: 1 });
  Object.defineProperty(Replacement, 'prototype', { value: prototype, writable: false });
  Object.defineProperty(prototype, 'constructor', { value: Replacement, configurable: true, writable: true });
  for (const [key, value] of Object.entries(constants)) {
    Object.defineProperty(Replacement, key, { value, enumerable: true });
  }
  Object.defineProperty(Replacement, Symbol.hasInstance, {
    value: (value: unknown) => Object.prototype.isPrototypeOf.call(Original.prototype, value as object),
  });
  return Replacement;
}

/** Cria o objeto nativo (sem regra), respeitando subclasse da página (`class X extends WebSocket`). */
function constructOriginal(Original: AnyConstructor, Replacement: unknown, newTarget: AnyConstructor, args: unknown[]): object {
  return Reflect.construct(Original, args, newTarget === Replacement ? Original : newTarget) as object;
}

/** Escuta ativa? Erro na consulta = não grava (a conexão segue nativa). */
function isCapturingSafely(context: StreamEngineContext): boolean {
  try {
    return context.isStreamCaptureActive();
  } catch {
    return false;
  }
}

/** Gravador da conexão quando a escuta está ativa; falha ao criar = sem gravação. */
function createRecorderIfCapturing(
  context: StreamEngineContext,
  url: string,
  protocol: StreamMock['protocol'],
  rule: PageEngineRule | undefined,
): StreamConnectionRecorder | undefined {
  if (!isCapturingSafely(context)) return undefined;
  try {
    return context.createStreamRecorder(url, protocol, rule);
  } catch {
    return undefined;
  }
}

/** Texto da mensagem recebida com a ação da regra; se a ação falhar, segue o original. */
function transformIncomingData(data: string, action: BodyAction | undefined, rule: PageEngineRule, url: string, context: StreamEngineContext): string {
  try {
    return applyIncomingStreamAction(data, action);
  } catch (error) {
    context.warnStreamRuleFailure(rule, url, error);
    return data;
  }
}

// ───────────────────────────── WebSocket ─────────────────────────────

const WEBSOCKET_CONSTANTS = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

interface SocketState {
  url: string;
  origin: string;
  requestedProtocols: string[];
  readyState: number;
  protocol: string;
  binaryType: BinaryType;
  handlers: Map<string, EventHandler>;
  /** pending = esperando as regras; mock = simulado; real = conexão de verdade (modify ou sem regra). */
  connection: 'pending' | 'mock' | 'real';
  real?: WebSocket;
  stopPlayback?: () => void;
  /** Mensagens que a página enviou num mock: guardadas (as últimas) e não enviadas a ninguém. */
  sentMessages: unknown[];
  isClosedWhilePending: boolean;
  /** Escuta ativa: grava abertura, mensagens e fechamento. */
  recorder?: StreamConnectionRecorder;
}

const SENT_MESSAGES_KEPT = 100;

function createWebSocketReplacement(Original: typeof WebSocket, context: StreamEngineContext): typeof WebSocket {
  const states = new WeakMap<object, SocketState>();
  const prototype = Object.create(Original.prototype) as object;
  const dispatch = (target: EventTarget, event: Event) => EventTarget.prototype.dispatchEvent.call(target, event);

  function dispatchCloseEvent(target: EventTarget, code: number, reason: string, wasClean: boolean): void {
    dispatch(target, new CloseEvent('close', { code, reason, wasClean }));
  }

  /** Conexão simulada derrubada antes de abrir (como o nativo: error e close 1006). */
  function failBeforeOpen(target: EventTarget, state: SocketState): void {
    state.readyState = 3;
    state.recorder?.recordClose(1006);
    dispatch(target, new Event('error'));
    dispatchCloseEvent(target, 1006, '', false);
  }

  function closeMockSocket(target: EventTarget, state: SocketState, code: number, reason: string): void {
    if (state.readyState >= 2) return;
    state.stopPlayback?.();
    if (state.readyState === 0) {
      failBeforeOpen(target, state);
      return;
    }
    state.readyState = 2;
    setTimeout(() => {
      state.readyState = 3;
      state.recorder?.recordClose(code);
      dispatchCloseEvent(target, code, reason, true);
    }, 0);
  }

  function startMockSocket(target: EventTarget, state: SocketState, rule: PageEngineRule, stream: StreamMock): void {
    state.connection = 'mock';
    setTimeout(() => {
      if (state.readyState !== 0) return;
      state.readyState = 1;
      state.protocol = state.requestedProtocols[0] ?? '';
      context.reportStreamRuleHit(rule, state.url, 101);
      state.recorder?.recordOpen();
      dispatch(target, new Event('open'));
      if (state.readyState !== 1) return;
      state.stopPlayback = startStreamMessagePlayback(stream, {
        onMessage: (message) => {
          if (state.readyState !== 1) return;
          state.recorder?.recordMessage('in', message.data);
          dispatch(target, new MessageEvent('message', { data: message.data, origin: state.origin }));
        },
        onFinished: () => {
          if (stream.closeAfter && !stream.loop) closeMockSocket(target, state, 1000, '');
        },
      });
    }, 0);
  }

  /** Conexão de verdade: repassa os eventos e, com regra de modify, altera as mensagens de texto. */
  function startRealSocket(target: EventTarget, state: SocketState, rule: PageEngineRule | undefined): void {
    const real = new Original(state.url, state.requestedProtocols);
    real.binaryType = state.binaryType;
    state.real = real;
    state.connection = 'real';
    const incoming = rule?.stream?.behavior === 'modify' ? rule.stream.incoming : undefined;
    real.addEventListener('open', () => {
      if (rule) context.reportStreamRuleHit(rule, state.url, 101);
      state.recorder?.recordOpen();
      dispatch(target, new Event('open'));
    });
    real.addEventListener('error', () => dispatch(target, new Event('error')));
    real.addEventListener('close', (event) => {
      state.recorder?.recordClose(event.code);
      dispatchCloseEvent(target, event.code, event.reason, event.wasClean);
    });
    real.addEventListener('message', (event) => {
      const data = rule && typeof event.data === 'string' ? transformIncomingData(event.data, incoming, rule, state.url, context) : event.data;
      state.recorder?.recordMessage('in', data);
      dispatch(target, new MessageEvent('message', { data, origin: event.origin, lastEventId: event.lastEventId }));
    });
  }

  function connectSocket(target: EventTarget, state: SocketState, rule: PageEngineRule | undefined): void {
    if (state.isClosedWhilePending) {
      failBeforeOpen(target, state);
      return;
    }
    state.recorder = createRecorderIfCapturing(context, state.url, 'websocket', rule);
    const stream = rule?.stream;
    if (rule && stream?.behavior === 'mock') startMockSocket(target, state, rule, stream);
    else startRealSocket(target, state, rule);
  }

  let Replacement: unknown;
  const decide = (newTarget: AnyConstructor, args: unknown[]): object => {
    const [rawUrl, rawProtocols] = args as [string | URL, string | string[] | undefined];
    const url = resolveWebSocketUrl(String(rawUrl), location.href);
    if (!url) return constructOriginal(Original, Replacement, newTarget, args);
    let rule: PageEngineRule | undefined;
    const isDecidedNow = context.isRulesLoaded();
    try {
      if (isDecidedNow) {
        rule = context.findStreamRuleAndRegisterHit(url, 'websocket');
        if (!rule && !isCapturingSafely(context)) return constructOriginal(Original, Replacement, newTarget, args);
      }
    } catch (error) {
      context.warnStreamRuleFailure(undefined, url, error);
      return constructOriginal(Original, Replacement, newTarget, args);
    }
    const target = Reflect.construct(EventTarget, [], newTarget) as EventTarget;
    const state: SocketState = {
      url,
      origin: new URL(url).origin,
      requestedProtocols: rawProtocols === undefined ? [] : Array.isArray(rawProtocols) ? rawProtocols.map(String) : [String(rawProtocols)],
      readyState: 0,
      protocol: '',
      binaryType: 'blob',
      handlers: new Map(),
      connection: 'pending',
      sentMessages: [],
      isClosedWhilePending: false,
    };
    states.set(target, state);
    installEventHandlerListeners(target, state.handlers, ['open', 'message', 'error', 'close']);
    if (isDecidedNow) {
      connectSocket(target, state, rule);
    } else {
      // Regras ainda não chegaram: decide quando chegarem (sem regra = conexão normal).
      void context.rulesReady.then(() => {
        let pendingRule: PageEngineRule | undefined;
        try {
          pendingRule = context.findStreamRuleAndRegisterHit(url, 'websocket');
        } catch (error) {
          context.warnStreamRuleFailure(undefined, url, error);
        }
        connectSocket(target, state, pendingRule);
      });
    }
    return target;
  };

  const originalPrototype = Original.prototype;
  const accessor = (name: string, read: (state: SocketState) => unknown, write?: (state: SocketState, value: unknown) => void) =>
    defineStateAccessor(prototype, originalPrototype, states, name, read, write);
  accessor('url', (state) => state.url);
  accessor('readyState', (state) => state.real?.readyState ?? state.readyState);
  accessor('protocol', (state) => state.real?.protocol ?? state.protocol);
  accessor('extensions', (state) => state.real?.extensions ?? '');
  accessor('bufferedAmount', (state) => state.real?.bufferedAmount ?? 0);
  accessor('binaryType', (state) => state.real?.binaryType ?? state.binaryType, (state, value) => {
    if (value !== 'blob' && value !== 'arraybuffer') return;
    state.binaryType = value;
    if (state.real) state.real.binaryType = value;
  });
  for (const type of ['open', 'message', 'error', 'close']) {
    accessor(`on${type}`, (state) => state.handlers.get(type) ?? null, (state, value) => {
      state.handlers.set(type, typeof value === 'function' ? value as EventHandler : null);
    });
  }

  defineStateMethod(prototype, originalPrototype, states, 'send', (_target, state, args) => {
    if (state.real) {
      const result = state.real.send(args[0] as string);
      if (state.real.readyState === 1) state.recorder?.recordMessage('out', args[0]);
      return result;
    }
    if (state.readyState === 0) {
      throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
    }
    if (state.readyState !== 1) return undefined;
    state.recorder?.recordMessage('out', args[0]);
    state.sentMessages.push(args[0]);
    if (state.sentMessages.length > SENT_MESSAGES_KEPT) state.sentMessages.shift();
    return undefined;
  });
  defineStateMethod(prototype, originalPrototype, states, 'close', (target, state, args) => {
    const [code, reason] = args as [number | undefined, string | undefined];
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
    }
    if (state.real) return state.real.close(code, reason);
    if (state.connection === 'pending') {
      state.isClosedWhilePending = true;
      state.readyState = 2;
      return undefined;
    }
    closeMockSocket(target, state, code ?? 1005, reason ?? '');
    return undefined;
  });

  Replacement = buildReplacementConstructor('WebSocket', Original, prototype, WEBSOCKET_CONSTANTS, decide);
  return Replacement as typeof WebSocket;
}

// ───────────────────────────── EventSource (SSE) ─────────────────────────────

const EVENT_SOURCE_CONSTANTS = { CONNECTING: 0, OPEN: 1, CLOSED: 2 };

interface EventSourceState {
  url: string;
  origin: string;
  withCredentials: boolean;
  readyState: number;
  handlers: Map<string, EventHandler>;
  connection: 'pending' | 'mock' | 'real';
  real?: EventSource;
  stopPlayback?: () => void;
  /** Tipos de evento que a página escuta (repassados da conexão de verdade). */
  listenedTypes: Set<string>;
  forwardedTypes: Set<string>;
  forwardEventType?: (type: string) => void;
  isClosedByPage: boolean;
  recorder?: StreamConnectionRecorder;
}

function createEventSourceReplacement(Original: typeof EventSource, context: StreamEngineContext): typeof EventSource {
  const states = new WeakMap<object, EventSourceState>();
  const prototype = Object.create(Original.prototype) as object;
  const dispatch = (target: EventTarget, event: Event) => EventTarget.prototype.dispatchEvent.call(target, event);

  function startMockEventSource(target: EventTarget, state: EventSourceState, rule: PageEngineRule, stream: StreamMock): void {
    state.connection = 'mock';
    setTimeout(() => {
      if (state.readyState !== 0) return;
      state.readyState = 1;
      context.reportStreamRuleHit(rule, state.url, 200);
      state.recorder?.recordOpen();
      dispatch(target, new Event('open'));
      if (state.readyState !== 1) return;
      state.stopPlayback = startStreamMessagePlayback(stream, {
        onMessage: (message) => {
          if (state.readyState !== 1) return;
          const type = message.event?.trim() || 'message';
          state.recorder?.recordMessage('in', message.data, type);
          dispatch(target, new MessageEvent(type, { data: message.data, origin: state.origin, lastEventId: '' }));
        },
        onFinished: () => {
          // "Fechar no fim": o servidor encerra sem reconectar (o nativo avisa com error e CLOSED).
          if (!stream.closeAfter || stream.loop || state.readyState !== 1) return;
          state.readyState = 2;
          state.recorder?.recordClose();
          dispatch(target, new Event('error'));
        },
      });
    }, 0);
  }

  function startRealEventSource(target: EventTarget, state: EventSourceState, rule: PageEngineRule | undefined): void {
    const real = new Original(state.url, { withCredentials: state.withCredentials });
    state.real = real;
    state.connection = 'real';
    const incoming = rule?.stream?.behavior === 'modify' ? rule.stream.incoming : undefined;
    let isHitReported = false;
    real.addEventListener('open', () => {
      if (rule && !isHitReported) {
        isHitReported = true;
        context.reportStreamRuleHit(rule, state.url, 200);
      }
      state.recorder?.recordOpen();
      dispatch(target, new Event('open'));
    });
    real.addEventListener('error', () => {
      // CONNECTING = o navegador vai reconectar; CLOSED = acabou de vez.
      if (real.readyState === 2) state.recorder?.recordClose();
      dispatch(target, new Event('error'));
    });
    state.forwardEventType = (type) => {
      if (state.forwardedTypes.has(type) || type === 'open' || type === 'error') return;
      state.forwardedTypes.add(type);
      real.addEventListener(type, (event) => {
        const message = event as MessageEvent;
        const data = rule && typeof message.data === 'string' ? transformIncomingData(message.data, incoming, rule, state.url, context) : message.data;
        state.recorder?.recordMessage('in', data, type);
        dispatch(target, new MessageEvent(type, { data, origin: message.origin, lastEventId: message.lastEventId }));
      });
    };
    state.forwardEventType('message');
    for (const type of state.listenedTypes) state.forwardEventType(type);
  }

  function connectEventSource(target: EventTarget, state: EventSourceState, rule: PageEngineRule | undefined): void {
    if (state.isClosedByPage) return;
    state.recorder = createRecorderIfCapturing(context, state.url, 'sse', rule);
    const stream = rule?.stream;
    if (rule && stream?.behavior === 'mock') startMockEventSource(target, state, rule, stream);
    else startRealEventSource(target, state, rule);
  }

  let Replacement: unknown;
  const decide = (newTarget: AnyConstructor, args: unknown[]): object => {
    const [rawUrl, init] = args as [string | URL, EventSourceInit | undefined];
    let url: string;
    try {
      url = new URL(String(rawUrl), location.href).href;
    } catch {
      return constructOriginal(Original, Replacement, newTarget, args);
    }
    let rule: PageEngineRule | undefined;
    const isDecidedNow = context.isRulesLoaded();
    try {
      if (isDecidedNow) {
        rule = context.findStreamRuleAndRegisterHit(url, 'sse');
        if (!rule && !isCapturingSafely(context)) return constructOriginal(Original, Replacement, newTarget, args);
      }
    } catch (error) {
      context.warnStreamRuleFailure(undefined, url, error);
      return constructOriginal(Original, Replacement, newTarget, args);
    }
    const target = Reflect.construct(EventTarget, [], newTarget) as EventTarget;
    const state: EventSourceState = {
      url,
      origin: new URL(url).origin,
      withCredentials: !!init?.withCredentials,
      readyState: 0,
      handlers: new Map(),
      connection: 'pending',
      listenedTypes: new Set(),
      forwardedTypes: new Set(),
      isClosedByPage: false,
    };
    states.set(target, state);
    installEventHandlerListeners(target, state.handlers, ['open', 'message', 'error']);
    if (isDecidedNow) {
      connectEventSource(target, state, rule);
    } else {
      void context.rulesReady.then(() => {
        let pendingRule: PageEngineRule | undefined;
        try {
          pendingRule = context.findStreamRuleAndRegisterHit(url, 'sse');
        } catch (error) {
          context.warnStreamRuleFailure(undefined, url, error);
        }
        connectEventSource(target, state, pendingRule);
      });
    }
    return target;
  };

  const originalPrototype = Original.prototype;
  const accessor = (name: string, read: (state: EventSourceState) => unknown, write?: (state: EventSourceState, value: unknown) => void) =>
    defineStateAccessor(prototype, originalPrototype, states, name, read, write);
  accessor('url', (state) => state.url);
  accessor('withCredentials', (state) => state.withCredentials);
  accessor('readyState', (state) => (state.isClosedByPage ? 2 : state.real?.readyState ?? state.readyState));
  for (const type of ['open', 'message', 'error']) {
    accessor(`on${type}`, (state) => state.handlers.get(type) ?? null, (state, value) => {
      state.handlers.set(type, typeof value === 'function' ? value as EventHandler : null);
    });
  }
  defineStateMethod(prototype, originalPrototype, states, 'close', (_target, state) => {
    state.recorder?.recordClose();
    state.isClosedByPage = true;
    state.readyState = 2;
    state.stopPlayback?.();
    state.real?.close();
    return undefined;
  });
  // Eventos nomeados da conexão de verdade só chegam se a página escuta: registra o repasse.
  Object.defineProperty(prototype, 'addEventListener', {
    configurable: true,
    writable: true,
    value: function addEventListener(this: EventTarget, ...args: unknown[]) {
      const state = states.get(this);
      if (state && typeof args[0] === 'string') {
        state.listenedTypes.add(args[0]);
        state.forwardEventType?.(args[0]);
      }
      return (EventTarget.prototype.addEventListener as AnyFunction).apply(this, args);
    },
  });

  Replacement = buildReplacementConstructor('EventSource', Original, prototype, EVENT_SOURCE_CONSTANTS, decide);
  return Replacement as typeof EventSource;
}

/** Troca window.WebSocket e window.EventSource (quando existem). */
export function installStreamInterception(context: StreamEngineContext): void {
  const originals = getOriginalStreamApis();
  if (originals.WebSocket) window.WebSocket = createWebSocketReplacement(originals.WebSocket, context);
  if (originals.EventSource) window.EventSource = createEventSourceReplacement(originals.EventSource, context);
}
