/**
 * Injeções de JS/CSS nas páginas: funções puras (sem chrome.* nem i18n), usadas pelo service worker,
 * pelo painel e pelo popup. Validação e importação em injection-validation.ts. Testadas em
 * tests/injections.test.ts.
 */
import { convertWildcardToRegex, isUrlMatching } from './match';
import type { InjectionKind, InjectionRunAt, PageInjection, RuleGroup, Settings } from './types';

export const INJECTION_KINDS: readonly InjectionKind[] = ['js', 'css'];

/** Ordem em que os momentos acontecem no carregamento da página. */
export const INJECTION_RUN_AT_VALUES: readonly InjectionRunAt[] = ['document_start', 'document_end', 'document_idle'];

/** Tamanho máximo do código (o storage.local é compartilhado com as regras). */
export const INJECTION_CODE_MAX_LENGTH = 100_000;

/** Prefixo dos ids no chrome.userScripts (não pode começar com "_"). */
export const USER_SCRIPT_ID_PREFIX = 'webhuttbr-injection-';

/** Páginas onde as injeções podem entrar (as mesmas dos content scripts). */
export const INJECTION_PAGE_MATCHES = ['http://*/*', 'https://*/*', 'file:///*'];

export function isInjectionKind(value: unknown): value is InjectionKind {
  return INJECTION_KINDS.includes(value as InjectionKind);
}

export function isInjectionRunAt(value: unknown): value is InjectionRunAt {
  return INJECTION_RUN_AT_VALUES.includes(value as InjectionRunAt);
}

/** O momento `runAt` já chegou quando a página está em `stage`? */
export function isRunAtReached(runAt: InjectionRunAt, stage: InjectionRunAt): boolean {
  return INJECTION_RUN_AT_VALUES.indexOf(runAt) <= INJECTION_RUN_AT_VALUES.indexOf(stage);
}

/**
 * Injeções que valem de fato: a injeção e o grupo dela ligados, e a extensão ligada. Grupo que
 * não existe mais conta como sem grupo (como nas regras).
 */
export function getEffectiveInjections(injections: PageInjection[], groups: RuleGroup[], settings: Settings): PageInjection[] {
  if (!settings.enabled) return [];
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  return injections.filter((injection) => {
    const group = injection.groupId ? groupsById.get(injection.groupId) : undefined;
    return injection.enabled && (!group || group.enabled);
  });
}

/** Injeções (já efetivas) que valem para a página nesta URL, na ordem da lista. */
export function getInjectionsForPageUrl(injections: PageInjection[], url: string): PageInjection[] {
  return injections.filter((injection) => isUrlMatching(url, injection.match.url, injection.match.matchType));
}

/** Escapa todos os caracteres especiais de regex (inclusive `*`). */
function escapeRegexText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * O padrão de URL como uma regex equivalente a isUrlMatching. Vai dentro do script de usuário, que
 * confere a URL da página antes de rodar (o chrome.userScripts só aceita match patterns, que não
 * expressam "contém" nem regex).
 */
export function convertUrlMatchToRegexSource(pattern: string, matchType: PageInjection['match']['matchType']): string {
  switch (matchType) {
    case 'contains': return escapeRegexText(pattern);
    case 'startsWith': return `^${escapeRegexText(pattern)}`;
    case 'equals': return `^${escapeRegexText(pattern)}$`;
    case 'wildcard': return convertWildcardToRegex(pattern);
    case 'regex': return pattern;
  }
}

/**
 * Código registrado no chrome.userScripts: confere a URL (mesmo casamento das regras), roda o
 * código do usuário numa função (as variáveis não vazam para a página nem entre injeções) e um
 * erro vira aviso no console em vez de quebrar a página. A quebra de linha antes do fecho protege
 * de um comentário `//` na última linha.
 */
export function buildUserScriptCode(injection: Pick<PageInjection, 'name' | 'match' | 'code'>): string {
  const source = JSON.stringify(convertUrlMatchToRegexSource(injection.match.url, injection.match.matchType));
  const label = JSON.stringify(`[WebHuttBr] ${injection.name}:`);
  return `(() => {
let isPageMatching = false;
try { isPageMatching = new RegExp(${source}).test(location.href); } catch {}
if (!isPageMatching) return;
try {
${injection.code}
} catch (error) {
  console.error(${label}, error);
}
})();
`;
}

/** Id do script de usuário de uma injeção. */
export function getUserScriptId(injectionId: string): string {
  return `${USER_SCRIPT_ID_PREFIX}${injectionId}`;
}

/** A injeção passa na busca da lista lateral (nome, padrão ou código)? */
export function isInjectionMatchingSearch(injection: PageInjection, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [injection.name, injection.match.url, injection.code].some((text) => text.toLowerCase().includes(query));
}

/**
 * Versão do Chrome (ou do Chromium por baixo do Brave/Edge) pelo user agent; undefined se não der
 * para saber. Decide qual passo a passo o aviso dos scripts de usuário mostra.
 */
export function getChromeMajorVersion(userAgent: string): number | undefined {
  const match = /Chrome\/(\d+)/.exec(userAgent);
  return match ? Number(match[1]) : undefined;
}

/** Como liberar o chrome.userScripts nesta versão do navegador. */
export type UserScriptsSetupStep = 'unsupported' | 'developerMode' | 'allowUserScripts';

export function getUserScriptsSetupStep(chromeVersion: number | undefined): UserScriptsSetupStep {
  if (chromeVersion !== undefined && chromeVersion < 120) return 'unsupported';
  // Do 138 em diante a chave é por extensão ("Permitir scripts de usuário"); antes, o Modo do desenvolvedor.
  if (chromeVersion !== undefined && chromeVersion < 138) return 'developerMode';
  return 'allowUserScripts';
}
