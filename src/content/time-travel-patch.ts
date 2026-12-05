/**
 * Viagem no tempo no mundo MAIN: troca o relógio (`Date`, `Date.now`, `new Date()`), o fuso dos
 * métodos de Date e do Intl, e o idioma (`navigator.language(s)` e o padrão do Intl).
 *
 * - Sem custo quando desligada: nada é trocado até chegar a primeira configuração ativa no documento.
 * - Idempotente: o estado fica em `Symbol.for('webhuttbr.timeTravel')`; uma segunda injeção (motor CDP,
 *   extensão atualizada) só troca a configuração, sem empilhar patches. Os patches leem a
 *   configuração a cada chamada, então desligar devolve o comportamento original na hora.
 * - Não quebra sites: `Date` vira um Proxy do original (mesmo `Date.prototype`, `instanceof`,
 *   `Date.UTC`, subclasses com `extends Date`); os métodos trocados chamam os originais.
 * - `performance.now()` e `performance.timeOrigin` ficam como estão (de propósito): são relógios
 *   relativos ao carregamento, usados para medir duração e animar; adiantá-los quebraria páginas.
 * - Fuso e idioma "o melhor possível" (o Chrome não deixa extensões usarem o Emulation do CDP para
 *   isso): métodos de Date, Intl.* e toLocale* sem fuso/idioma explícito, `navigator.language(s)`.
 *   Fica de fora: Web Workers, `String#localeCompare`, `Array#toLocaleString`.
 */
import {
  TIME_TRAVEL_SERVER_TIMING_NAME,
  type PageTimeTravelConfig,
  decodeTimeTravelFromHeader,
  getNavigatorLanguages,
  getTimeTravelNow,
} from '../shared/time-travel';
import { type ZonedTime, createZonedTime } from '../shared/zoned-time';

/** O que o patch mexe: `window` no navegador; um objeto de mentira nos testes. */
export interface TimeTravelScope {
  Date: DateConstructor;
  Intl: typeof Intl;
  Number: NumberConstructor;
  Navigator?: { prototype: Navigator };
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const DATE_FIELDS = ['FullYear', 'Month', 'Date', 'Hours', 'Minutes', 'Seconds', 'Milliseconds'] as const;
const INTL_CONSTRUCTORS = ['DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat'] as const;
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface OriginalApis {
  Date: DateConstructor;
  now: () => number;
  parse: (text: string) => number;
  UTC: (...args: number[]) => number;
  /** Métodos originais de Date.prototype, pelo nome. */
  dateMethods: Record<string, AnyFunction>;
  intl: Partial<Record<(typeof INTL_CONSTRUCTORS)[number], AnyFunction & { prototype: object }>>;
  dateTimeFormatGetter?: () => (date?: Date | number) => string;
  dateTimeFormatToParts: AnyFunction;
  numberToLocaleString: AnyFunction;
  navigatorLanguage?: PropertyDescriptor;
  navigatorLanguages?: PropertyDescriptor;
}

interface TimeTravelState {
  config: PageTimeTravelConfig | null;
  originals: OriginalApis;
  isClockPatched: boolean;
  isZonePatched: boolean;
  isNavigatorPatched: boolean;
}

const STATE_KEY = Symbol.for('webhuttbr.timeTravel');

function captureOriginals(scope: TimeTravelScope): OriginalApis {
  const OriginalDate = scope.Date;
  const proto = OriginalDate.prototype as unknown as Record<string, AnyFunction>;
  const dateMethods: Record<string, AnyFunction> = {};
  for (const name of Object.getOwnPropertyNames(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (typeof descriptor?.value === 'function') dateMethods[name] = descriptor.value as AnyFunction;
  }
  const intl: OriginalApis['intl'] = {};
  for (const name of INTL_CONSTRUCTORS) {
    const constructor = (scope.Intl as unknown as Record<string, unknown>)[name];
    if (typeof constructor === 'function') intl[name] = constructor as AnyFunction & { prototype: object };
  }
  const dateTimeFormatProto = scope.Intl.DateTimeFormat.prototype;
  const navigatorProto = scope.Navigator?.prototype;
  return {
    Date: OriginalDate,
    now: OriginalDate.now,
    parse: OriginalDate.parse,
    UTC: OriginalDate.UTC as OriginalApis['UTC'],
    dateMethods,
    intl,
    dateTimeFormatGetter: Object.getOwnPropertyDescriptor(dateTimeFormatProto, 'format')?.get as OriginalApis['dateTimeFormatGetter'],
    dateTimeFormatToParts: dateTimeFormatProto.formatToParts as unknown as AnyFunction,
    numberToLocaleString: scope.Number.prototype.toLocaleString as unknown as AnyFunction,
    navigatorLanguage: navigatorProto ? Object.getOwnPropertyDescriptor(navigatorProto, 'language') : undefined,
    navigatorLanguages: navigatorProto ? Object.getOwnPropertyDescriptor(navigatorProto, 'languages') : undefined,
  };
}

function getTimeTravelState(scope: TimeTravelScope): TimeTravelState {
  const holder = scope as unknown as Record<symbol, TimeTravelState | undefined>;
  holder[STATE_KEY] ??= {
    config: null, originals: captureOriginals(scope), isClockPatched: false, isZonePatched: false, isNavigatorPatched: false,
  };
  return holder[STATE_KEY]!;
}

/** Troca um método mantendo os atributos do original (não enumerável, gravável, configurável). */
function replaceMethod(target: object, name: string, method: AnyFunction): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, {
    value: method, writable: descriptor?.writable ?? true, enumerable: descriptor?.enumerable ?? false, configurable: true,
  });
}

