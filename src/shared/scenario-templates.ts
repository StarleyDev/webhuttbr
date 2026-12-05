/**
 * Cenários prontos (galeria do painel): modelos que viram um grupo ligado com 1 a 3 regras, já
 * com o padrão de URL que o usuário informou. Só dados e funções puras: os testes conferem que
 * cada modelo gera regras válidas por `getRuleValidationErrors`.
 */
import { t } from './i18n';
import type { TranslationKey } from './i18n/pt-BR';
import type { IconName, IconTone } from './icons';
import { createEmptyRule } from './storage';
import { THROTTLE_PRESETS } from './throttle';
import type { HeaderEntry, Rule, UrlMatchType } from './types';

/** O que o usuário informa na galeria. */
export interface ScenarioInput {
  /** "Qual URL/API?": trecho da URL, URL inteira ou padrão com `*`. */
  url: string;
  /** Só no "Lista vazia": campo da lista no JSON (`items`, `data.results`). Vazio = a resposta inteira vira `[]`. */
  listField?: string;
}

/** O que muda numa regra do cenário em relação à regra vazia (a URL entra depois). */
type ScenarioRuleFields = Pick<Rule, 'mode' | 'response' | 'delayMs'>
  & Partial<Pick<Rule, 'failureReason' | 'sequence'>>
  & { probability?: number };

export interface ScenarioRuleSpec {
  nameKey: TranslationKey;
  /** Uma linha do que a regra faz, na pré-visualização. */
  previewKey: TranslationKey;
  buildFields: (input: ScenarioInput) => ScenarioRuleFields;
}

export type ScenarioTemplateId =
  | 'api-offline' | 'server-error-500' | 'session-expired-401' | 'forbidden-403' | 'empty-list'
  | 'slow-api' | 'connection-3g' | 'intermittent-failure' | 'retry-after-failures' | 'rate-limit-429';

export interface ScenarioTemplate {
  id: ScenarioTemplateId;
  icon: IconName;
  tone?: IconTone;
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  /** Valor inicial do campo "Campo da lista" (só cenários que usam `listField`). */
  listFieldDefault?: string;
  rules: ScenarioRuleSpec[];
}

/** Retry-After do cenário 429, em segundos. */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 5;
/** Atraso do cenário "API lenta". */
export const SLOW_API_DELAY_MS = 3000;
/** Latência somada ao limite de banda no cenário "Conexão 3G". */
export const CONNECTION_3G_LATENCY_MS = 300;
/** Chance de falhar no cenário "Falha intermitente". */
export const INTERMITTENT_FAILURE_PERCENT = 30;
/** Quantas chamadas falham antes de funcionar no cenário de retry. */
export const RETRY_FAILED_CALLS = 2;

const JSON_HEADERS: HeaderEntry[] = [{ name: 'Content-Type', value: 'application/json' }];

function buildJsonMockFields(status: number, body: unknown, extraHeaders: HeaderEntry[] = []): ScenarioRuleFields {
  return {
    mode: 'mock',
    delayMs: 0,
    response: { status, headers: [...JSON_HEADERS, ...extraHeaders], body: { type: 'replace', content: JSON.stringify(body) } },
  };
}

function buildModifyFields(changes: Partial<ScenarioRuleFields> = {}): ScenarioRuleFields {
  return { mode: 'modify', delayMs: 0, response: { headers: [], body: { type: 'none' } }, ...changes };
}

const throttle3gKbps = THROTTLE_PRESETS.find((preset) => preset.id === '3g')?.kbps ?? 200;

