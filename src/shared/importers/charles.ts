/**
 * Importa "Map Remote" e "Rewrite" do Charles Proxy exportados em XML (Tools → Rewrite/Map Remote
 * → Export, `.xml`; ou File → Export Settings, `.config`). Versão suportada: o XML com
 * `<?charles serialisation-version='2.0' ?>` (Charles 4.x e 5.x). Os elementos são procurados em
 * qualquer nível, então tanto o arquivo de uma ferramenta quanto o de todas as configurações servem.
 *
 * Tipos de regra do Rewrite (`ruleType`): 1 adicionar header, 2 remover header, 3 alterar header,
 * 4 host, 5 caminho, 6 URL, 7 body, 8 adicionar query param, 9 alterar query param, 10 remover
 * query param, 11 status da resposta. No WebHuttBr só UMA regra vale por requisição: cada
 * conjunto do Rewrite vira uma regra por local (as regras do conjunto juntas), num grupo
 * desligado com o nome do conjunto.
 */
import type { Rule } from '../types';
import {
  addValidatedRule, createImportedGroup, createImportedRule, escapeReplacement, escapeRegex,
  type ExternalImportResult, type ImportSkippedItem,
} from './import-result';
import { findXmlDescendants, getXmlChild, getXmlChildText, parseXml, type XmlElement } from './xml';

/** O texto parece XML (o arquivo do Charles)? */
export function isXmlText(text: string): boolean {
  return /^\s*(?:﻿)?</.test(text);
}

export function isCharlesExport(root: XmlElement): boolean {
  return findXmlDescendants(root, 'rewriteSet').length > 0 || findXmlDescendants(root, 'mapMapping').length > 0
    || root.name === 'rewriteSet-array' || root.name === 'mapRemote';
}

const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443' };

/** Curinga do Charles (`*` qualquer sequência, `?` um caractere) em regex sem captura. */
function convertCharlesWildcard(text: string, anyChar = '.'): string {
  let regex = '';
  for (const char of text) {
    if (char === '*') regex += `${anyChar}*`;
    else if (char === '?') regex += anyChar;
    else regex += escapeRegex(char);
  }
  return regex;
}

interface CharlesLocation {
  protocol: string;
  host: string;
  port: string;
  path: string;
  query: string;
}

function readLocation(element: XmlElement | undefined): CharlesLocation {
  return {
    protocol: getXmlChildText(element, 'protocol').toLowerCase(),
    host: getXmlChildText(element, 'host'),
    port: getXmlChildText(element, 'port'),
    path: getXmlChildText(element, 'path'),
    query: getXmlChildText(element, 'query'),
  };
}

/**
 * Regex de um local. Com `isCapturing` (Map Remote), cada parte fica num grupo de captura:
 * $1 protocolo, $2 host, $3 porta (com os dois-pontos), $4 caminho, $5 query (com a `?`). Sem,
 * os grupos não capturam (o Rewrite usa a regex dentro de um lookahead e conta com o $1 dele).
 */
function buildLocationRegex(location: CharlesLocation, { isCapturing = false } = {}): string {
  const protocol = location.protocol && location.protocol !== '*' ? convertCharlesWildcard(location.protocol) : 'https?';
  const host = location.host && location.host !== '*' ? convertCharlesWildcard(location.host, '[^/:?#]') : '[^/:?#]+';
  let port = '(?::\\d+)?';
  if (location.port && location.port !== '*') {
    // A porta padrão não aparece na URL.
    port = DEFAULT_PORTS[location.protocol] === location.port ? `(?::${location.port})?` : `:${escapeRegex(location.port)}`;
  }
  const path = location.path && location.path !== '*' ? convertCharlesWildcard(location.path, '[^?#]') : '(?:/[^?#]*)?';
  const query = location.query ? `\\?${convertCharlesWildcard(location.query, '[^#]')}` : '(?:\\?[^#]*)?';
  const open = isCapturing ? '(' : '(?:';
  return `^${open}${protocol})://${open}${host})${open}${port})${open}${path})${open}${query})(?:#.*)?$`;
}

