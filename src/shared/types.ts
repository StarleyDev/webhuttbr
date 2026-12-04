/** Onde a regra vale: em todas as abas ou só numa aba específica. */
export type RuleScope =
  | { type: 'global' }
  | { type: 'tab'; tabId: number; tabTitle?: string; tabUrl?: string };

/**
 * Motor de interceptação:
 * - `page`: patch de fetch/XHR dentro da página (sem aviso, só chamadas JS).
 * - `cdp`: chrome.debugger + domínio Fetch (pega tudo, mostra a barra de depuração).
 */
export type RuleEngine = 'page' | 'cdp';

export type UrlMatchType = 'contains' | 'equals' | 'wildcard' | 'regex';

/**
 * - `modify`: a requisição vai ao servidor e a resposta real é alterada.
 * - `mock`: a requisição não sai; a resposta é montada só com a regra.
 */
export type RuleMode = 'modify' | 'mock';

export interface HeaderEntry {
  name: string;
  value: string;
}

export interface JsonPatchOperation {
  /** Caminho com ponto e índice: `data.items[0].price` ou `data.items.0.price`. */
  path: string;
  op: 'set' | 'remove';
  /** Valor em JSON (`123`, `"texto"`, `{"a":1}`); texto que não for JSON vira string. */
  value?: string;
}

export type BodyAction =
  | { type: 'none' }
  | { type: 'replace'; content: string }
  | { type: 'jsonPatch'; operations: JsonPatchOperation[] }
  | { type: 'regex'; pattern: string; flags: string; replacement: string };

/** Requisição importada de um comando cURL (guardada na regra para reexecutar). */
export interface CurlRequest {
  url: string;
  method: string;
  headers: HeaderEntry[];
  body?: string;
}

/** Agrupamento de regras: liga/desliga todas de uma vez e organiza a lista. */
export interface RuleGroup {
  id: string;
  name: string;
  enabled: boolean;
  /** Só visual: grupo recolhido na lista do painel. */
  collapsed: boolean;
  createdAt: number;
}

export interface Rule {
  id: string;
  name: string;
  /** A regra só vale se ela E o grupo estiverem ativos. */
  enabled: boolean;
  /** Sem grupo = undefined. */
  groupId?: string;
  scope: RuleScope;
  engine: RuleEngine;
  match: {
    url: string;
    matchType: UrlMatchType;
    /** Vazio = qualquer método. */
    methods: string[];
  };
  mode: RuleMode;
  response: {
    /** Vazio = mantém o status original (no mock, 200). */
    status?: number;
    /** Headers definidos/sobrescritos na resposta. */
    headers: HeaderEntry[];
    body: BodyAction;
  };
  delayMs: number;
  curl?: CurlRequest;
  createdAt: number;
  updatedAt: number;
}

/** Idiomas da interface (Configurações). */
export type Language = 'pt-BR' | 'en';

export type PaletteId = 'purple' | 'capybara' | 'ocean' | 'forest' | 'ruby' | 'indigo' | 'light';

/** Aparência da interface (Configurações). Separada de Settings, que liga/desliga a extensão. */
export interface Appearance {
  palette: PaletteId;
}

/** Disposição do painel (largura da lista de regras). */
export interface PanelLayout {
  sidebarWidth: number;
}

export interface Settings {
  /** Liga/desliga geral da extensão. */
  enabled: boolean;
}

export interface HitLogEntry {
  at: number;
  tabId: number;
  ruleId: string;
  ruleName: string;
  engine: RuleEngine;
  method: string;
  url: string;
  status: number;
}

export interface CurlExecutionResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: HeaderEntry[];
  /** Texto da resposta (vazio se binária; só o começo se cortada). Sem avisos dentro: o painel mostra à parte. */
  body: string;
  isBinary: boolean;
  /** Body maior que o limite: `body` tem só o começo e não serve de base para a regra. */
  isTruncated: boolean;
  /** Tamanho real da resposta em bytes. */
  totalBytes: number;
  contentType: string;
  durationMs: number;
  error?: string;
}

