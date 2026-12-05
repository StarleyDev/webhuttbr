/**
 * Formulário da viagem no tempo (relógio, data/hora, atalhos, fuso, idioma e motor), usado pelo
 * cartão do popup e pela aba do painel. Monta num contêiner e devolve como ler/preencher.
 */
import { createElement } from './dom';
import { t } from './i18n';
import type { TranslationKey } from './i18n/pt-BR';
import {
  SUGGESTED_LOCALES, type TimeTravelClockMode, type TimeTravelEngine, type TimeTravelSettings,
  addDaysToInstant, formatInstantForInput, getEffectiveTimeZone, getEndOfMonthInstant, getOffsetChangeEveInstant,
  getSupportedTimeZones, normalizeTimeTravelSettings, parseInstantFromInput,
} from './time-travel';

export interface TimeTravelFormValue extends TimeTravelSettings {
  engine: TimeTravelEngine;
}

export interface TimeTravelForm {
  element: HTMLElement;
  /** Configuração do formulário, ou o erro (já traduzido) do primeiro campo inválido. */
  readValue(): { value: TimeTravelFormValue } | { error: string; field: HTMLElement };
  setValue(value: TimeTravelFormValue): void;
}

const CLOCK_MODES: Array<{ value: TimeTravelClockMode; labelKey: TranslationKey; titleKey: TranslationKey }> = [
  { value: 'frozen', labelKey: 'timeTravel.clockFrozen', titleKey: 'timeTravel.clockFrozenTitle' },
  { value: 'running', labelKey: 'timeTravel.clockRunning', titleKey: 'timeTravel.clockRunningTitle' },
  { value: 'real', labelKey: 'timeTravel.clockReal', titleKey: 'timeTravel.clockRealTitle' },
];

const ENGINES: Array<{ value: TimeTravelEngine; labelKey: TranslationKey; titleKey: TranslationKey }> = [
  { value: 'page', labelKey: 'timeTravel.enginePage', titleKey: 'timeTravel.enginePageTitle' },
  { value: 'cdp', labelKey: 'timeTravel.engineCdp', titleKey: 'timeTravel.engineCdpTitle' },
];

let formCount = 0;

/** Grupo de botões exclusivos (rádio): setas não, Tab/Enter/Espaço sim, como o resto do painel. */
function createChoiceGroup<T extends string>(
  labelText: string,
  choices: Array<{ value: T; labelKey: TranslationKey; titleKey: TranslationKey }>,
  onSelect: (value: T) => void,
): { element: HTMLElement; select(value: T): void; getValue(): T } {
  let current = choices[0].value;
  const buttons = choices.map((choice) => createElement('button', {
    type: 'button', 'data-value': choice.value, title: t(choice.titleKey), 'aria-pressed': 'false',
    onclick: () => {
      select(choice.value);
      onSelect(choice.value);
    },
  }, t(choice.labelKey)));
  function select(value: T): void {
    current = value;
    for (const button of buttons) {
      const isActive = button.dataset.value === value;
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-pressed', String(isActive));
    }
  }
  select(current);
  const element = createElement('div', { class: 'segmented time-travel-choices', role: 'group', 'aria-label': labelText }, ...buttons);
  return { element, select, getValue: () => current };
}