/** Método com o nome certo e sem `prototype` (como os nativos): sintaxe de método de objeto. */
function createNamedMethod(name: string, body: AnyFunction): AnyFunction {
  const holder = { [name](this: unknown, ...args: unknown[]) { return body.apply(this, args); } };
  return holder[name] as AnyFunction;
}

/** A string já diz o fuso (Z, ±hh:mm, GMT…) ou é só data ISO (que é UTC pela especificação)? */
function hasExplicitZone(text: string): boolean {
  if (/^\s*[+-]?\d{4,6}(?:-\d{2}(?:-\d{2})?)?\s*$/.test(text)) return true;
  return /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|[ECMP][SD]T)(?:[+-]\d{1,4})?)\s*(?:\([^)]*\))?\s*$/i.test(text);
}

function padNumber(value: number, length: number): string {
  return String(Math.abs(value)).padStart(length, '0');
}

function createTimeTravelPatches(scope: TimeTravelScope, state: TimeTravelState) {
  const { originals } = state;
  const OriginalDate = originals.Date;
  const zoned: ZonedTime = createZonedTime({ Date: OriginalDate, DateTimeFormat: originals.intl.DateTimeFormat as unknown as typeof Intl.DateTimeFormat });
  const getTime = (date: unknown) => originals.dateMethods.getTime.call(date) as number;

  function getCurrentTime(): number {
    const realNow = originals.now.call(OriginalDate);
    const clock = state.config?.clock;
    return clock ? getTimeTravelNow(clock, realNow) : realNow;
  }

  /** Data "deslocada": os getters UTC dela dão a hora local do fuso. */
  function shiftToZone(epochMs: number, timeZone: string): Date {
    return new OriginalDate(epochMs + zoned.getOffsetMinutes(epochMs, timeZone) * 60_000);
  }

  function parseDateText(text: string): number {
    const parsed = originals.parse.call(OriginalDate, text);
    const timeZone = state.config?.timeZone;
    if (!timeZone || Number.isNaN(parsed) || hasExplicitZone(text)) return parsed;
    // O original leu como hora local do sistema; reinterpreta como hora local do fuso escolhido.
    const systemOffsetMs = -(originals.dateMethods.getTimezoneOffset.call(new OriginalDate(parsed)) as number) * 60_000;
    return zoned.convertLocalToEpoch(parsed + systemOffsetMs, timeZone);
  }

  function withZoneOption(options: unknown, timeZone: string | undefined): unknown {
    if (!timeZone) return options;
    if (options !== undefined && options !== null && (options as { timeZone?: unknown }).timeZone !== undefined) return options;
    return { ...(options as object | undefined), timeZone };
  }

  function adjustIntlArguments(args: unknown[], isAddingZone: boolean): unknown[] {
    const config = state.config;
    if (!config || (!config.locale && !(isAddingZone && config.timeZone))) return args;
    const [locales, options, ...rest] = args;
    return [locales === undefined ? config.locale : locales, isAddingZone ? withZoneOption(options, config.timeZone) : options, ...rest];
  }

  // ───────────────────────────── relógio e construtor ─────────────────────────────

  function patchDateConstructor(): void {
    const now = createNamedMethod('now', () => getCurrentTime());
    const parse = createNamedMethod('parse', (text) => parseDateText(String(text)));
    const DateProxy: DateConstructor = new Proxy(OriginalDate, {
      apply(target, thisArg, args) {
        if (!state.config) return Reflect.apply(target, thisArg, args);
        // Date() sem new devolve a hora atual em texto (no fuso escolhido, se houver).
        return OriginalDate.prototype.toString.call(new OriginalDate(getCurrentTime()));
      },
      construct(target, args, newTarget) {
        const config = state.config;
        if (config) {
          if (args.length === 0) return Reflect.construct(target, [getCurrentTime()], newTarget);
          if (config.timeZone && args.length === 1 && typeof args[0] === 'string') {
            return Reflect.construct(target, [parseDateText(args[0])], newTarget);
          }
          if (config.timeZone && args.length >= 2) {
            const localAsUtc = originals.UTC.apply(undefined, args as number[]);
            return Reflect.construct(target, [zoned.convertLocalToEpoch(localAsUtc, config.timeZone)], newTarget);
          }
        }
        return Reflect.construct(target, args, newTarget);
      },
      get(target, property, receiver) {
        if (property === 'now') return now;
        if (property === 'parse') return parse;
        return Reflect.get(target, property, receiver);
      },
    });
    Object.defineProperty(scope, 'Date', { value: DateProxy, writable: true, enumerable: false, configurable: true });
    // `new Date().constructor === Date` continua verdadeiro.
    replaceMethod(OriginalDate.prototype, 'constructor', DateProxy as unknown as AnyFunction);

    // Intl.DateTimeFormat#format() e formatToParts() sem data usam "agora": o agora da viagem.
    const dateTimeFormatProto = (originals.intl.DateTimeFormat as unknown as typeof Intl.DateTimeFormat).prototype;
    const formatGetter = originals.dateTimeFormatGetter;
    if (formatGetter) {
      const descriptor = Object.getOwnPropertyDescriptor(dateTimeFormatProto, 'format')!;
      const accessor = {
        get format() {
          const bound = formatGetter.call(this);
          if (!state.config?.clock) return bound;
          return (date?: Date | number) => bound(date === undefined ? getCurrentTime() : date);
        },
      };
      Object.defineProperty(dateTimeFormatProto, 'format', { ...descriptor, get: Object.getOwnPropertyDescriptor(accessor, 'format')!.get });
    }
    replaceMethod(dateTimeFormatProto, 'formatToParts', createNamedMethod('formatToParts', function (this: unknown, date) {
      const value = date === undefined && state.config?.clock ? getCurrentTime() : date;
      return originals.dateTimeFormatToParts.call(this, value);
    }));
  }

  // ───────────────────────────── fuso e idioma do Intl ─────────────────────────────

  function formatDatePart(shifted: Date): string {
    const year = shifted.getUTCFullYear();
    return `${WEEKDAY_NAMES[shifted.getUTCDay()]} ${MONTH_NAMES[shifted.getUTCMonth()]} ${padNumber(shifted.getUTCDate(), 2)} ${year < 0 ? '-' : ''}${padNumber(year, 4)}`;
  }

  function formatTimePart(epochMs: number, shifted: Date, timeZone: string): string {
    const offset = zoned.getOffsetMinutes(epochMs, timeZone);
    const offsetText = `${offset < 0 ? '-' : '+'}${padNumber(Math.trunc(offset / 60), 2)}${padNumber(offset % 60, 2)}`;
    const clock = [shifted.getUTCHours(), shifted.getUTCMinutes(), shifted.getUTCSeconds()].map((n) => padNumber(n, 2)).join(':');
    return `${clock} GMT${offsetText} (${zoned.getTimeZoneLongName(epochMs, timeZone)})`;
  }

  function patchDateMethodsAndIntl(): void {
    const proto = OriginalDate.prototype as unknown as Record<string, AnyFunction>;
    const methods = originals.dateMethods;
    /** Método que só muda com fuso escolhido; sem ele, chama o original. */
    const replaceZoned = (name: string, zonedBody: (this: Date, timeZone: string, args: unknown[]) => unknown) => {
      const original = methods[name];
      if (!original) return;
      replaceMethod(proto, name, createNamedMethod(name, function (this: unknown, ...args) {
        const timeZone = state.config?.timeZone;
        return timeZone ? zonedBody.call(this as Date, timeZone, args) : original.apply(this, args);
      }));
    };

    for (const field of [...DATE_FIELDS, 'Day'] as const) {
      const utcGetter = methods[`getUTC${field}`];
      replaceZoned(`get${field}`, function (timeZone) {
        const time = getTime(this);
        return Number.isNaN(time) ? NaN : utcGetter.call(shiftToZone(time, timeZone));
      });
    }
    replaceZoned('getYear', function (timeZone) {
      const time = getTime(this);
      return Number.isNaN(time) ? NaN : shiftToZone(time, timeZone).getUTCFullYear() - 1900;
    });
    replaceZoned('getTimezoneOffset', function (timeZone) {
      const time = getTime(this);
      return Number.isNaN(time) ? NaN : -zoned.getOffsetMinutes(time, timeZone) || 0;
    });
    for (const field of DATE_FIELDS) {
      const utcSetter = methods[`setUTC${field}`];
      replaceZoned(`set${field}`, function (timeZone, args) {
        const time = getTime(this);
        // setFullYear numa data inválida parte do zero (especificação); os outros continuam inválidos.
        const shifted = Number.isNaN(time) ? new OriginalDate(field === 'FullYear' ? 0 : NaN) : shiftToZone(time, timeZone);
        utcSetter.apply(shifted, args);
        return methods.setTime.call(this, zoned.convertLocalToEpoch(getTime(shifted), timeZone));
      });
    }
    replaceZoned('toString', function (timeZone) {
      const time = getTime(this);
      if (Number.isNaN(time)) return 'Invalid Date';
      const shifted = shiftToZone(time, timeZone);
      return `${formatDatePart(shifted)} ${formatTimePart(time, shifted, timeZone)}`;
    });
    replaceZoned('toDateString', function (timeZone) {
      const time = getTime(this);
      return Number.isNaN(time) ? 'Invalid Date' : formatDatePart(shiftToZone(time, timeZone));
    });
    replaceZoned('toTimeString', function (timeZone) {
      const time = getTime(this);
      return Number.isNaN(time) ? 'Invalid Date' : formatTimePart(time, shiftToZone(time, timeZone), timeZone);
    });

    // toLocale*: idioma padrão e fuso padrão da viagem (o que o site passar explicitamente vale).
    for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
      const original = methods[name];
      replaceMethod(proto, name, createNamedMethod(name, function (this: unknown, ...args) {
        return original.apply(this, adjustIntlArguments(args, true));
      }));
    }
    const numberProto = scope.Number.prototype as unknown as Record<string, AnyFunction>;
    replaceMethod(numberProto, 'toLocaleString', createNamedMethod('toLocaleString', function (this: unknown, ...args) {
      return originals.numberToLocaleString.apply(this, adjustIntlArguments(args, false));
    }));

    for (const name of INTL_CONSTRUCTORS) {
      const OriginalConstructor = originals.intl[name];
      if (!OriginalConstructor) continue;
      const isAddingZone = name === 'DateTimeFormat';
      const IntlProxy = new Proxy(OriginalConstructor, {
        apply: (target, thisArg, args) => Reflect.apply(target, thisArg, adjustIntlArguments(args, isAddingZone)),
        construct: (target, args, newTarget) => Reflect.construct(target, adjustIntlArguments(args, isAddingZone), newTarget),
      });
      Object.defineProperty(scope.Intl, name, { value: IntlProxy, writable: true, enumerable: false, configurable: true });
      replaceMethod(OriginalConstructor.prototype, 'constructor', IntlProxy);
    }
  }

  // ───────────────────────────── navigator.language ─────────────────────────────

  function patchNavigatorLanguage(): void {
    const navigatorProto = scope.Navigator?.prototype;
    const { navigatorLanguage, navigatorLanguages } = originals;
    if (!navigatorProto || !navigatorLanguage?.get || !navigatorLanguages?.get) return;
    const originalLanguageGetter = navigatorLanguage.get;
    const originalLanguagesGetter = navigatorLanguages.get;
    /** Mesma lista congelada enquanto o idioma não muda (como o navegador faz). */
    let cachedLanguages: { locale: string; list: readonly string[] } | undefined;
    const accessors = {
      get language() {
        return state.config?.locale ?? originalLanguageGetter.call(this);
      },
      get languages() {
        const locale = state.config?.locale;
        if (!locale) return originalLanguagesGetter.call(this);
        if (cachedLanguages?.locale !== locale) cachedLanguages = { locale, list: Object.freeze(getNavigatorLanguages(locale)) };
        return cachedLanguages.list;
      },
    };
    Object.defineProperty(navigatorProto, 'language', { ...navigatorLanguage, get: Object.getOwnPropertyDescriptor(accessors, 'language')!.get });
    Object.defineProperty(navigatorProto, 'languages', { ...navigatorLanguages, get: Object.getOwnPropertyDescriptor(accessors, 'languages')!.get });
  }

  return { patchDateConstructor, patchDateMethodsAndIntl, patchNavigatorLanguage };
}