/** Mensagens trocadas entre popup/painel/content scripts e o service worker. */
export type RuntimeMessage =
  | { type: 'getPageRulesForSender' }
  | { type: 'reportRuleHit'; hit: Omit<HitLogEntry, 'tabId' | 'at'> }
  | { type: 'executeCurlRequest'; request: CurlRequest }
  | { type: 'getCdpStatus' }
  | { type: 'resumeCdpEngine' }
  | { type: 'saveCapturedExchange'; capture: PageCapturePayload }
  | { type: 'pingContentScript' }
  /** Service worker → content scripts: a escuta mudou (eles não leem o storage.session). */
  | { type: 'listenStateChanged'; state: ListenState }
  /** Popup → service worker: abrir o painel (ou focar o já aberto) mostrando o destino. */
  | { type: 'openPanelWithTarget'; query: Record<string, string> }
  /** Service worker → painel já aberto: mostrar uma regra, criar regra ou trocar de aba (sem recarregar). */
  | { type: 'showPanelTarget'; targetTabId: number; query: Record<string, string> };

/**
 * O que o motor página recebe de cada regra. Vai para o mundo da página (o JS do site
 * consegue ler), então fica de fora o que não é necessário para aplicar a regra, em
 * especial `curl`, que pode guardar Cookie e Authorization de outro site.
 */
export type PageEngineRule = Pick<Rule, 'id' | 'name' | 'enabled' | 'scope' | 'engine' | 'match' | 'mode' | 'response' | 'delayMs'>;

export interface PageRulesPayload {
  tabId: number;
  enabled: boolean;
  rules: PageEngineRule[];
  /** Escuta ativa pelo motor página nesta aba: o MAIN grava as trocas de fetch/XHR. */
  capture: boolean;
}

export interface CdpStatus {
  attachedTabIds: number[];
  suspendedByUser: boolean;
  lastError?: CdpErrorInfo;
}

/**
 * Último erro do motor CDP. Guarda os dados, não a frase: o service worker não sabe o idioma
 * escolhido, então o popup monta o texto ao mostrar.
 */
export interface CdpErrorInfo {
  tabId?: number;
  message: string;
}

// ───────────────────────────── modo escuta ─────────────────────────────

/** Configuração da escuta (gravação do tráfego para virar regra). */
export interface ListenState {
  active: boolean;
  /** Global = todas as abas; tab = só a aba escolhida. */
  scope: RuleScope;
  /** page = fetch/XHR sem aviso; cdp = todo o tráfego da aba (barra de depuração). */
  engine: RuleEngine;
  startedAt?: number;
}

/** Metadados de uma requisição gravada (sem os bodies, para a lista carregar rápido). */
export interface CapturedExchange {
  id: string;
  tabId: number;
  source: RuleEngine;
  /** fetch, xhr, document, script, stylesheet, image, font, other... */
  resourceType: string;
  startedAt: number;
  durationMs?: number;
  request: { url: string; method: string; headers: HeaderEntry[]; hasBody: boolean };
  response?: {
    status: number;
    statusText: string;
    headers: HeaderEntry[];
    mimeType: string;
    /** Tamanho do body em caracteres (texto) ou bytes (binário), quando conhecido. */
    size?: number;
    hasBody: boolean;
    isBinary: boolean;
    bodyTruncated: boolean;
  };
  error?: string;
  /** Regra do WebHuttBr que alterou esta resposta (o que foi gravado já é a resposta alterada). */
  appliedRuleId?: string;
  appliedRuleName?: string;
}

/**
 * `CapturedExchange.error` de XHR que falhou sem resposta. É um código, não um texto: quem grava
 * é o mundo da página, que não sabe o idioma escolhido; o painel traduz ao mostrar.
 */
export const NETWORK_FAILURE_ERROR = 'webhuttbr:network-failure';

/** Bodies de uma requisição gravada (guardados à parte, carregados só no detalhe). */
export interface CapturedExchangeBodies {
  id: string;
  requestBody?: string;
  responseBody?: string;
}

/** Troca capturada pelo motor página, enviada pelo content script. */
export interface PageCapturePayload {
  exchange: Omit<CapturedExchange, 'id' | 'tabId'>;
  bodies: Omit<CapturedExchangeBodies, 'id'>;
}
