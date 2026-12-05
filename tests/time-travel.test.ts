import { describe, expect, it } from 'vitest';
import { type TimeTravelScope, applyTimeTravelConfig } from '../src/content/time-travel-patch';
import {
  addDaysToInstant, buildAcceptLanguageHeader, buildPageTimeTravelConfig, buildTimeTravelServerTimingHeader,
  decodeTimeTravelFromHeader, describeTimeTravel, encodeTimeTravelForHeader, formatInstantForInput, getEndOfMonthInstant,
  getNavigatorLanguages, getOffsetChangeEveInstant, getTimeTravelNow, isTimeTravelEffective, normalizeTimeTravelPresets,
  normalizeTimeTravelSettings, parseInstantFromInput,
} from '../src/shared/time-travel';
import { createZonedTime } from '../src/shared/zoned-time';

const zoned = createZonedTime();

describe('zoned-time: conta de hora local num fuso qualquer', () => {
  it('deslocamento do fuso, com e sem horário de verão', () => {
    expect(zoned.getOffsetMinutes(Date.UTC(2030, 0, 15, 12), 'America/Sao_Paulo')).toBe(-180);
    expect(zoned.getOffsetMinutes(Date.UTC(2030, 0, 15, 12), 'America/Manaus')).toBe(-240);
    expect(zoned.getOffsetMinutes(Date.UTC(2025, 0, 15, 12), 'Europe/Lisbon')).toBe(0);
    expect(zoned.getOffsetMinutes(Date.UTC(2025, 6, 15, 12), 'Europe/Lisbon')).toBe(60);
    expect(zoned.getOffsetMinutes(Date.UTC(2025, 0, 15, 12), 'Asia/Kolkata')).toBe(330);
  });

  it('hora local → instante, ida e volta; hora que não existe anda para frente', () => {
    expect(zoned.convertLocalToEpoch(Date.UTC(2030, 0, 15, 8), 'America/Manaus')).toBe(Date.UTC(2030, 0, 15, 12));
    expect(zoned.convertLocalToEpoch(Date.UTC(2025, 6, 1, 10), 'Europe/Lisbon')).toBe(Date.UTC(2025, 6, 1, 9));
    // Lisboa pula de 01:00 para 02:00 em 30/03/2025: 01:30 local não existe.
    expect(zoned.convertLocalToEpoch(Date.UTC(2025, 2, 30, 1, 30), 'Europe/Lisbon')).toBe(Date.UTC(2025, 2, 30, 1, 30));
    expect(Number.isNaN(zoned.convertLocalToEpoch(NaN, 'UTC'))).toBe(true);
  });

  it('próxima troca de horário do fuso (ou nenhuma)', () => {
    expect(zoned.findNextOffsetChange(Date.UTC(2025, 0, 1), 'Europe/Lisbon')).toBe(Date.UTC(2025, 2, 30, 1));
    expect(zoned.findNextOffsetChange(Date.UTC(2025, 0, 1), 'America/Sao_Paulo')).toBeUndefined();
    expect(zoned.getTimeZoneLongName(Date.UTC(2030, 0, 15), 'America/Manaus')).toBe('Amazon Standard Time');
  });
});

