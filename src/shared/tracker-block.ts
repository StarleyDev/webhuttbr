/**
 * Atalho "Bloquear rastreadores": uma lista curta e editável de domínios de analytics/pixel e o
 * grupo de regras que os derruba (falha de rede) ou responde vazio (204). Só dados e funções puras.
 *
 * Motor CDP (padrão): pega scripts, pixels (imagens), beacons e fetch/XHR. Motor página: só o que o
 * JS do site chama por fetch/XHR (o <script src> do Google Tag Manager, por exemplo, passa).
 */
import { t } from './i18n';
import { createEmptyRule } from './storage';
import type { Rule, RuleEngine, RuleScope } from './types';

export interface TrackerDomain {
  /** Host (o subdomínio entra no curinga) e, opcionalmente, o começo do caminho: `facebook.com/tr`. */
  entry: string;
  /** Nome do serviço (marca: não se traduz). */
  name: string;
}

/** Lista embutida: os mais comuns em sites brasileiros e internacionais. */
export const DEFAULT_TRACKER_DOMAINS: TrackerDomain[] = [
  { entry: 'google-analytics.com', name: 'Google Analytics' },
  { entry: 'analytics.google.com', name: 'Google Analytics' },
  { entry: 'googletagmanager.com', name: 'Google Tag Manager' },
  { entry: 'doubleclick.net', name: 'Google Ads (DoubleClick)' },
  { entry: 'connect.facebook.net', name: 'Meta Pixel' },
  { entry: 'facebook.com/tr', name: 'Meta Pixel' },
  { entry: 'hotjar.com', name: 'Hotjar' },
  { entry: 'hotjar.io', name: 'Hotjar' },
  { entry: 'clarity.ms', name: 'Microsoft Clarity' },
  { entry: 'bat.bing.com', name: 'Microsoft Ads (UET)' },
  { entry: 'segment.com', name: 'Segment' },
  { entry: 'segment.io', name: 'Segment' },
  { entry: 'analytics.tiktok.com', name: 'TikTok Pixel' },
  { entry: 'snap.licdn.com', name: 'LinkedIn Insight' },
  { entry: 'px.ads.linkedin.com', name: 'LinkedIn Insight' },
  { entry: 'mixpanel.com', name: 'Mixpanel' },
  { entry: 'mxpnl.com', name: 'Mixpanel' },
  { entry: 'amplitude.com', name: 'Amplitude' },
  { entry: 'static.ads-twitter.com', name: 'X (Twitter) Pixel' },
];

/** O que a regra faz com a chamada ao rastreador. */
export type TrackerBlockBehavior = 'fail' | 'empty';

export interface TrackerBlockOptions {
  entries: string[];
  behavior: TrackerBlockBehavior;
  engine: RuleEngine;
  scope: RuleScope;
}

const ENTRY_PATTERN = /^([a-z0-9-]+(\.[a-z0-9-]+)+|localhost)(:\d{1,5})?(\/[^\s*?#]*)?$/i;

/** Texto da lista (uma entrada por linha; `#` comenta) → entradas válidas, sem protocolo e sem repetir. */
export function parseTrackerList(text: string): { entries: string[]; invalid: string[] } {
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const value = line.replace(/#.*$/, '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\*\.?/, '').replace(/\/+$/, '');
    if (!value) continue;
    if (!ENTRY_PATTERN.test(value)) invalid.push(line.trim());
    else if (!entries.includes(value.toLowerCase())) entries.push(value.toLowerCase());
  }
  return { entries, invalid };
}

/** Texto inicial da lista no formulário (uma entrada por linha). */
export function formatDefaultTrackerList(): string {
  return DEFAULT_TRACKER_DOMAINS.map((tracker) => tracker.entry).join('\n');
}

/** Nome do serviço da lista embutida, ou a própria entrada. */
export function getTrackerName(entry: string): string {
  return DEFAULT_TRACKER_DOMAINS.find((tracker) => tracker.entry === entry)?.name ?? entry;
}

/**
 * Curinga da entrada: qualquer protocolo e subdomínio (`*://*hotjar.com/*` pega `static.hotjar.com`
 * e `hotjar.com`); com caminho, só ele (`*://*facebook.com/tr*`). Curinga simples também vira o
 * pré-filtro do CDP, sem pausar as outras requisições da aba.
 */
export function buildTrackerUrlPattern(entry: string): string {
  const slash = entry.indexOf('/');
  return slash < 0 ? `*://*${entry}/*` : `*://*${entry}*`;
}

export function buildTrackerBlockRules(options: TrackerBlockOptions, groupId?: string): Rule[] {
  return options.entries.map((entry) => createEmptyRule({
    groupId,
    name: t('trackers.ruleName', { name: getTrackerName(entry) }),
    scope: options.scope,
    engine: options.engine,
    match: { url: buildTrackerUrlPattern(entry), matchType: 'wildcard', methods: [] },
    ...(options.behavior === 'fail'
      ? { mode: 'fail' as const, failureReason: 'blocked' as const }
      : { mode: 'mock' as const, response: { status: 204, headers: [], body: { type: 'none' as const } } }),
  }));
}
