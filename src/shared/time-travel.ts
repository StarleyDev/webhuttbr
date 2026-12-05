/**
 * Viagem no tempo por aba: data/hora, fuso e idioma forçados numa aba escolhida.
 * Só dados e contas (sem chrome.*): usado pelo service worker, popup, painel e testes.
 */
import { createZonedTime } from './zoned-time';

/** `frozen`: o relógio para no instante. `running`: anda a partir dele. `real`: só fuso/idioma. */
export type TimeTravelClockMode = 'real' | 'frozen' | 'running';
/**
 * Motor da viagem no tempo. Os dois aplicam o mesmo patch no JS da página; muda a entrega:
 * `page` lê o header Server-Timing no document_start (só em contexto seguro: https/localhost; em
 * http comum chega pela ponte logo depois), `cdp` injeta por Page.addScriptToEvaluateOnNewDocument
 * (antes de qualquer script, em qualquer documento da aba).
 */
export type TimeTravelEngine = 'page' | 'cdp';

/** O que o usuário escolhe (também é o corpo de um preset). */
export interface TimeTravelSettings {
  clockMode: TimeTravelClockMode;
  /** Instante escolhido (epoch ms). Ignorado com `clockMode: 'real'`. */
  instant: number;
  /** Fuso IANA (ex.: `America/Sao_Paulo`); ausente = o do navegador. */
  timeZone?: string;
  /** Idioma BCP 47 (ex.: `pt-BR`); ausente = o do navegador. */
  locale?: string;
}

/** Viagem no tempo ligada numa aba (some quando a aba fecha). */
export interface TabTimeTravel extends TimeTravelSettings {
  engine: TimeTravelEngine;
  /** Momento real (epoch ms) em que o instante foi escolhido: base do relógio que anda. */
  setAt: number;
}

/** Configuração salva com nome no painel, para reaplicar em qualquer aba. */
export interface TimeTravelPreset extends TimeTravelSettings {
  id: string;
  name: string;
}

/** Viagens ligadas, pela id da aba (em texto: chave de objeto do storage). */
export type TimeTravelByTab = Record<string, TabTimeTravel>;

/**
 * O que vai para o mundo da página (o JS do site consegue ler): só o necessário para o patch.
 * Igual nos dois motores: o Chrome recusa `Emulation.setTimezoneOverride`/`setLocaleOverride` para
 * extensões ("only available to trusted clients"), então fuso e idioma também são patch no CDP.
 */
export interface PageTimeTravelConfig {
  clock?: { mode: 'frozen' | 'running'; instant: number; setAt: number };
  /** Fuso aplicado nos métodos de Date e no Intl. */
  timeZone?: string;
  /** Idioma padrão do Intl/toLocaleString e de `navigator.language(s)`. */
  locale?: string;
}

/** Nome da métrica do header Server-Timing que leva a configuração para a página já no carregamento. */
export const TIME_TRAVEL_SERVER_TIMING_NAME = 'webhuttbr-time-travel';

const DAY_MS = 24 * 60 * 60 * 1000;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isValidLocale(locale: string): boolean {
  try {
    return Intl.getCanonicalLocales(locale).length === 1;
  } catch {
    return false;
  }
}

/** Fusos que o navegador conhece (para a lista de sugestões). */
export function getSupportedTimeZones(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  return intl.supportedValuesOf?.('timeZone') ?? ['UTC', 'America/Sao_Paulo', 'America/Manaus', 'Europe/Lisbon'];
}

/** Idiomas sugeridos no campo (o usuário pode digitar outro). */
export const SUGGESTED_LOCALES = ['pt-BR', 'pt-PT', 'en-US', 'en-GB', 'es-ES', 'es-AR', 'es-MX', 'fr-FR', 'de-DE', 'it-IT', 'ja-JP', 'zh-CN'];

/**
 * Configuração válida? Campo a campo, porque o objeto pode vir do storage ou de uma importação.
 * Devolve a versão limpa (fuso e idioma canônicos, vazios removidos) ou undefined.
 */
export function normalizeTimeTravelSettings(value: unknown): TimeTravelSettings | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const clockMode = raw.clockMode;
  if (clockMode !== 'real' && clockMode !== 'frozen' && clockMode !== 'running') return undefined;
  const instant = typeof raw.instant === 'number' && Number.isFinite(raw.instant) ? raw.instant : NaN;
  if (clockMode !== 'real' && Number.isNaN(instant)) return undefined;
  const settings: TimeTravelSettings = { clockMode, instant: Number.isNaN(instant) ? 0 : instant };
  if (typeof raw.timeZone === 'string' && raw.timeZone.trim()) {
    const timeZone = raw.timeZone.trim();
    if (!isValidTimeZone(timeZone)) return undefined;
    settings.timeZone = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
  }
  if (typeof raw.locale === 'string' && raw.locale.trim()) {
    const locale = raw.locale.trim();
    if (!isValidLocale(locale)) return undefined;
    settings.locale = Intl.getCanonicalLocales(locale)[0];
  }
  return settings;
}

/** A configuração muda alguma coisa? (relógio real, sem fuso e sem idioma = nada a fazer). */
export function isTimeTravelEffective(settings: TimeTravelSettings): boolean {
  return settings.clockMode !== 'real' || !!settings.timeZone || !!settings.locale;
}