/** Locais ligados do conjunto; sem nenhum, o conjunto vale para todas as URLs. */
function getSetLocations(set: XmlElement): CharlesLocation[] {
  const matches = findXmlDescendants(getXmlChild(set, 'hosts') ?? set, 'locationMatch')
    .filter((match) => getXmlChildText(match, 'enabled') !== 'false');
  return matches.length ? matches.map((match) => readLocation(getXmlChild(match, 'location'))) : [{ protocol: '', host: '', port: '', path: '', query: '' }];
}

function describeLocation(location: CharlesLocation): string {
  return `${location.protocol || '*'}://${location.host || '*'}${location.port ? `:${location.port}` : ''}${location.path || '/*'}${location.query ? `?${location.query}` : ''}`;
}

// ───────────────────────────── Map Remote ─────────────────────────────

function convertMapMapping(mapping: XmlElement, groupId: string, result: ExternalImportResult): void {
  const source = readLocation(getXmlChild(mapping, 'sourceLocation'));
  const destination = readLocation(getXmlChild(mapping, 'destLocation'));
  const literal = (text: string) => escapeReplacement(text);
  let port = '$3';
  if (destination.port) port = DEFAULT_PORTS[destination.protocol || 'http'] === destination.port ? '' : `:${literal(destination.port)}`;
  else if (destination.host) port = '';
  const target = `${destination.protocol ? literal(destination.protocol) : '$1'}://${destination.host ? literal(destination.host) : '$2'}${port}`
    + `${destination.path ? literal(destination.path) : '$4'}${destination.query ? `?${literal(destination.query)}` : '$5'}`;
  const rule = createImportedRule({
    name: `Map Remote: ${describeLocation(source)}`,
    enabled: getXmlChildText(mapping, 'enabled') !== 'false',
    groupId,
    match: { url: buildLocationRegex(source, { isCapturing: true }), matchType: 'regex', methods: [] },
  });
  rule.request!.redirectUrl = target;
  addValidatedRule(rule, result);
}

// ───────────────────────────── Rewrite ─────────────────────────────

interface RewriteRuleData {
  type: number;
  matchHeader: string;
  matchValue: string;
  newHeader: string;
  newValue: string;
  isMatchHeaderRegex: boolean;
  isMatchValueRegex: boolean;
  isRequest: boolean;
  isResponse: boolean;
  isWholeValue: boolean;
  isCaseSensitive: boolean;
}

function readRewriteRule(element: XmlElement): RewriteRuleData {
  // Valores de body e header podem ter espaços de propósito: sem aparar.
  const rawText = (name: string) => getXmlChild(element, name)?.text ?? '';
  const flag = (name: string) => getXmlChildText(element, name) === 'true';
  return {
    type: Number(getXmlChildText(element, 'ruleType')),
    matchHeader: getXmlChildText(element, 'matchHeader'),
    matchValue: rawText('matchValue'),
    newHeader: getXmlChildText(element, 'newHeader'),
    newValue: rawText('newValue'),
    isMatchHeaderRegex: flag('matchHeaderRegex'),
    isMatchValueRegex: flag('matchValueRegex'),
    isRequest: flag('matchRequest'),
    isResponse: flag('matchResponse'),
    isWholeValue: flag('matchWholeValue'),
    isCaseSensitive: flag('caseSensitive'),
  };
}

const REWRITE_TYPE_NAMES: Record<number, string> = {
  1: 'Add Header', 2: 'Remove Header', 3: 'Modify Header', 4: 'Host', 5: 'Path', 6: 'URL', 7: 'Body',
  8: 'Add Query Param', 9: 'Modify Query Param', 10: 'Remove Query Param', 11: 'Response Status',
};

function upsertByName<T extends { name: string }>(list: T[], item: T): void {
  const index = list.findIndex((entry) => entry.name.toLowerCase() === item.name.toLowerCase());
  if (index >= 0) list[index] = item;
  else list.push(item);
}

/** Desloca os $N da substituição em `shift` (a regex montada ganhou grupos antes do valor). */
function shiftReplacementGroups(replacement: string, shift: number): string {
  return replacement.replace(/\$(\d+)/g, (_whole, group: string) => `$${Number(group) + shift}`);
}

