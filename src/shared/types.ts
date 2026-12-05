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

/** `startsWith` = a URL começa com o texto (prefixo). */
export type UrlMatchType = 'contains' | 'startsWith' | 'equals' | 'wildcard' | 'regex';

/**
 * - `modify`: a requisição vai ao servidor e a resposta real é alterada.
 * - `mock`: a requisição não sai; a resposta é montada só com a regra.
 * - `fail`: a requisição falha como numa queda de rede (a página recebe erro, não resposta).
 */
export type RuleMode = 'modify' | 'mock' | 'fail';

/**
 * Como a requisição falha no modo `fail`. No motor CDP vira o `errorReason` do Fetch.failRequest;
 * no motor página todas viram o TypeError do fetch (é o que o navegador expõe ao JS),
 * menos `timeout` no XHR (evento timeout) e `hang` (nunca responde).
 */
export type NetworkFailureReason = 'failed' | 'offline' | 'timeout' | 'refused' | 'blocked' | 'hang';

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

/** Operação sobre uma lista nome/valor (headers ou query da requisição). */
export interface NameValueOperation {
  op: 'set' | 'remove';
  name: string;
  /** Ignorado no `remove`. */
  value: string;
}

/** Alterações na requisição antes de ela sair (só no modo `modify`). */
export interface RequestChanges {
  /**
   * Nova URL (vazio = a mesma). Com o padrão em regex, troca só o trecho que casou e aceita
   * $1, $2…; nos outros tipos, é a URL inteira.
   */
  redirectUrl: string;
  headers: NameValueOperation[];
  queryParams: NameValueOperation[];
  body: BodyAction;
}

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
  /**
   * Variáveis do grupo (ambiente): `{{vars.baseUrl}}` nas regras do grupo que usam variáveis.
   * Ausente = nenhuma.
   */
  variables?: HeaderEntry[];
}

/**
 * Condição sobre uma lista nome/valor da requisição (headers ou query). Valor vazio = só precisa
 * existir; com valor, compara a lista inteira e aceita `*` como curinga (`Bearer *`).
 */
export interface NameValueCondition {
  name: string;
  value: string;
}

/**
 * Passo da sequência de respostas: a chamada N da regra (N = posição + 2; a 1ª é a própria regra)
 * usa este modo, status, body e atraso. Os headers da resposta vêm da regra.
 */
export interface ResponseSequenceStep {
  mode: RuleMode;
  /** Só no modo `fail`. */
  failureReason?: NetworkFailureReason;
  /** Vazio = original (modify) ou 200 (mock). */
  status?: number;
  body: BodyAction;
  delayMs: number;
}

export interface ResponseSequence {
  steps: ResponseSequenceStep[];
  /** Depois do último passo: true = recomeça da 1ª resposta; false = repete o último. */
  loop: boolean;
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
    /** Só casa a operação GraphQL com este `operationName` (vazio = qualquer). */
    graphqlOperation?: string;
    /** Só casa se o body da requisição contém este texto (vazio = qualquer). */
    bodyContains?: string;
    /**
     * Aplica só nas N primeiras chamadas que casarem (vazio = sempre). Depois a regra deixa de
     * casar e vale a próxima da lista. Conta por página carregada; zera ao recarregar ou salvar.
     */
    hitLimit?: number;
    /** Só casa se a requisição tem estes headers (todos). Ausente/vazio = qualquer. */
    requestHeaders?: NameValueCondition[];
    /** Só casa se a URL tem estes query params (todos). Ausente/vazio = qualquer. */
    queryParams?: NameValueCondition[];
    /**
     * Chance de aplicar, de 1 a 99 (%). Sorteada a cada chamada; quando não sai, vale a próxima
     * regra da lista. Ausente = sempre (100%).
     */
    probability?: number;
  };
  mode: RuleMode;
  /** Só no modo `fail`. */
  failureReason?: NetworkFailureReason;
  /** Só no modo `modify`: alterações na requisição antes de sair. */
  request?: RequestChanges;
  /** Troca {{now}}, {{uuid}}, {{query.x}}… nos textos da regra (ver shared/template.ts). */
  templatesEnabled?: boolean;
  response: {
    /** Vazio = mantém o status original (no mock, 200). */
    status?: number;
    /** Headers definidos/sobrescritos na resposta. */
    headers: HeaderEntry[];
    body: BodyAction;
    /**
     * Só no modo `modify`: só altera a resposta quando o servidor devolve um destes status
     * (`500`, `502-504`, `5xx`, separados por vírgula). Ausente = qualquer status.
     */
    whenStatus?: string;
    /**
     * Limite de banda em kbps (kilobits/s): o body chega aos poucos, como numa conexão lenta.
     * Só no modify/mock. Ausente = sem limite. Motor página: entrega em pedaços; CDP: segura a
     * resposta pelo tempo que ela levaria (o Fetch.fulfillRequest entrega tudo de uma vez).
     */
    throttleKbps?: number;
  };
  delayMs: number;
  /** Respostas diferentes a cada chamada (2ª, 3ª…). Ausente = sempre a mesma. */
  sequence?: ResponseSequence;
  /**
   * Variáveis do grupo da regra, anexadas pelos motores na hora de aplicar (applyGroupStateToRules).
   * Nunca gravado no storage nem exportado.
   */
  groupVariables?: HeaderEntry[];
  /**
   * Variáveis do ambiente ativo (`{{env.nome}}`), anexadas pelos motores na hora de aplicar
   * (applyGroupStateToRules). Nunca gravado no storage nem exportado.
   */
  environmentVariables?: HeaderEntry[];
  curl?: CurlRequest;
  createdAt: number;
  updatedAt: number;
  /** Pausa a requisição para o usuário editar ao vivo (só no motor CDP). Ausente = não pausa. */
  breakpoint?: RuleBreakpoint;
}

