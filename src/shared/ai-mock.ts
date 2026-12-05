/**
 * "Gerar mock com IA": usa a IA embutida do Chrome (Gemini Nano, Prompt API `LanguageModel`) para
 * montar um JSON a partir de uma frase. O modelo roda no computador: nada sai da máquina.
 *
 * - Extensões têm a API no Chrome 138+ sem chave no manifest (a permissão do origin trial expirou).
 * - Navegador sem a API (Brave, Chrome antigo, celular) ou máquina sem o requisito = "indisponível",
 *   com o motivo e como habilitar; nada mais quebra.
 * - O Gemini Nano ainda não aceita português como idioma declarado (só en, es, ja, de, fr): a
 *   sessão declara inglês e o prompt pede os textos dos valores em português do Brasil.
 */
import { getBrazilianVariableForFieldName } from './br-data';

/** Estado da IA embutida para a janela: o que mostrar e se o botão Gerar funciona. */
export type AiMockAvailability = 'unsupported' | 'unavailable' | 'downloadable' | 'downloading' | 'available';

/** Recorte da Prompt API que a extensão usa (a API não tem tipos no @types/chrome). */
export interface LanguageModelSession {
  prompt(input: string, options?: { responseConstraint?: unknown; signal?: AbortSignal }): Promise<string>;
  destroy(): void;
}

export interface LanguageModelCreateMonitor {
  addEventListener(type: 'downloadprogress', listener: (event: { loaded: number }) => void): void;
}

export interface LanguageModelApi {
  availability(options?: LanguageModelOptions): Promise<string>;
  create(options?: LanguageModelOptions & {
    signal?: AbortSignal;
    monitor?: (monitor: LanguageModelCreateMonitor) => void;
    initialPrompts?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  }): Promise<LanguageModelSession>;
}

interface LanguageModelOptions {
  expectedInputs?: Array<{ type: 'text'; languages: string[] }>;
  expectedOutputs?: Array<{ type: 'text'; languages: string[] }>;
}

/** Mesmas opções no availability() e no create(), como a documentação pede. */
const LANGUAGE_MODEL_OPTIONS: LanguageModelOptions = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

/** Tamanho máximo da descrição (o contexto do Gemini Nano é pequeno). */
export const AI_MOCK_DESCRIPTION_MAX_CHARS = 1000;

/** Resposta sempre um objeto ou uma lista JSON (saída com restrição, quando o Chrome aceita). */
export const AI_MOCK_RESPONSE_SCHEMA = { anyOf: [{ type: 'object' }, { type: 'array' }] };

const SYSTEM_PROMPT = [
  'You generate realistic mock data for HTTP API responses.',
  'Reply with ONLY one valid JSON value (an object or an array), no explanations and no Markdown.',
  'Use camelCase keys. Write human-readable string values in Brazilian Portuguese.',
  'People, addresses, phone numbers and documents must look Brazilian (CPF, CNPJ, CEP, DDD).',
  'Use ISO 8601 for dates and numbers (not strings) for amounts.',
  'When the user asks for N items, return exactly N items.',
].join(' ');

/** A Prompt API desta página (undefined = navegador sem a IA embutida). */
export function getLanguageModelApi(scope: unknown = globalThis): LanguageModelApi | undefined {
  const api = (scope as { LanguageModel?: unknown }).LanguageModel;
  if (!api || (typeof api !== 'object' && typeof api !== 'function')) return undefined;
  const candidate = api as Partial<LanguageModelApi>;
  return typeof candidate.availability === 'function' && typeof candidate.create === 'function' ? candidate as LanguageModelApi : undefined;
}

/** Estado da IA embutida. Erro ao consultar conta como indisponível (nunca lança). */
export async function getAiMockAvailability(api: LanguageModelApi | undefined): Promise<AiMockAvailability> {
  if (!api) return 'unsupported';
  try {
    const availability = await api.availability(LANGUAGE_MODEL_OPTIONS);
    if (availability === 'available' || availability === 'downloadable' || availability === 'downloading') return availability;
    // Versões antigas da API devolviam "readily"/"after-download".
    if (availability === 'readily') return 'available';
    if (availability === 'after-download') return 'downloadable';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** Texto enviado ao modelo: a descrição do usuário, curta e sem espaços sobrando. */
export function buildAiMockPrompt(description: string): string {
  return `Generate the JSON body for this API response: ${description.trim().slice(0, AI_MOCK_DESCRIPTION_MAX_CHARS)}`;
}

export type AiMockParseResult = { ok: true; value: unknown; text: string } | { ok: false; error: string };

/**
 * JSON da resposta do modelo, formatado. Aceita a resposta embrulhada em ```json … ``` ou com texto
 * em volta (pega do primeiro `{`/`[` ao último `}`/`]`). Só objeto ou lista contam como mock.
 */
export function parseAiMockResponse(raw: string): AiMockParseResult {
  let text = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trim();
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start < 0 || end < start) return { ok: false, error: 'no JSON object or array in the answer' };
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    if (typeof value !== 'object' || value === null) return { ok: false, error: 'not an object or array' };
    return { ok: true, value, text: JSON.stringify(value, null, 2) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Troca os valores de texto de campos conhecidos (cpf, cnpj, cep, telefone…) por variáveis de dado
 * brasileiro (`{{cpf}}`): o modelo inventa CPFs com dígito errado; a variável gera um válido a cada
 * resposta. Devolve uma cópia e quantos valores trocou.
 */
export function replaceBrazilianFieldsWithVariables(value: unknown): { value: unknown; count: number } {
  let count = 0;
  const visit = (node: unknown, fieldName?: string): unknown => {
    if (Array.isArray(node)) return node.map((item) => visit(item, fieldName));
    if (typeof node === 'object' && node !== null) {
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child, key)]));
    }
    const variable = typeof node === 'string' && fieldName ? getBrazilianVariableForFieldName(fieldName) : undefined;
    if (!variable) return node;
    count++;
    return `{{${variable}}}`;
  };
  return { value: visit(value), count };
}

export interface GenerateAiMockOptions {
  signal?: AbortSignal;
  /** Progresso do download do modelo (0 a 1), quando ele ainda não está no computador. */
  onDownloadProgress?: (loaded: number) => void;
}

/**
 * Gera o texto da resposta: cria a sessão (o que dispara o download do modelo, se preciso; deve ser
 * chamado a partir de um clique), pede o JSON com a restrição de formato e, se o Chrome não aceitar a
 * restrição, pede de novo sem ela. A sessão é destruída no fim.
 */
export async function generateAiMockText(api: LanguageModelApi, description: string, options: GenerateAiMockOptions = {}): Promise<string> {
  const session = await api.create({
    ...LANGUAGE_MODEL_OPTIONS,
    signal: options.signal,
    initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }],
    monitor: (monitor) => monitor.addEventListener('downloadprogress', (event) => options.onDownloadProgress?.(event.loaded)),
  });
  try {
    const prompt = buildAiMockPrompt(description);
    try {
      return await session.prompt(prompt, { responseConstraint: AI_MOCK_RESPONSE_SCHEMA, signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
      return await session.prompt(prompt, { signal: options.signal });
    }
  } finally {
    session.destroy();
  }
}
