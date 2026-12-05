/**
 * Biblioteca de respostas reutilizáveis: bodies (com status e headers opcionais) guardados com nome
 * e etiquetas ("usuário admin", "lista vazia", "erro 500 padrão").
 *
 * Uma regra usa a entrada de dois jeitos:
 * - cópia: o texto entra no body (Substituir) e a regra segue independente;
 * - referência: o body Substituir guarda `libraryEntryId`; os motores trocam o conteúdo pelo da
 *   entrada na hora de aplicar (attachLibraryResponsesToRules), então mudar a entrada muda todas as regras.
 */
import { STORAGE_KEYS } from './storage';
import type { BodyAction, HeaderEntry, ResponseLibraryEntry, Rule } from './types';

/** Tamanho máximo do body de uma entrada (as entradas ficam juntas numa chave do storage.local). */
export const LIBRARY_BODY_MAX_CHARS = 512 * 1024;
export const LIBRARY_NAME_MAX_CHARS = 120;
export const LIBRARY_TAGS_MAX = 12;
export const LIBRARY_TAG_MAX_CHARS = 40;
export const LIBRARY_ENTRIES_MAX = 500;

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export async function getResponseLibrary(): Promise<ResponseLibraryEntry[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.responseLibrary);
  return (data[STORAGE_KEYS.responseLibrary] as ResponseLibraryEntry[] | undefined) ?? [];
}

/** Lê, altera e grava a biblioteca sob trava (painel aberto em duas janelas não apaga um ao outro). */
export async function updateResponseLibrary(
  changeEntries: (entries: ResponseLibraryEntry[]) => ResponseLibraryEntry[],
): Promise<ResponseLibraryEntry[]> {
  let next: ResponseLibraryEntry[] = [];
  await navigator.locks.request(STORAGE_KEYS.responseLibrary, async () => {
    next = changeEntries(await getResponseLibrary());
    await chrome.storage.local.set({ [STORAGE_KEYS.responseLibrary]: next });
  });
  return next;
}

export function createLibraryEntry(fields: Pick<ResponseLibraryEntry, 'name' | 'body'> & Partial<ResponseLibraryEntry>, now = Date.now()): ResponseLibraryEntry {
  return {
    id: fields.id ?? crypto.randomUUID(),
    name: fields.name,
    tags: fields.tags ?? [],
    body: fields.body,
    ...(fields.status !== undefined ? { status: fields.status } : {}),
    ...(fields.headers?.length ? { headers: fields.headers } : {}),
    createdAt: fields.createdAt ?? now,
    updatedAt: now,
  };
}

/** "admin, Lista vazia ,  erro" → ["admin", "lista vazia", "erro"] (sem repetição nem vazias). */
export function parseLibraryTags(text: string): string[] {
  const tags = text.split(',').map((tag) => tag.trim().toLowerCase().slice(0, LIBRARY_TAG_MAX_CHARS)).filter(Boolean);
  return [...new Set(tags)].slice(0, LIBRARY_TAGS_MAX);
}

/** Problemas da entrada (chaves i18n e parâmetros), na ordem dos campos. Vazio = válida. */
export function getLibraryEntryProblems(entry: Pick<ResponseLibraryEntry, 'name' | 'body' | 'status' | 'headers' | 'tags'>): Array<'name' | 'nameTooLong' | 'bodyTooLarge' | 'status' | 'header' | 'tags'> {
  const problems: Array<'name' | 'nameTooLong' | 'bodyTooLarge' | 'status' | 'header' | 'tags'> = [];
  if (!entry.name.trim()) problems.push('name');
  else if (entry.name.length > LIBRARY_NAME_MAX_CHARS) problems.push('nameTooLong');
  if (entry.body.length > LIBRARY_BODY_MAX_CHARS) problems.push('bodyTooLarge');
  if (entry.status !== undefined && !(Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599)) problems.push('status');
  if (entry.headers?.some((header) => !HEADER_NAME_PATTERN.test(header.name.trim()))) problems.push('header');
  if (entry.tags.length > LIBRARY_TAGS_MAX) problems.push('tags');
  return problems;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lista importada (export geral) conferida campo a campo; entrada inválida fica de fora. */
export function convertImportedDataToLibraryEntries(value: unknown, now = Date.now()): ResponseLibraryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, LIBRARY_ENTRIES_MAX).flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 100) return [];
    if (typeof item.name !== 'string' || typeof item.body !== 'string') return [];
    const tags = Array.isArray(item.tags) ? parseLibraryTags(item.tags.filter((tag): tag is string => typeof tag === 'string').join(',')) : [];
    const headers: HeaderEntry[] = Array.isArray(item.headers)
      ? item.headers.filter((header): header is HeaderEntry => isRecord(header) && typeof header.name === 'string' && typeof header.value === 'string' && !!header.name.trim())
        .map((header) => ({ name: header.name.trim(), value: header.value }))
      : [];
    const status = typeof item.status === 'number' ? item.status : undefined;
    const entry = createLibraryEntry({
      id: item.id, name: item.name.trim(), body: item.body, tags, status, headers,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : now,
    }, typeof item.updatedAt === 'number' ? item.updatedAt : now);
    return getLibraryEntryProblems(entry).length ? [] : [entry];
  });
}

