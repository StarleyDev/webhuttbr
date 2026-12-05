/**
 * Troca do User-Agent na requisição (só no motor CDP: o fetch da página não deixa o JS mudar
 * esse header). Os presets são nomes de produto, iguais em qualquer idioma.
 */
import type { HeaderEntry } from './types';

export type UserAgentPresetId = 'iphoneSafari' | 'androidChrome' | 'googlebot' | 'ie11';

export interface UserAgentPreset {
  id: UserAgentPresetId;
  label: string;
  userAgent: string;
}

export const USER_AGENT_PRESETS: UserAgentPreset[] = [
  {
    id: 'iphoneSafari',
    label: 'iPhone · Safari',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  {
    id: 'androidChrome',
    label: 'Android · Chrome',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  },
  {
    id: 'googlebot',
    label: 'Googlebot',
    userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  },
  {
    id: 'ie11',
    label: 'Internet Explorer 11',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko',
  },
];

/** Preset do texto (vazio = sem troca; texto que não é de preset = personalizado). */
export function getUserAgentPresetId(userAgent: string | undefined): UserAgentPresetId | 'custom' | 'none' {
  const value = userAgent?.trim() ?? '';
  if (!value) return 'none';
  return USER_AGENT_PRESETS.find((preset) => preset.userAgent === value)?.id ?? 'custom';
}

/**
 * Headers com o User-Agent trocado. Tira as dicas `Sec-CH-UA*` (Client Hints): elas descrevem o
 * navegador de verdade e desmentiriam o User-Agent novo para quem confere os dois.
 */
export function applyUserAgentToHeaders(headers: HeaderEntry[], userAgent: string | undefined): HeaderEntry[] {
  const value = userAgent?.trim();
  if (!value) return headers;
  const rest = headers.filter((h) => {
    const name = h.name.toLowerCase();
    return name !== 'user-agent' && !name.startsWith('sec-ch-ua');
  });
  return [...rest, { name: 'User-Agent', value }];
}