/** Guarda as chaves, não o texto: o idioma pode mudar com o painel aberto. */
export const SCENARIO_TEMPLATES: ScenarioTemplate[] = [
  {
    id: 'api-offline', icon: 'cloud-off', tone: 'guard', titleKey: 'scenario.offlineTitle', descriptionKey: 'scenario.offlineDescription',
    rules: [{
      nameKey: 'scenario.offlineTitle', previewKey: 'scenario.offlinePreview',
      buildFields: () => buildModifyFields({ mode: 'fail', failureReason: 'offline' }),
    }],
  },
  {
    id: 'server-error-500', icon: 'server-crash', tone: 'guard', titleKey: 'scenario.error500Title', descriptionKey: 'scenario.error500Description',
    rules: [{
      nameKey: 'scenario.error500Title', previewKey: 'scenario.error500Preview',
      buildFields: () => buildJsonMockFields(500, { error: 'Internal Server Error' }),
    }],
  },
  {
    id: 'session-expired-401', icon: 'key-round', tone: 'shelf', titleKey: 'scenario.expired401Title', descriptionKey: 'scenario.expired401Description',
    rules: [{
      nameKey: 'scenario.expired401Title', previewKey: 'scenario.expired401Preview',
      buildFields: () => buildJsonMockFields(401, { error: 'Unauthorized', message: 'Session expired' }),
    }],
  },
  {
    id: 'forbidden-403', icon: 'ban', tone: 'guard', titleKey: 'scenario.forbidden403Title', descriptionKey: 'scenario.forbidden403Description',
    rules: [{
      nameKey: 'scenario.forbidden403Title', previewKey: 'scenario.forbidden403Preview',
      buildFields: () => buildJsonMockFields(403, { error: 'Forbidden' }),
    }],
  },
  {
    id: 'empty-list', icon: 'inbox', tone: 'incoming', titleKey: 'scenario.emptyListTitle', descriptionKey: 'scenario.emptyListDescription',
    listFieldDefault: 'items',
    rules: [{
      nameKey: 'scenario.emptyListTitle', previewKey: 'scenario.emptyListPreview',
      buildFields: ({ listField }) => {
        const path = listField?.trim() ?? '';
        // jsonPatch não troca a raiz: sem campo, a resposta inteira vira `[]`.
        return buildModifyFields({
          response: {
            headers: [],
            body: path ? { type: 'jsonPatch', operations: [{ op: 'set', path, value: '[]' }] } : { type: 'replace', content: '[]' },
          },
        });
      },
    }],
  },
  {
    id: 'slow-api', icon: 'hourglass', tone: 'shelf', titleKey: 'scenario.slowTitle', descriptionKey: 'scenario.slowDescription',
    rules: [{
      nameKey: 'scenario.slowTitle', previewKey: 'scenario.slowPreview',
      buildFields: () => buildModifyFields({ delayMs: SLOW_API_DELAY_MS }),
    }],
  },
  {
    id: 'connection-3g', icon: 'signal-medium', tone: 'shelf', titleKey: 'scenario.connection3gTitle', descriptionKey: 'scenario.connection3gDescription',
    rules: [{
      nameKey: 'scenario.connection3gTitle', previewKey: 'scenario.connection3gPreview',
      buildFields: () => buildModifyFields({
        delayMs: CONNECTION_3G_LATENCY_MS, response: { headers: [], body: { type: 'none' }, throttleKbps: throttle3gKbps },
      }),
    }],
  },
  {
    id: 'intermittent-failure', icon: 'dices', tone: 'guard', titleKey: 'scenario.intermittentTitle', descriptionKey: 'scenario.intermittentDescription',
    rules: [{
      nameKey: 'scenario.intermittentTitle', previewKey: 'scenario.intermittentPreview',
      buildFields: () => buildModifyFields({ mode: 'fail', failureReason: 'failed', probability: INTERMITTENT_FAILURE_PERCENT }),
    }],
  },
  {
    id: 'retry-after-failures', icon: 'repeat', tone: 'incoming', titleKey: 'scenario.retryTitle', descriptionKey: 'scenario.retryDescription',
    rules: [{
      nameKey: 'scenario.retryTitle', previewKey: 'scenario.retryPreview',
      // 1ª chamada = a própria regra (falha); 2ª = passo 1 (falha); 3ª em diante = passo 2 (resposta real).
      buildFields: () => buildModifyFields({
        mode: 'fail', failureReason: 'failed',
        sequence: {
          loop: false,
          steps: [
            ...Array.from({ length: RETRY_FAILED_CALLS - 1 }, () => ({ mode: 'fail' as const, failureReason: 'failed' as const, body: { type: 'none' as const }, delayMs: 0 })),
            { mode: 'modify', body: { type: 'none' }, delayMs: 0 },
          ],
        },
      }),
    }],
  },
  {
    id: 'rate-limit-429', icon: 'gauge', tone: 'shelf', titleKey: 'scenario.rateLimitTitle', descriptionKey: 'scenario.rateLimitDescription',
    rules: [{
      nameKey: 'scenario.rateLimitTitle', previewKey: 'scenario.rateLimitPreview',
      buildFields: () => buildJsonMockFields(429, { error: 'Too Many Requests', retryAfter: RATE_LIMIT_RETRY_AFTER_SECONDS },
        [{ name: 'Retry-After', value: String(RATE_LIMIT_RETRY_AFTER_SECONDS) }]),
    }],
  },
];

export function getScenarioTemplate(id: string): ScenarioTemplate | undefined {
  return SCENARIO_TEMPLATES.find((template) => template.id === id);
}

/** `*` no texto = curinga; URL com protocolo = "começa com"; o resto = "contém". */
export function getScenarioMatchType(url: string): UrlMatchType {
  const trimmed = url.trim();
  if (trimmed.includes('*')) return 'wildcard';
  if (/^https?:\/\//i.test(trimmed)) return 'startsWith';
  return 'contains';
}

/**
 * Sugestão do campo "Qual URL/API?" a partir da página da aba: a origem com a barra
 * (`https://app.exemplo.com/`), que pega as chamadas do próprio site. Página sem http(s) = vazio.
 */
export function getScenarioUrlSuggestion(pageUrl: string | undefined): string {
  if (!pageUrl) return '';
  try {
    const url = new URL(pageUrl);
    return /^https?:$/.test(url.protocol) ? `${url.origin}/` : '';
  } catch {
    return '';
  }
}

const GROUP_NAME_URL_MAX = 48;

/** Nome do grupo criado: o título do cenário e a URL (cortada), para distinguir dois do mesmo tipo. */
export function getScenarioGroupName(template: ScenarioTemplate, url: string): string {
  const trimmed = url.trim();
  const shortUrl = trimmed.length > GROUP_NAME_URL_MAX ? `${trimmed.slice(0, GROUP_NAME_URL_MAX - 1)}…` : trimmed;
  return shortUrl ? `${t(template.titleKey)} · ${shortUrl}` : t(template.titleKey);
}

/** As regras do cenário, ligadas, globais e no motor página, no grupo indicado. */
export function buildScenarioRules(template: ScenarioTemplate, input: ScenarioInput, groupId?: string): Rule[] {
  const url = input.url.trim();
  return template.rules.map((spec) => {
    const { probability, ...fields } = spec.buildFields(input);
    return createEmptyRule({
      ...fields,
      name: t(spec.nameKey),
      groupId,
      match: {
        url, matchType: getScenarioMatchType(url), methods: [],
        ...(probability !== undefined ? { probability } : {}),
      },
    });
  });
}