/** Breakpoint da regra: onde pausar e quanto esperar a decisão do usuário. */
export interface RuleBreakpoint {
  /** Na ida: editar método, URL, headers e body antes de sair (só quando a requisição vai ao servidor). */
  onRequest: boolean;
  /** Na volta: editar status, headers e body antes de a página receber. */
  onResponse: boolean;
  /** Sem decisão nesse tempo, segue sozinha. Ausente = BREAKPOINT_DEFAULT_TIMEOUT_SECONDS. */
  timeoutSeconds?: number;
}

/**
 * Ambiente (Dev, Homologação, Local…): um conjunto de variáveis `{{env.nome}}` para as regras que
 * usam variáveis. O usuário cadastra quantos quiser e escolhe o ativo no painel ou no popup.
 */
export interface Environment {
  id: string;
  name: string;
  variables: HeaderEntry[];
}

/** Privacidade (Configurações): máscara LGPD nos logs, cópias e exportações. */
export interface PrivacySettings {
  /** Mascara CPF, tokens Bearer/JWT e headers sensíveis no que sai da extensão ou aparece no log. */
  maskSensitiveData: boolean;
}

/** Rascunho do editor guardado no storage.session (regra alterada e ainda não salva). */
export interface EditorDraft {
  rule: Rule;
  /** Regra nova (ainda não existe na lista). */
  isNew: boolean;
  savedAt: number;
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
  /** Antes × depois, para a comparação no Log (bodies cortados; só nas entradas mais recentes). */
  change?: HitChange;
}

/** O que a regra mudou numa chamada. Ausente = só o status/URL da entrada. */
export interface HitChange {
  /** Status que o servidor devolveu (ausente no mock e na falha). */
  originalStatus?: number;
  /** URL para onde a requisição foi de fato (só quando a regra redirecionou). */
  redirectedTo?: string;
  /** Body original (ausente no mock). Cortado em HIT_BODY_LIMIT. */
  originalBody?: string;
  /** Body entregue à página. Cortado em HIT_BODY_LIMIT. */
  finalBody?: string;
  /** Algum dos bodies passou do limite e foi cortado. */
  isTruncated?: boolean;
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
  | { type: 'showPanelTarget'; targetTabId: number; query: Record<string, string> }
  /** Painel/popup → service worker: requisições pausadas por breakpoint agora. */
  | { type: 'getBreakpointPauses' }
  /** Painel → service worker: decisão sobre uma pausa (continuar, editar, abortar). */
  | { type: 'resolveBreakpointPause'; pauseId: string; decision: BreakpointDecision }
  /** Service worker → painel/popup: a lista de pausas mudou. */
  | { type: 'breakpointPausesChanged'; pauses: BreakpointPause[] };

/**
 * O que o motor página recebe de cada regra. Vai para o mundo da página (o JS do site
 * consegue ler), então fica de fora o que não é necessário para aplicar a regra, em
 * especial `curl`, que pode guardar Cookie e Authorization de outro site.
 */
export type PageEngineRule = Pick<
  Rule,
  'id' | 'name' | 'enabled' | 'scope' | 'engine' | 'match' | 'mode' | 'response' | 'delayMs'
  | 'failureReason' | 'request' | 'templatesEnabled' | 'updatedAt' | 'sequence' | 'groupVariables'
  | 'environmentVariables'
>;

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

// ───────────────────────────── breakpoint (pausar e editar) ─────────────────────────────

export type BreakpointStage = 'request' | 'response';

/** A requisição como vai sair (na ida), editável na pausa. */
export interface BreakpointRequestData {
  method: string;
  url: string;
  headers: HeaderEntry[];
  /** Body em texto; ausente = sem body (ou não é texto: segue o original). */
  body?: string;
}

/** A resposta como a página vai receber (na volta), editável na pausa. */
export interface BreakpointResponseData {
  status: number;
  headers: HeaderEntry[];
  /** Body em texto. Binário ou grande demais: vazio e `isBodyEditable` false (segue o original). */
  body: string;
  isBodyEditable: boolean;
}

/** Requisição pausada por um breakpoint, como o painel mostra. */
export interface BreakpointPause {
  /** `<aba>:<requestId do Fetch>`. */
  id: string;
  tabId: number;
  stage: BreakpointStage;
  ruleId: string;
  ruleName: string;
  pausedAt: number;
  /** Quando segue sozinha (timeout). */
  expiresAt: number;
  request: BreakpointRequestData;
  /** Só na volta. */
  response?: BreakpointResponseData;
}

/** O que fazer com a pausa. `continue` = sem mudar (também o que o timeout faz). */
export type BreakpointDecision =
  | { action: 'continue' }
  | { action: 'abort' }
  | { action: 'editRequest'; request: BreakpointRequestData }
  | { action: 'editResponse'; response: BreakpointResponseData };