describe('time-travel: configuração, atalhos e header', () => {
  it('valida fuso e idioma campo a campo (e deixa canônicos)', () => {
    expect(normalizeTimeTravelSettings({ clockMode: 'frozen', instant: 1, timeZone: 'america/sao_paulo', locale: 'pt-br' }))
      .toEqual({ clockMode: 'frozen', instant: 1, timeZone: 'America/Sao_Paulo', locale: 'pt-BR' });
    expect(normalizeTimeTravelSettings({ clockMode: 'frozen', instant: 1, timeZone: 'Marte/Olimpo' })).toBeUndefined();
    expect(normalizeTimeTravelSettings({ clockMode: 'frozen', instant: 1, locale: '!!' })).toBeUndefined();
    expect(normalizeTimeTravelSettings({ clockMode: 'frozen' })).toBeUndefined();
    expect(normalizeTimeTravelSettings({ clockMode: 'warp', instant: 1 })).toBeUndefined();
    expect(normalizeTimeTravelSettings({ clockMode: 'real', timeZone: ' ', locale: '' })).toEqual({ clockMode: 'real', instant: 0 });
    expect(isTimeTravelEffective({ clockMode: 'real', instant: 0 })).toBe(false);
    expect(normalizeTimeTravelPresets([{ id: 'a', name: ' Lisboa ', clockMode: 'real', instant: 0, timeZone: 'Europe/Lisbon' }, { id: 'b', name: '' }, 3]))
      .toEqual([{ id: 'a', name: 'Lisboa', clockMode: 'real', instant: 0, timeZone: 'Europe/Lisbon' }]);
  });

  it('relógio congelado e andando', () => {
    const clock = { instant: 1_000_000, setAt: 5_000 };
    expect(getTimeTravelNow({ mode: 'frozen', ...clock }, 9_999)).toBe(1_000_000);
    expect(getTimeTravelNow({ mode: 'running', ...clock }, 6_500)).toBe(1_001_500);
  });

  it('payload da página: só o necessário, igual nos dois motores', () => {
    const base = { clockMode: 'frozen' as const, instant: 10, setAt: 5, timeZone: 'America/Manaus', locale: 'en-GB' };
    const expected = { clock: { mode: 'frozen', instant: 10, setAt: 5 }, timeZone: 'America/Manaus', locale: 'en-GB' };
    expect(buildPageTimeTravelConfig({ ...base, engine: 'page' })).toEqual(expected);
    expect(buildPageTimeTravelConfig({ ...base, engine: 'cdp' })).toEqual(expected);
    expect(buildPageTimeTravelConfig({ clockMode: 'real', instant: 0, setAt: 0, engine: 'page', locale: 'pt-PT' })).toEqual({ locale: 'pt-PT' });
    expect(buildPageTimeTravelConfig({ clockMode: 'real', instant: 0, setAt: 0, engine: 'page' })).toBeUndefined();
    expect(buildPageTimeTravelConfig(undefined)).toBeUndefined();
  });

  it('Accept-Language e navigator.languages', () => {
    expect(buildAcceptLanguageHeader('pt-BR')).toBe('pt-BR,pt;q=0.9');
    expect(buildAcceptLanguageHeader('en')).toBe('en');
    expect(getNavigatorLanguages('en-GB')).toEqual(['en-GB', 'en']);
  });

  it('Server-Timing: base64url sem aspas nem vírgulas, ida e volta com acento', () => {
    const config = { timeZone: 'America/São_Paulo', locale: 'pt-BR', clock: { mode: 'running' as const, instant: 1, setAt: 2 } };
    const encoded = encodeTimeTravelForHeader(config);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeTimeTravelFromHeader(encoded)).toEqual(config);
    expect(decodeTimeTravelFromHeader('%%%')).toBeUndefined();
    expect(buildTimeTravelServerTimingHeader(config)).toBe(`webhuttbr-time-travel;desc="${encoded}"`);
  });

  it('atalhos: +dias, fim do mês e véspera da troca de horário no fuso', () => {
    const instant = Date.UTC(2025, 1, 10, 15);
    expect(addDaysToInstant(instant, 30)).toBe(Date.UTC(2025, 2, 12, 15));
    expect(getEndOfMonthInstant(instant, 'America/Sao_Paulo')).toBe(Date.UTC(2025, 2, 1, 2, 59));
    expect(getEndOfMonthInstant(Date.UTC(2024, 1, 10), 'UTC')).toBe(Date.UTC(2024, 1, 29, 23, 59));
    expect(getOffsetChangeEveInstant(Date.UTC(2025, 0, 1), 'Europe/Lisbon')).toBe(Date.UTC(2025, 2, 30, 0, 59));
    expect(getOffsetChangeEveInstant(Date.UTC(2025, 0, 1), 'America/Manaus')).toBeUndefined();
  });

  it('campo datetime-local lido e escrito na hora local do fuso', () => {
    expect(formatInstantForInput(Date.UTC(2030, 0, 15, 12), 'America/Manaus')).toBe('2030-01-15T08:00:00');
    expect(parseInstantFromInput('2030-01-15T08:00', 'America/Manaus')).toBe(Date.UTC(2030, 0, 15, 12));
    expect(parseInstantFromInput('2030-01-15T08:00:30', 'UTC')).toBe(Date.UTC(2030, 0, 15, 8, 0, 30));
    expect(Number.isNaN(parseInstantFromInput('ontem', 'UTC'))).toBe(true);
    expect(describeTimeTravel({ clockMode: 'frozen', instant: Date.UTC(2030, 0, 15, 12), timeZone: 'America/Manaus', locale: 'en-GB' }, 'pt-BR'))
      .toBe('15/01/2030, 08:00 · America/Manaus · en-GB');
  });
});