/** Ids das entradas que a regra usa por referência (body da resposta e passos da sequência). */
export function getLibraryEntryIdsUsedByRule(rule: Pick<Rule, 'response' | 'sequence'>): string[] {
  const bodies: BodyAction[] = [rule.response.body, ...(rule.sequence?.steps.map((step) => step.body) ?? [])];
  return [...new Set(bodies.flatMap((body) => (body.type === 'replace' && body.libraryEntryId ? [body.libraryEntryId] : [])))];
}

/** Quantas regras usam cada entrada por referência. */
export function countLibraryEntryUsage(rules: Array<Pick<Rule, 'response' | 'sequence'>>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const rule of rules) {
    for (const id of getLibraryEntryIdsUsedByRule(rule)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** Headers da entrada que a regra não redefine, antes dos da regra (os da regra vencem). */
export function mergeLibraryHeaders(entryHeaders: HeaderEntry[] | undefined, ruleHeaders: HeaderEntry[]): HeaderEntry[] {
  if (!entryHeaders?.length) return ruleHeaders;
  const ruleNames = new Set(ruleHeaders.map((header) => header.name.trim().toLowerCase()));
  return [...entryHeaders.filter((header) => !ruleNames.has(header.name.trim().toLowerCase())), ...ruleHeaders];
}

function resolveLibraryBody(body: BodyAction, entries: Map<string, ResponseLibraryEntry>): { body: BodyAction; entry?: ResponseLibraryEntry } {
  if (body.type !== 'replace' || !body.libraryEntryId) return { body };
  const entry = entries.get(body.libraryEntryId);
  // Entrada apagada: vale a última cópia guardada na regra.
  if (!entry) return { body };
  return { body: { ...body, content: entry.body }, entry };
}

/**
 * Regras com as referências trocadas pelo conteúdo atual da biblioteca: o body vira o da entrada e,
 * na resposta da regra, o status (se a regra não tem) e os headers da entrada entram também.
 * Nos passos da sequência entram o body e o status. Sem referência, a regra volta igual (mesmo objeto).
 */
export function attachLibraryResponsesToRules<T extends Pick<Rule, 'response' | 'sequence'>>(rules: T[], library: ResponseLibraryEntry[]): T[] {
  if (!library.length) return rules;
  const entries = new Map(library.map((entry) => [entry.id, entry]));
  return rules.map((rule) => {
    if (!getLibraryEntryIdsUsedByRule(rule).length) return rule;
    const main = resolveLibraryBody(rule.response.body, entries);
    const response = main.entry
      ? {
          ...rule.response,
          body: main.body,
          ...(rule.response.status === undefined && main.entry.status !== undefined ? { status: main.entry.status } : {}),
          headers: mergeLibraryHeaders(main.entry.headers, rule.response.headers),
        }
      : rule.response;
    const sequence = rule.sequence
      ? {
          ...rule.sequence,
          steps: rule.sequence.steps.map((step) => {
            const resolved = resolveLibraryBody(step.body, entries);
            if (!resolved.entry) return step;
            return { ...step, body: resolved.body, ...(step.status === undefined && resolved.entry.status !== undefined ? { status: resolved.entry.status } : {}) };
          }),
        }
      : rule.sequence;
    return { ...rule, response, ...(sequence ? { sequence } : {}) };
  });
}

/**
 * Antes de apagar uma entrada: as regras que a usam passam a ter uma cópia (o texto atual) em vez da
 * referência, para nenhuma regra mudar de comportamento sem aviso.
 */
export function convertLibraryReferencesToCopies(rules: Rule[], entry: ResponseLibraryEntry): Rule[] {
  const toCopy = (body: BodyAction): BodyAction =>
    body.type === 'replace' && body.libraryEntryId === entry.id ? { type: 'replace', content: entry.body } : body;
  return rules.map((rule) => {
    if (!getLibraryEntryIdsUsedByRule(rule).includes(entry.id)) return rule;
    return {
      ...rule,
      response: { ...rule.response, body: toCopy(rule.response.body) },
      ...(rule.sequence ? { sequence: { ...rule.sequence, steps: rule.sequence.steps.map((step) => ({ ...step, body: toCopy(step.body) })) } } : {}),
    };
  });
}

/** Busca por nome, etiqueta ou trecho do body (sem diferenciar maiúsculas). Vazio = todas. */
export function filterLibraryEntries(entries: ResponseLibraryEntry[], query: string): ResponseLibraryEntry[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return entries;
  return entries.filter((entry) => {
    const haystack = `${entry.name}\n${entry.tags.join(' ')}\n${entry.body.slice(0, 4000)}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