/**
 * Host, caminho ou URL: redireciona trocando só o trecho que casou. A regex da regra passa a
 * conferir o local (lookahead) e capturar tudo antes do trecho em $1.
 */
function applyUrlRewrite(rule: Rule, data: RewriteRuleData, locationRegex: string): void {
  const value = data.isMatchValueRegex ? data.matchValue : escapeRegex(data.matchValue);
  const prefixByType: Record<number, string> = { 4: '[a-z]+://[^/?#]*?', 5: '[a-z]+://[^/?#]*[^?#]*?', 6: '[\\s\\S]*?' };
  const wholeByType: Record<number, string> = { 4: '([a-z]+://)[^/:?#]+', 5: '([a-z]+://[^/?#]*)[^?#]*', 6: '()[\\s\\S]*' };
  const lookahead = `(?=${locationRegex})`;
  rule.match.url = data.matchValue ? `^${lookahead}(${prefixByType[data.type]})(?:${value})` : `^${lookahead}${wholeByType[data.type]}`;
  rule.match.matchType = 'regex';
  const replacement = data.isMatchValueRegex ? shiftReplacementGroups(data.newValue, 1) : escapeReplacement(data.newValue);
  rule.request!.redirectUrl = `$1${replacement}`;
}

/** Aplica uma regra do Rewrite na regra do WebHuttBr; o que não cabe vai para `skipped`. */
function applyRewriteRule(rule: Rule, data: RewriteRuleData, locationRegex: string, setName: string, skipped: ImportSkippedItem[]): void {
  const typeName = REWRITE_TYPE_NAMES[data.type] ?? `ruleType ${data.type}`;
  const skip = (reason: ImportSkippedItem['reason'], detail = typeName): void => {
    skipped.push({ name: setName, reason, detail });
  };
  const request = rule.request!;
  // Sem "request" nem "response" marcados, o Charles aplica na requisição.
  const isRequest = data.isRequest || !data.isResponse;
  switch (data.type) {
    case 1: {
      if (!data.newHeader) return;
      if (isRequest) upsertByName(request.headers, { op: 'set', name: data.newHeader, value: data.newValue });
      if (data.isResponse) upsertByName(rule.response.headers, { name: data.newHeader, value: data.newValue });
      return;
    }
    case 2: {
      if (data.isMatchHeaderRegex) return skip('regexHeaderName');
      if (data.matchValue) return skip('partialValue');
      if (isRequest && data.matchHeader) upsertByName(request.headers, { op: 'remove', name: data.matchHeader, value: '' });
      if (data.isResponse) skip('responseHeaderRemoval', data.matchHeader);
      return;
    }
    case 3: {
      if (data.isMatchHeaderRegex) return skip('regexHeaderName');
      if (data.matchValue || data.isMatchValueRegex) return skip('partialValue');
      const name = data.newHeader || data.matchHeader;
      if (!name) return;
      if (isRequest) {
        if (data.matchHeader && data.matchHeader.toLowerCase() !== name.toLowerCase()) {
          upsertByName(request.headers, { op: 'remove', name: data.matchHeader, value: '' });
        }
        upsertByName(request.headers, { op: 'set', name, value: data.newValue });
      }
      if (data.isResponse) {
        if (data.matchHeader && data.matchHeader.toLowerCase() !== name.toLowerCase()) skip('responseHeaderRemoval', data.matchHeader);
        upsertByName(rule.response.headers, { name, value: data.newValue });
      }
      return;
    }
    case 4: case 5: case 6: {
      if (request.redirectUrl) return skip('conflict');
      applyUrlRewrite(rule, data, locationRegex);
      return;
    }
    case 7: {
      const source = data.matchValue ? (data.isMatchValueRegex ? data.matchValue : escapeRegex(data.matchValue)) : '[\\s\\S]*';
      const pattern = data.isWholeValue || !data.matchValue ? `^(?:${source})$` : source;
      const body = {
        type: 'regex' as const, pattern, flags: data.isCaseSensitive ? 'g' : 'gi',
        replacement: data.isMatchValueRegex ? data.newValue : escapeReplacement(data.newValue),
      };
      if (isRequest) {
        if (request.body.type !== 'none') skip('conflict');
        else request.body = body;
      }
      if (data.isResponse) {
        if (rule.response.body.type !== 'none') skip('conflict');
        else rule.response.body = { ...body };
      }
      return;
    }
    case 8: case 9: case 10: {
      if (data.isMatchHeaderRegex) return skip('regexHeaderName');
      if (data.type !== 8 && data.matchValue) return skip('partialValue');
      if (data.type === 10) {
        if (data.matchHeader) upsertByName(request.queryParams, { op: 'remove', name: data.matchHeader, value: '' });
        return;
      }
      const name = data.newHeader || data.matchHeader;
      if (!name) return;
      if (data.type === 9 && data.matchHeader && data.matchHeader !== name) {
        upsertByName(request.queryParams, { op: 'remove', name: data.matchHeader, value: '' });
      }
      upsertByName(request.queryParams, { op: 'set', name, value: data.newValue });
      return;
    }
    case 11: {
      const status = parseInt(data.newValue.trim(), 10);
      if (!Number.isInteger(status)) return skip('partialValue');
      if (rule.response.status !== undefined) return skip('conflict');
      rule.response.status = status;
      if (/^\d{3}$/.test(data.matchValue.trim())) rule.response.whenStatus = data.matchValue.trim();
      return;
    }
    default:
      skip('unsupportedType');
  }
}