/** Hora que a página vê agora, com o relógio da viagem (`realNow` = Date.now() de verdade). */
export function getTimeTravelNow(clock: NonNullable<PageTimeTravelConfig['clock']>, realNow: number): number {
  return clock.mode === 'frozen' ? clock.instant : clock.instant + (realNow - clock.setAt);
}

/** Payload do mundo da página para a viagem da aba (undefined = nada a aplicar). */
export function buildPageTimeTravelConfig(travel: TabTimeTravel | undefined): PageTimeTravelConfig | undefined {
  if (!travel || !isTimeTravelEffective(travel)) return undefined;
  const config: PageTimeTravelConfig = {};
  if (travel.clockMode !== 'real') config.clock = { mode: travel.clockMode, instant: travel.instant, setAt: travel.setAt };
  if (travel.timeZone) config.timeZone = travel.timeZone;
  if (travel.locale) config.locale = travel.locale;
  return config;
}

/** Lista de `navigator.languages` para o idioma: o próprio e a língua base (pt-BR → pt-BR, pt). */
export function getNavigatorLanguages(locale: string): string[] {
  const base = locale.split('-')[0];
  return base && base !== locale ? [locale, base] : [locale];
}

/** Valor do header Accept-Language para o idioma (pt-BR → "pt-BR,pt;q=0.9"). */
export function buildAcceptLanguageHeader(locale: string): string {
  const [first, second] = getNavigatorLanguages(locale);
  return second ? `${first},${second};q=0.9` : first;
}

// ───────────────────────────── Server-Timing ─────────────────────────────

/** Configuração da página em base64url (cabe no `desc` do Server-Timing sem aspas nem vírgulas). */
export function encodeTimeTravelForHeader(config: PageTimeTravelConfig): string {
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeTimeTravelFromHeader(text: string): PageTimeTravelConfig | undefined {
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as PageTimeTravelConfig : undefined;
  } catch {
    return undefined;
  }
}

/** Header Server-Timing com a configuração (o motor página lê de `performance` antes do JS do site). */
export function buildTimeTravelServerTimingHeader(config: PageTimeTravelConfig): string {
  return `${TIME_TRAVEL_SERVER_TIMING_NAME};desc="${encodeTimeTravelForHeader(config)}"`;
}

// ───────────────────────────── atalhos ─────────────────────────────

const zonedTime = /* @__PURE__ */ createZonedTime();

/** Fuso efetivo: o escolhido ou o do navegador. */
export function getEffectiveTimeZone(timeZone: string | undefined): string {
  return timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function addDaysToInstant(instant: number, days: number): number {
  return instant + days * DAY_MS;
}

/** Último minuto do mês do instante, no fuso (ex.: 31/01 23:59:00). */
export function getEndOfMonthInstant(instant: number, timeZone: string): number {
  const local = new Date(instant + zonedTime.getOffsetMinutes(instant, timeZone) * 60_000);
  const endLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0, 23, 59, 0, 0);
  return zonedTime.convertLocalToEpoch(endLocal, timeZone);
}

/**
 * Véspera da próxima troca de horário do fuso (horário de verão começa ou termina): 1 minuto antes
 * da troca. undefined quando o fuso não tem troca nos próximos ~2 anos (ex.: Brasil desde 2019).
 */
export function getOffsetChangeEveInstant(from: number, timeZone: string): number | undefined {
  const change = zonedTime.findNextOffsetChange(from, timeZone);
  return change === undefined ? undefined : change - 60_000;
}

/** Hora local do instante no fuso, no formato de `<input type="datetime-local">` (AAAA-MM-DDTHH:MM:SS). */
export function formatInstantForInput(instant: number, timeZone: string): string {
  const local = new Date(instant + zonedTime.getOffsetMinutes(instant, timeZone) * 60_000);
  return local.toISOString().slice(0, 19);
}

/** Lê o valor do `<input type="datetime-local">` como hora local do fuso; NaN se inválido. */
export function parseInstantFromInput(value: string, timeZone: string): number {
  const match = /^(\d{4,6})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value.trim());
  if (!match) return NaN;
  const [, year, month, day, hour, minute, second = '0', fraction = '0'] = match;
  const localAsUtc = new Date(0);
  localAsUtc.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  localAsUtc.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, '0')));
  return zonedTime.convertLocalToEpoch(localAsUtc.getTime(), timeZone);
}

/** Texto curto do selo (ex.: "02/01/2025 10:00 · America/Manaus · en-US"). */
export function describeTimeTravel(settings: TimeTravelSettings, uiLocale: string): string {
  const parts: string[] = [];
  if (settings.clockMode !== 'real') {
    parts.push(new Intl.DateTimeFormat(uiLocale, {
      dateStyle: 'short', timeStyle: 'short', timeZone: getEffectiveTimeZone(settings.timeZone),
    }).format(settings.instant));
  }
  if (settings.timeZone) parts.push(settings.timeZone);
  if (settings.locale) parts.push(settings.locale);
  return parts.join(' · ');
}

/** Lista de presets válida (o resto fica de fora). */
export function normalizeTimeTravelPresets(value: unknown): TimeTravelPreset[] {
  if (!Array.isArray(value)) return [];
  const presets: TimeTravelPreset[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const settings = normalizeTimeTravelSettings(raw);
    if (!settings || typeof raw.id !== 'string' || typeof raw.name !== 'string' || !raw.name.trim()) continue;
    presets.push({ id: raw.id, name: raw.name.trim(), ...settings });
  }
  return presets;
}