/**
 * O patch mexe em Date.prototype e Number.prototype de verdade: um único escopo para o arquivo todo
 * (como uma página), e os testes em sequência.
 */
describe('patch da página (relógio falso, fuso e idioma)', () => {
  class FakeNavigator {
    get language(): string { return 'pt-BR'; }
    get languages(): readonly string[] { return ['pt-BR', 'pt']; }
  }
  const OriginalDate = Date;
  const intl = Object.create(null) as typeof Intl;
  for (const name of Object.getOwnPropertyNames(Intl)) (intl as unknown as Record<string, unknown>)[name] = (Intl as unknown as Record<string, unknown>)[name];
  const scope = { Date, Intl: intl, Number, Navigator: FakeNavigator as unknown as { prototype: Navigator } } as TimeTravelScope & { Date: DateConstructor };
  const navigatorLike = new FakeNavigator() as unknown as Navigator;
  const instant = Date.UTC(2030, 0, 15, 12, 0, 0);

  it('desligado nunca ligado: não troca nada', () => {
    applyTimeTravelConfig(null, scope);
    expect(scope.Date).toBe(OriginalDate);
    expect(Object.getOwnPropertySymbols(scope)).toHaveLength(0);
  });

  it('relógio congelado: Date.now, new Date(), Date() e Intl sem data', () => {
    applyTimeTravelConfig({ clock: { mode: 'frozen', instant, setAt: OriginalDate.now() } }, scope);
    const FakeDate = scope.Date;
    expect(FakeDate).not.toBe(OriginalDate);
    expect(FakeDate.now()).toBe(instant);
    expect(new FakeDate().getTime()).toBe(instant);
    expect(FakeDate()).toBe(new OriginalDate(instant).toString());
    expect(new intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric' }).format()).toBe('2030');
    // Com argumentos continua igual; o resto do construtor fica intacto.
    expect(new FakeDate(0).getTime()).toBe(0);
    expect(FakeDate.UTC(2000, 0)).toBe(OriginalDate.UTC(2000, 0));
    expect(FakeDate.parse('2000-01-01T00:00:00Z')).toBe(946684800000);
    expect(FakeDate.prototype).toBe(OriginalDate.prototype);
    expect(new FakeDate() instanceof OriginalDate).toBe(true);
    expect(new OriginalDate() instanceof FakeDate).toBe(true);
    expect(new FakeDate().constructor).toBe(FakeDate);
    expect(Object.prototype.toString.call(new FakeDate())).toBe('[object Date]');
    class Subclass extends FakeDate {
      getLabel() { return 'sub'; }
    }
    const sub = new Subclass();
    expect(sub.getTime()).toBe(instant);
    expect(sub).toBeInstanceOf(Subclass);
    expect(sub.getLabel()).toBe('sub');
  });

  it('idempotente: aplicar de novo só troca a configuração (relógio andando)', () => {
    const FakeDate = scope.Date;
    applyTimeTravelConfig({ clock: { mode: 'running', instant, setAt: OriginalDate.now() - 1000 } }, scope);
    expect(scope.Date).toBe(FakeDate);
    const now = scope.Date.now();
    expect(now).toBeGreaterThanOrEqual(instant + 1000);
    expect(now).toBeLessThan(instant + 5000);
  });

  it('fuso: getters, setters, getTimezoneOffset, toString, parse e Intl', () => {
    applyTimeTravelConfig({ clock: { mode: 'frozen', instant, setAt: 0 }, timeZone: 'America/Manaus' }, scope);
    const FakeDate = scope.Date;
    const date = new FakeDate();
    expect(date.getHours()).toBe(8);
    expect(date.getDate()).toBe(15);
    expect(date.getDay()).toBe(2);
    expect(date.getTimezoneOffset()).toBe(240);
    expect(date.toString()).toBe('Tue Jan 15 2030 08:00:00 GMT-0400 (Amazon Standard Time)');
    expect(date.toDateString()).toBe('Tue Jan 15 2030');
    expect(date.getUTCHours()).toBe(12);
    date.setHours(23, 30);
    expect(date.getTime()).toBe(Date.UTC(2030, 0, 16, 3, 30));
    expect(new FakeDate(2030, 0, 15, 8).getTime()).toBe(instant);
    expect(FakeDate.parse('2030-01-15T08:00:00')).toBe(instant);
    expect(new FakeDate('2030-01-15T08:00:00').getTime()).toBe(instant);
    expect(FakeDate.parse('2030-01-15')).toBe(Date.UTC(2030, 0, 15)); // só data ISO = UTC
    expect(FakeDate.parse('2030-01-15T08:00:00-03:00')).toBe(Date.UTC(2030, 0, 15, 11));
    expect(new intl.DateTimeFormat().resolvedOptions().timeZone).toBe('America/Manaus');
    expect(new intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).resolvedOptions().timeZone).toBe('UTC');
    expect(new FakeDate(instant).toLocaleTimeString('en-US', { hour: 'numeric', hour12: false })).toBe('08');
    const invalid = new FakeDate(NaN);
    expect(Number.isNaN(invalid.getHours())).toBe(true);
    expect(invalid.toString()).toBe('Invalid Date');
  });

  it('idioma: navigator.language(s), Intl e toLocaleString padrão', () => {
    applyTimeTravelConfig({ timeZone: 'Europe/Lisbon', locale: 'en-GB' }, scope);
    expect(navigatorLike.language).toBe('en-GB');
    expect(navigatorLike.languages).toEqual(['en-GB', 'en']);
    expect(navigatorLike.languages).toBe(navigatorLike.languages);
    expect(new intl.NumberFormat().resolvedOptions().locale).toBe('en-GB');
    expect((1234.5).toLocaleString()).toBe('1,234.5');
    expect(new intl.DateTimeFormat('pt-BR').resolvedOptions().locale).toBe('pt-BR');
    // Sem relógio na configuração, a hora volta a ser a real.
    expect(Math.abs(scope.Date.now() - OriginalDate.now())).toBeLessThan(1000);
  });

  it('desligar devolve o comportamento original na hora', () => {
    applyTimeTravelConfig(null, scope);
    const date = new scope.Date(instant);
    expect(Math.abs(scope.Date.now() - OriginalDate.now())).toBeLessThan(1000);
    expect(Math.abs(new scope.Date().getTime() - OriginalDate.now())).toBeLessThan(1000);
    expect(date.getTimezoneOffset()).toBe(OriginalDate.prototype.getTimezoneOffset.call(date));
    expect(navigatorLike.language).toBe('pt-BR');
    expect(new intl.DateTimeFormat().resolvedOptions().timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
