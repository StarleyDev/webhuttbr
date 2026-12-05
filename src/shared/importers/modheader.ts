/**
 * Importa perfis exportados do ModHeader (Export → JSON). Versões suportadas: perfis da versão 2
 * do formato (ModHeader 4.x a 7.x): `title`, `headers`, `respHeaders`, `urlFilters`
 * (`urlRegex`), `excludeUrlFilters`, `urlReplacements`, `cookieHeaders`/`setCookieHeaders`.
 * Aceita a lista de perfis, um perfil só ou `{ profiles: [...] }`.
 *
 * Cada perfil vira um grupo (desligado). No WebHuttBr só UMA regra vale por requisição, então os
 * headers do perfil ficam juntos numa regra por filtro de URL (sem filtro = todas as URLs):
 * headers de requisição → `request.headers` (valor vazio = remover, como no ModHeader); headers
 * de resposta → `response.headers`; cookies (`cookieHeaders`) → `request.cookies` (valor vazio =
 * apagar) e "set-cookie" da resposta (`setCookieHeaders`) → `response.setCookies`. Cada
 * substituição de URL vira uma regra de redirecionamento.
 */
import type { NameValueOperation, Rule } from '../types';
import {
  addValidatedRule, createImportedGroup, createImportedRule, escapeReplacement, escapeRegex, getString, isRecord,
  type ExternalImportResult, type UnknownRecord,
} from './import-result';

function getModHeaderProfiles(data: unknown): UnknownRecord[] | undefined {
  const list = Array.isArray(data) ? data
    : isRecord(data) && Array.isArray(data.profiles) ? data.profiles
      : isRecord(data) ? [data] : undefined;
  const profiles = list?.filter(isModHeaderProfile);
  return profiles?.length ? profiles : undefined;
}

function isModHeaderProfile(value: unknown): value is UnknownRecord {
  return isRecord(value) && Array.isArray(value.headers)
    && (typeof value.title === 'string' || typeof value.shortTitle === 'string' || Array.isArray(value.respHeaders));
}

export function isModHeaderExport(data: unknown): boolean {
  return !!getModHeaderProfiles(data);
}

interface ModHeaderEntry {
  name: string;
  value: string;
}

/** Linhas ligadas e com nome (`enabled` ausente = ligada, como nas versões antigas). */
function getEnabledEntries(list: unknown): ModHeaderEntry[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is UnknownRecord => isRecord(item) && item.enabled !== false)
    .map((item) => ({ name: getString(item.name).trim(), value: getString(item.value) }))
    .filter((item) => item.name);
}

/** Filtros de URL ligados: o ModHeader guarda a regex em `urlRegex` (antigas: `urlPattern`). */
function getUrlFilters(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is UnknownRecord => isRecord(item) && item.enabled !== false)
    .map((item) => getString(item.urlRegex ?? item.urlPattern).trim())
    .filter(Boolean);
}

/** Perfis do ModHeader; cada um vira um grupo desligado. */
export function convertModHeaderExport(data: unknown): ExternalImportResult {
  const result: ExternalImportResult = { format: 'modheader', groups: [], rules: [], collections: [], skipped: [] };
  (getModHeaderProfiles(data) ?? []).forEach((profile, index) => {
    const profileName = getString(profile.title).trim() || `Profile ${getString(profile.shortTitle, String(index + 1))}`;
    const group = createImportedGroup(profileName);
    const requestHeaders: NameValueOperation[] = getEnabledEntries(profile.headers)
      .map((h) => (h.value === '' ? { op: 'remove', name: h.name, value: '' } : { op: 'set', name: h.name, value: h.value }));
    const responseHeaders = getEnabledEntries(profile.respHeaders);
    const urlFilters = getUrlFilters(profile.urlFilters);
    // Sem filtro, o perfil vale para todas as URLs.
    const patterns = urlFilters.length ? urlFilters : ['^https?://'];

    if (getUrlFilters(profile.excludeUrlFilters).length) result.skipped.push({ name: profileName, reason: 'excludeFilter' });
    const requestCookies: NameValueOperation[] = getEnabledEntries(profile.cookieHeaders)
      .map((c) => (c.value === '' ? { op: 'remove', name: c.name, value: '' } : { op: 'set', name: c.name, value: c.value }));
    const responseCookies = getEnabledEntries(profile.setCookieHeaders);
    const hasPageFilters = ['tabFilters', 'tabGroupFilters', 'windowFilters', 'resFilters', 'timeFilters']
      .some((key) => Array.isArray(profile[key]) && (profile[key] as unknown[]).some((item) => !isRecord(item) || item.enabled !== false));
    if (hasPageFilters) result.skipped.push({ name: profileName, reason: 'pageFilter' });

    if (requestHeaders.length || responseHeaders.length || requestCookies.length || responseCookies.length) {
      patterns.forEach((pattern, patternIndex) => {
        const rule = createImportedRule({
          name: patterns.length > 1 ? `${profileName} (${patternIndex + 1})` : profileName,
          groupId: group.id,
          match: { url: pattern, matchType: 'regex', methods: [] },
          response: {
            headers: responseHeaders.map((h) => ({ ...h })), body: { type: 'none' },
            ...(responseCookies.length ? { setCookies: responseCookies.map((c) => ({ name: c.name, value: c.value })) } : {}),
          },
        });
        rule.request!.headers = requestHeaders.map((op) => ({ ...op }));
        if (requestCookies.length) rule.request!.cookies = requestCookies.map((op) => ({ ...op }));
        addValidatedRule(rule, result);
      });
    }

    // Substituição de URL: troca o trecho da URL (texto) pelo novo valor.
    for (const replacement of getEnabledEntries(profile.urlReplacements)) {
      const rule: Rule = createImportedRule({
        name: `${profileName}: ${replacement.name}`,
        groupId: group.id,
        match: { url: escapeRegex(replacement.name), matchType: 'regex', methods: [] },
      });
      rule.request!.redirectUrl = escapeReplacement(replacement.value);
      addValidatedRule(rule, result);
    }

    if (result.rules.some((rule) => rule.groupId === group.id)) result.groups.push(group);
  });
  return result;
}