/**
 * Aplica a configuração da viagem no tempo (null = desligada). Na primeira configuração ativa
 * instala só os patches que ela precisa; depois só troca a configuração lida por eles.
 */
export function applyTimeTravelConfig(config: PageTimeTravelConfig | null | undefined, scope: TimeTravelScope = globalThis as unknown as TimeTravelScope): void {
  const holder = scope as unknown as Record<symbol, TimeTravelState | undefined>;
  if (!config && !holder[STATE_KEY]) return; // nunca ligada neste documento: nada a fazer
  const state = getTimeTravelState(scope);
  state.config = config ?? null;
  if (!config) return;
  const patches = createTimeTravelPatches(scope, state);
  try {
    if ((config.clock || config.timeZone) && !state.isClockPatched) {
      state.isClockPatched = true;
      patches.patchDateConstructor();
    }
    if ((config.timeZone || config.locale) && !state.isZonePatched) {
      state.isZonePatched = true;
      patches.patchDateMethodsAndIntl();
    }
    if (config.locale && !state.isNavigatorPatched) {
      state.isNavigatorPatched = true;
      patches.patchNavigatorLanguage();
    }
  } catch (error) {
    // Ambiente estranho (propriedade travada pelo site): a página segue com o que deu para trocar.
    console.warn('[WebHuttBr] viagem no tempo:', error);
  }
}

/**
 * Configuração que veio no header Server-Timing do documento (regra de sessão do
 * declarativeNetRequest só desta aba). Lida de forma síncrona no document_start, antes do JS do site.
 * Só existe em contexto seguro (https, localhost); fora dele, vale a que chega pela ponte logo depois.
 */
export function readTimeTravelFromServerTiming(): PageTimeTravelConfig | undefined {
  try {
    const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    const entry = navigation?.serverTiming?.find((timing) => timing.name === TIME_TRAVEL_SERVER_TIMING_NAME);
    return entry ? decodeTimeTravelFromHeader(entry.description) : undefined;
  } catch {
    return undefined;
  }
}
