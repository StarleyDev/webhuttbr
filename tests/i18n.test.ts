import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/shared/i18n/en';
import { detectBrowserLanguage, isDefaultRuleName, isLanguage, setCurrentLanguage, t } from '../src/shared/i18n';
import { ptBR } from '../src/shared/i18n/pt-BR';

const getPlaceholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('i18n', () => {
  it('en tem as mesmas chaves e os mesmos {placeholders} da referência pt-BR', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ptBR).sort());
    for (const key of Object.keys(ptBR) as Array<keyof typeof ptBR>) {
      expect(getPlaceholders(en[key]), key).toEqual(getPlaceholders(ptBR[key]));
    }
  });

  it('nenhum texto em inglês ficou igual ao português por esquecimento (fora termos técnicos)', () => {
    const sameOnPurpose = new Set(['Header', 'Status', 'URL', 'Log', 'Regex', 'Fetch/XHR', 'JS', 'CSS', 'global', 'original', 'Popup', 'Query params', 'Param', 'HAR — {file}', 'Mock', 'LGPD', 'Console', 'Personas', 'Feature flags', 'Proxy', 'Proxy:', 'Proxy: {name}', 'Map Remote']);
    const untranslated = Object.keys(ptBR).filter((key) => {
      const text = ptBR[key as keyof typeof ptBR];
      return text === en[key as keyof typeof en] && /[a-zà-ÿ]{4,}/i.test(text) && !sameOnPurpose.has(text);
    });
    expect(untranslated).toEqual([]);
  });

  it('troca de idioma e interpola os valores', () => {
    setCurrentLanguage('en');
    expect(t('panel.confirmDeleteRule', { name: 'x' })).toBe('Delete the rule "x"?');
    setCurrentLanguage('pt-BR');
    expect(t('panel.confirmDeleteRule', { name: 'x' })).toBe('Excluir a regra "x"?');
    expect(t('popup.groupRuleCount', { count: 3 })).toBe('3 regra(s)');
  });

  it('reconhece o nome padrão da regra em qualquer idioma e valida o id do idioma', () => {
    expect(isDefaultRuleName('Nova regra')).toBe(true);
    expect(isDefaultRuleName('New rule')).toBe(true);
    expect(isDefaultRuleName('Checkout')).toBe(false);
    expect(isLanguage('en')).toBe(true);
    expect(isLanguage('es')).toBe(false);
  });

  describe('sem idioma salvo, segue o navegador', () => {
    afterEach(() => vi.unstubAllGlobals());
    it.each([
      ['pt-BR', 'pt-BR'], ['pt-PT', 'pt-BR'], ['pt', 'pt-BR'],
      ['en-US', 'en'], ['en-GB', 'en'], ['es-ES', 'en'], ['', 'en'],
    ])('navegador %s → %s', (browserLanguage, expected) => {
      vi.stubGlobal('navigator', { language: browserLanguage });
      expect(detectBrowserLanguage()).toBe(expected);
    });
  });
});