function convertRewriteSet(set: XmlElement, result: ExternalImportResult): void {
  const setName = getXmlChildText(set, 'name') || 'Rewrite';
  const group = createImportedGroup(setName);
  const activeRules = findXmlDescendants(getXmlChild(set, 'rules') ?? set, 'rewriteRule')
    .filter((element) => getXmlChildText(element, 'active') !== 'false')
    .map(readRewriteRule);
  if (activeRules.length === 0) return;
  const locations = getSetLocations(set);
  locations.forEach((location, index) => {
    const locationRegex = buildLocationRegex(location);
    const rule = createImportedRule({
      name: locations.length > 1 ? `${setName} (${describeLocation(location)})` : setName,
      enabled: getXmlChildText(set, 'active') !== 'false',
      groupId: group.id,
      match: { url: locationRegex, matchType: 'regex', methods: [] },
    });
    // Os avisos de cada regra do conjunto saem uma vez só (não por local).
    const skipped = index === 0 ? result.skipped : [];
    activeRules.forEach((data) => applyRewriteRule(rule, data, locationRegex, setName, skipped));
    const hasChanges = rule.request!.redirectUrl || rule.request!.headers.length || rule.request!.queryParams.length
      || rule.request!.body.type !== 'none' || rule.response.headers.length || rule.response.body.type !== 'none'
      || rule.response.status !== undefined;
    if (hasChanges) addValidatedRule(rule, result);
  });
  if (result.rules.some((rule) => rule.groupId === group.id)) result.groups.push(group);
}

/** Map Remote e conjuntos do Rewrite; `mapRemoteGroupName` = grupo dos Map Remote. */
export function convertCharlesExport(root: XmlElement, mapRemoteGroupName: string): ExternalImportResult {
  const result: ExternalImportResult = { format: 'charles', groups: [], rules: [], collections: [], skipped: [] };
  const mappings = findXmlDescendants(root, 'mapMapping');
  if (mappings.length) {
    const group = createImportedGroup(mapRemoteGroupName);
    mappings.forEach((mapping) => convertMapMapping(mapping, group.id, result));
    if (result.rules.some((rule) => rule.groupId === group.id)) result.groups.push(group);
  }
  findXmlDescendants(root, 'rewriteSet').forEach((set) => convertRewriteSet(set, result));
  // Map Local serve arquivo do disco: não há como levar o arquivo junto.
  findXmlDescendants(root, 'mapLocalMapping').forEach((mapping) => {
    result.skipped.push({ name: `Map Local: ${describeLocation(readLocation(getXmlChild(mapping, 'sourceLocation')))}`, reason: 'redirectToFile' });
  });
  return result;
}

/** Lê o texto do arquivo como XML do Charles (lança se o XML for inválido). */
export function parseCharlesXml(text: string): XmlElement {
  return parseXml(text.replace(/^﻿/, ''));
}
