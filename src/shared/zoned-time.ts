/**
 * Conta de horário local num fuso IANA qualquer (ex.: `America/Manaus`), sem depender do fuso do
 * sistema. Usada pela viagem no tempo (motor página, que troca os métodos de Date) e pelos atalhos
 * do formulário ("fim do mês", "véspera do horário de verão").
 *
 * Recebe o `Date` e o `Intl.DateTimeFormat` originais: no mundo MAIN eles já foram trocados pela
 * viagem no tempo, e usar as versões trocadas aqui viraria recursão.
 */

/** Campos que a conta usa (o padrão: os globais do momento da criação). */
export interface ZonedTimeIntrinsics {
  Date: DateConstructor;
  DateTimeFormat: typeof Intl.DateTimeFormat;
}

export interface ZonedTime {
  /** Minutos a somar ao UTC para chegar à hora local do fuso (São Paulo = -180). */
  getOffsetMinutes(epochMs: number, timeZone: string): number;
  /**
   * Converte "hora local escrita como se fosse UTC" (ex.: Date.UTC(2025, 0, 1, 10)) no instante real
   * do fuso. Na hora que não existe (troca para o horário de verão), anda para frente como o navegador.
   */
  convertLocalToEpoch(localAsUtcMs: number, timeZone: string): number;
  /** Nome longo do fuso em inglês, como no `Date.prototype.toString` (ex.: "Brasilia Standard Time"). */
  getTimeZoneLongName(epochMs: number, timeZone: string): string;
  /** Próxima troca de deslocamento do fuso depois de `fromMs` (em até ~2 anos), ou undefined. */
  findNextOffsetChange(fromMs: number, timeZone: string): number | undefined;
}

const MINUTE_MS = 60_000;
/** Trocas de fuso reais caem em múltiplos de 15 min: um bloco de 15 min nunca tem duas. */
const OFFSET_CACHE_BUCKET_MS = 15 * MINUTE_MS;
const OFFSET_CACHE_LIMIT = 2000;

export function createZonedTime(intrinsics: ZonedTimeIntrinsics = { Date, DateTimeFormat: Intl.DateTimeFormat }): ZonedTime {
  const { Date: OriginalDate, DateTimeFormat: OriginalDateTimeFormat } = intrinsics;
  const partsFormatters = new Map<string, Intl.DateTimeFormat>();
  const nameFormatters = new Map<string, Intl.DateTimeFormat>();
  const offsetCache = new Map<string, number>();

  function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
    let formatter = partsFormatters.get(timeZone);
    if (!formatter) {
      formatter = new OriginalDateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', era: 'short',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
      partsFormatters.set(timeZone, formatter);
    }
    return formatter;
  }

  function computeOffsetMinutes(epochMs: number, timeZone: string): number {
    const wholeSecondMs = epochMs - (((epochMs % 1000) + 1000) % 1000);
    const values: Record<string, string> = {};
    for (const part of getPartsFormatter(timeZone).formatToParts(wholeSecondMs)) values[part.type] = part.value;
    let year = Number(values.year);
    if (values.era === 'BC' || values.era === 'B') year = 1 - year;
    const localAsUtc = new OriginalDate(0);
    localAsUtc.setUTCFullYear(year, Number(values.month) - 1, Number(values.day));
    localAsUtc.setUTCHours(Number(values.hour) % 24, Number(values.minute), Number(values.second), 0);
    return Math.round((localAsUtc.getTime() - wholeSecondMs) / MINUTE_MS);
  }

  function getOffsetMinutes(epochMs: number, timeZone: string): number {
    if (!Number.isFinite(epochMs)) return 0;
    const key = `${timeZone}|${Math.floor(epochMs / OFFSET_CACHE_BUCKET_MS)}`;
    const cached = offsetCache.get(key);
    if (cached !== undefined) return cached;
    const offset = computeOffsetMinutes(epochMs, timeZone);
    if (offsetCache.size >= OFFSET_CACHE_LIMIT) offsetCache.clear();
    offsetCache.set(key, offset);
    return offset;
  }

  function convertLocalToEpoch(localAsUtcMs: number, timeZone: string): number {
    if (!Number.isFinite(localAsUtcMs)) return NaN;
    // Duas voltas: o deslocamento do palpite pode ser o do outro lado da troca de horário.
    const firstOffset = getOffsetMinutes(localAsUtcMs, timeZone);
    let epoch = localAsUtcMs - firstOffset * MINUTE_MS;
    const secondOffset = getOffsetMinutes(epoch, timeZone);
    if (secondOffset !== firstOffset) {
      const candidate = localAsUtcMs - secondOffset * MINUTE_MS;
      // Hora que não existe (pulo para frente): fica com o instante depois do pulo, como o Chrome.
      epoch = getOffsetMinutes(candidate, timeZone) === secondOffset ? candidate : Math.max(epoch, candidate);
    }
    return epoch;
  }

  function getTimeZoneLongName(epochMs: number, timeZone: string): string {
    let formatter = nameFormatters.get(timeZone);
    if (!formatter) {
      formatter = new OriginalDateTimeFormat('en-US', { timeZone, timeZoneName: 'long' });
      nameFormatters.set(timeZone, formatter);
    }
    return formatter.formatToParts(epochMs).find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
  }

  function findNextOffsetChange(fromMs: number, timeZone: string): number | undefined {
    const DAY_MS = 24 * 60 * MINUTE_MS;
    // Alinhado ao minuto: a busca binária termina no minuto exato da troca.
    const start = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
    const startOffset = computeOffsetMinutes(start, timeZone);
    for (let day = 1; day <= 800; day++) {
      const probe = start + day * DAY_MS;
      if (computeOffsetMinutes(probe, timeZone) === startOffset) continue;
      // Busca binária no dia da troca, até o minuto.
      let before = probe - DAY_MS;
      let after = probe;
      while (after - before > MINUTE_MS) {
        const middle = before + Math.floor((after - before) / 2 / MINUTE_MS) * MINUTE_MS;
        if (middle <= before) break;
        if (computeOffsetMinutes(middle, timeZone) === startOffset) before = middle;
        else after = middle;
      }
      return after;
    }
    return undefined;
  }

  return { getOffsetMinutes, convertLocalToEpoch, getTimeZoneLongName, findNextOffsetChange };
}