export function createTimeTravelForm(options: { compact?: boolean } = {}): TimeTravelForm {
  const id = `time-travel-${++formCount}`;
  const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const dateInput = createElement('input', {
    type: 'datetime-local', step: '1', id: `${id}-date`, class: 'time-travel-date', 'aria-describedby': `${id}-date-help`,
  });
  const zoneInput = createElement('input', {
    type: 'text', id: `${id}-zone`, list: `${id}-zones`, autocomplete: 'off', spellcheck: 'false',
    placeholder: t('timeTravel.zonePlaceholder', { zone: browserTimeZone }),
  });
  const localeInput = createElement('input', {
    type: 'text', id: `${id}-locale`, list: `${id}-locales`, autocomplete: 'off', spellcheck: 'false',
    placeholder: t('timeTravel.localePlaceholder', { locale: navigator.language }),
  });
  const zoneList = createElement('datalist', { id: `${id}-zones` },
    ...getSupportedTimeZones().map((zone) => createElement('option', { value: zone })));
  const localeList = createElement('datalist', { id: `${id}-locales` },
    ...SUGGESTED_LOCALES.map((locale) => createElement('option', { value: locale })));

  const clock = createChoiceGroup(t('timeTravel.clockLabel'), CLOCK_MODES, () => updateDateState());
  const engine = createChoiceGroup(t('timeTravel.engineLabel'), ENGINES, () => updateEngineHelp());
  const engineHelp = createElement('p', { class: 'help time-travel-engine-help', id: `${id}-engine-help` });
  engine.element.setAttribute('aria-describedby', engineHelp.id);
  const dateHelp = createElement('span', { class: 'help', id: `${id}-date-help` });

  function getZone(): string {
    const value = zoneInput.value.trim();
    return getEffectiveTimeZone(value && normalizeTimeTravelSettings({ clockMode: 'real', instant: 0, timeZone: value }) ? value : undefined);
  }

  /** Instante do campo; vazio ou inválido = agora. */
  function getDateInstant(): number {
    const instant = parseInstantFromInput(dateInput.value, getZone());
    return Number.isNaN(instant) ? Date.now() : instant;
  }

  function setDateInstant(instant: number): void {
    dateInput.value = formatInstantForInput(instant, getZone());
    updateDateState();
  }

  const shortcutButtons: HTMLButtonElement[] = [];
  function addShortcut(labelKey: TranslationKey, titleKey: TranslationKey, getInstant: () => number | undefined, onMissing?: () => void): void {
    const button = createElement('button', {
      type: 'button', class: 'btn btn-sm time-travel-shortcut', title: t(titleKey),
      onclick: () => {
        const instant = getInstant();
        if (instant === undefined) {
          onMissing?.();
          return;
        }
        if (clock.getValue() === 'real') clock.select('frozen');
        setDateInstant(instant);
      },
    }, t(labelKey));
    shortcutButtons.push(button);
  }
  addShortcut('timeTravel.shortcutNow', 'timeTravel.shortcutNowTitle', () => Date.now());
  addShortcut('timeTravel.shortcutPlusDay', 'timeTravel.shortcutPlusDayTitle', () => addDaysToInstant(getDateInstant(), 1));
  addShortcut('timeTravel.shortcutPlus30Days', 'timeTravel.shortcutPlus30DaysTitle', () => addDaysToInstant(getDateInstant(), 30));
  addShortcut('timeTravel.shortcutEndOfMonth', 'timeTravel.shortcutEndOfMonthTitle', () => getEndOfMonthInstant(getDateInstant(), getZone()));
  addShortcut('timeTravel.shortcutDstEve', 'timeTravel.shortcutDstEveTitle', () => getOffsetChangeEveInstant(getDateInstant(), getZone()), () => {
    dateHelp.textContent = t('timeTravel.noOffsetChange', { zone: getZone() });
  });

  function updateDateState(): void {
    const isReal = clock.getValue() === 'real';
    dateInput.disabled = isReal;
    dateHelp.textContent = isReal ? t('timeTravel.dateHelpReal') : t('timeTravel.dateHelp', { zone: getZone() });
  }

  function updateEngineHelp(): void {
    engineHelp.textContent = t(engine.getValue() === 'cdp' ? 'timeTravel.engineCdpHelp' : 'timeTravel.enginePageHelp');
  }

  zoneInput.addEventListener('change', updateDateState);

  const field = (labelKey: TranslationKey, control: HTMLElement, ...extra: HTMLElement[]) =>
    createElement('div', { class: 'field time-travel-field' },
      createElement('label', { for: control.id }, t(labelKey)), control, ...extra);

  const element = createElement('div', { class: `time-travel-form${options.compact ? ' is-compact' : ''}` },
    createElement('div', { class: 'time-travel-field' },
      createElement('span', { class: 'time-travel-label', 'aria-hidden': 'true' }, t('timeTravel.clockLabel')), clock.element),
    field('timeTravel.dateLabel', dateInput, dateHelp),
    createElement('div', { class: 'time-travel-shortcuts', role: 'group', 'aria-label': t('timeTravel.shortcutsLabel') }, ...shortcutButtons),
    createElement('div', { class: 'time-travel-grid' },
      field('timeTravel.zoneLabel', zoneInput, zoneList),
      field('timeTravel.localeLabel', localeInput, localeList)),
    createElement('div', { class: 'time-travel-field' },
      createElement('span', { class: 'time-travel-label', 'aria-hidden': 'true' }, t('timeTravel.engineLabel')), engine.element, engineHelp),
  );

  function setValue(value: TimeTravelFormValue): void {
    clock.select(value.clockMode);
    engine.select(value.engine);
    zoneInput.value = value.timeZone ?? '';
    localeInput.value = value.locale ?? '';
    setDateInstant(value.clockMode === 'real' ? Date.now() : value.instant);
    updateEngineHelp();
  }

  function readValue(): ReturnType<TimeTravelForm['readValue']> {
    const timeZone = zoneInput.value.trim();
    const locale = localeInput.value.trim();
    if (timeZone && !normalizeTimeTravelSettings({ clockMode: 'real', instant: 0, timeZone })) {
      return { error: t('timeTravel.invalidZone', { zone: timeZone }), field: zoneInput };
    }
    if (locale && !normalizeTimeTravelSettings({ clockMode: 'real', instant: 0, locale })) {
      return { error: t('timeTravel.invalidLocale', { locale }), field: localeInput };
    }
    const clockMode = clock.getValue();
    const instant = clockMode === 'real' ? 0 : parseInstantFromInput(dateInput.value, getZone());
    if (Number.isNaN(instant)) return { error: t('timeTravel.invalidDate'), field: dateInput };
    const settings = normalizeTimeTravelSettings({ clockMode, instant, timeZone, locale });
    if (!settings) return { error: t('timeTravel.invalidDate'), field: dateInput };
    return { value: { ...settings, engine: engine.getValue() } };
  }

  setValue({ clockMode: 'frozen', instant: Date.now(), engine: 'page' });
  return { element, readValue, setValue };
}
