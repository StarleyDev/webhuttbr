import type { SessionBatch, SessionRecordingTarget, SessionStopReason } from './session-recording';
import type { PageTimeTravelConfig } from './time-travel';
import type { ChaosSettings } from './chaos-roll';

/**
 * Onde a regra vale: em todas as abas, só numa aba específica ou nas abas cuja página (documento de
 * topo) é de um host que casa com `pattern` (`*.meusite.com`, `localhost:3000`; ver domain-scope.ts).
 */
export type RuleScope =
  | { type: 'global' }
  | { type: 'tab'; tabId: number; tabTitle?: string; tabUrl?: string }
  | { type: 'domain'; pattern: string };

/** Escopo da escuta: todas as abas ou uma aba (domínio não se aplica à escuta). */
export type ListenScope = Exclude<RuleScope, { type: 'domain' }>;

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
 * - `stream`: WebSocket ou Server-Sent Events (só motor página): mensagens simuladas ou alteradas (ver `StreamMock`).
 */
export type RuleMode = 'modify' | 'mock' | 'fail' | 'stream';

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
  /**
   * `libraryEntryId`: a resposta vem da biblioteca (`STORAGE_KEYS.responseLibrary`) por referência; mudar
   * na biblioteca muda em todas as regras que a usam. `content` guarda a última cópia (vale se a entrada sumir).
   */
  | { type: 'replace'; content: string; libraryEntryId?: string }
  | { type: 'jsonPatch'; operations: JsonPatchOperation[] }
  | { type: 'regex'; pattern: string; flags: string; replacement: string }
  /**
   * Corpo de uma função `async (request, response, context) => …` que devolve o novo body (ou
   * `{ status, headers, body }`). Roda na sandbox da extensão (sem rede, DOM do site ou chrome.*).
   * Só no body da resposta (e nos passos da sequência), não no body da requisição.
   */
  | { type: 'script'; code: string }
  /**
   * Arquivo do disco servido como body (troca o .js/.json de produção por um local). Guardado em
   * base64 na regra; o Content-Type da resposta vira `mimeType` (a menos que a regra defina outro).
   * Só no body da resposta (e nos passos da sequência), não no da requisição.
   */
  /**
   * `liveFileId`: arquivo do disco sempre atualizado (File System Access). O handle fica no IndexedDB
   * (shared/live-file-handles.ts) e o service worker relê o arquivo a cada requisição; `dataBase64` é a
   * cópia da última escolha, usada só quando a leitura falha.
   */
  | { type: 'file'; name: string; mimeType: string; dataBase64: string; liveFileId?: string }
  /**
   * Mock de GraphQL a partir de um schema guardado (`STORAGE_KEYS.graphqlSchemas`): lê a query da
   * requisição e devolve dados falsos só com os campos pedidos (veja shared/graphql-mock.ts).
   * Só no mock (body da resposta e passos da sequência em modo mock).
   */
  | { type: 'graphqlSchema'; schemaId: string; overrides?: GraphqlMockOverride[] };

/**
 * Valor fixo no mock de GraphQL. `path` é o tipo raiz e os campos do schema (`Query.user.name`, sem
 * alias) ou tipo e campo (`User.name`, em qualquer lugar); `value` é JSON (`"Ana"`, `42`) ou texto.
 */
export interface GraphqlMockOverride {
  path: string;
  value: string;
}

/** Schema GraphQL guardado (sempre em SDL: o JSON de introspecção é convertido ao salvar). */
export interface GraphqlSchema {
  id: string;
  name: string;
  sdl: string;
}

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
  /**
   * Cookies enviados (set/remove no header Cookie). No CDP muda o header; no motor página o
   * navegador proíbe o header, então grava/apaga com `document.cookie` (só do mesmo host, sem HttpOnly).
   */
  cookies?: NameValueOperation[];
  /** Troca o User-Agent (vazio/ausente = o do navegador). Só no motor CDP. */
  userAgent?: string;
}

export type CookieSameSite = 'Strict' | 'Lax' | 'None';

/** Cookie gravado pela resposta (header Set-Cookie no CDP; `document.cookie` no motor página). */
export interface ResponseCookie {
  name: string;
  value: string;
  /** Ausente = `/`. */
  path?: string;
  /** Segundos de vida (0 apaga). Ausente = cookie de sessão. */
  maxAge?: number;
  sameSite?: CookieSameSite;
}

/** Requisição importada de um comando cURL (guardada na regra para reexecutar). */
export interface CurlRequest {
  url: string;
  method: string;
  headers: HeaderEntry[];
  body?: string;
}

/** Requisição guardada numa coleção de API (independente de regra). */
export interface SavedRequest {
  id: string;
  name: string;
  request: CurlRequest;
  /** Pastas onde a requisição fica (Postman/Insomnia), da mais externa para a mais interna. Ausente = raiz. */
  folder?: string[];
}

/** Coleção de requisições salvas (aba Coleções), no estilo do Postman. */
export interface ApiCollection {
  id: string;
  name: string;
  requests: SavedRequest[];
  /** Variáveis da coleção: `{{vars.nome}}` nas requisições dela (trocadas ao Enviar). Ausente = nenhuma. */
  variables?: HeaderEntry[];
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

/** Mensagem do mock de WebSocket/SSE. */
export interface StreamMessage {
  /** Espera antes desta mensagem, contada a partir da anterior (a 1ª conta a partir da conexão). */
  delayMs: number;
  data: string;
  /** Só SSE: nome do evento (`addEventListener(nome)`); vazio/ausente = `message`. */
  event?: string;
}

/**
 * Regra de WebSocket/SSE (modo `stream`, só motor página).
 * - `mock`: não conecta ao servidor; emite `messages` na ordem, com os atrasos.
 * - `modify`: conecta de verdade e aplica `incoming` em cada mensagem de texto recebida.
 */
export interface StreamMock {
  protocol: 'websocket' | 'sse';
  behavior: 'mock' | 'modify';
  messages: StreamMessage[];
  /** Mock: depois da última mensagem, recomeça da primeira. */
  loop: boolean;
  /** Mock sem loop: fecha a conexão depois da última mensagem. */
  closeAfter?: boolean;
  /** Modify: ação sobre o texto de cada mensagem recebida. Ausente = não mexe. */
  incoming?: BodyAction;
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
    /** Cookies gravados pela resposta. Ausente = nenhum. */
    setCookies?: ResponseCookie[];
  };
  delayMs: number;
  /** Respostas diferentes a cada chamada (2ª, 3ª…). Ausente = sempre a mesma. */
  sequence?: ResponseSequence;
  /** Só no modo `stream`: o que fazer com o WebSocket/EventSource. */
  stream?: StreamMock;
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
  /**
   * Schemas GraphQL que a regra usa (ação `graphqlSchema`), anexados pelos motores na hora de aplicar
   * (attachGraphqlSchemasToRules). Nunca gravado no storage nem exportado na regra.
   */
  graphqlSchemas?: GraphqlSchema[];
  curl?: CurlRequest;
  createdAt: number;
  updatedAt: number;
  /** Pausa a requisição para o usuário editar ao vivo (só no motor CDP). Ausente = não pausa. */
  breakpoint?: RuleBreakpoint;
  /**
   * Só no modo `mock`: a regra vira um recurso REST com memória (lista, cria, altera e apaga itens).
   * Os dados ficam no service worker (`STORAGE_KEYS.crudResources`), iguais nos dois motores. Ausente = mock comum.
   */
  crud?: CrudResource;
  /** Depois de N chamadas na janela, responde 429 (qualquer modo menos `stream`). Ausente = sem limite. */
  rateLimit?: RuleRateLimit;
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
  /** 429 gerado pelo limite de chamadas da regra (`rateLimit`), não pela resposta da regra. */
  isRateLimited?: boolean;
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
  /** Erro ou tempo esgotado do código JS da regra (a resposta seguiu como estava). */
  scriptError?: string;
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
  /** `pageUrl`: URL da página de topo vista pelo content script (escopo por domínio). */
  | { type: 'getPageRulesForSender'; pageUrl?: string }
  | { type: 'reportRuleHit'; hit: Omit<HitLogEntry, 'tabId' | 'at'> }
  | { type: 'executeCurlRequest'; request: CurlRequest }
  | { type: 'getCdpStatus' }
  | { type: 'resumeCdpEngine' }
  | { type: 'saveCapturedExchange'; capture: PageCapturePayload }
  /** Content script → service worker: conexão WebSocket/SSE gravada pela escuta (retrato atualizado). */
  | { type: 'saveCapturedStream'; capture: PageStreamCapturePayload }
  | { type: 'pingContentScript' }
  /** Service worker → content scripts: a escuta mudou (eles não leem o storage.session). */
  | { type: 'listenStateChanged'; state: ListenState }
  /** Service worker → content scripts da aba: a viagem no tempo dela mudou (null = desligada). */
  | { type: 'timeTravelChanged'; config: PageTimeTravelConfig | null }
  /** Popup → service worker: abrir o painel (ou focar o já aberto) mostrando o destino. */
  | { type: 'openPanelWithTarget'; query: Record<string, string> }
  /** Service worker → painel já aberto: mostrar uma regra, criar regra ou trocar de aba (sem recarregar). */
  | { type: 'showPanelTarget'; targetTabId: number; query: Record<string, string> }
  /** Painel/popup → service worker: requisições pausadas por breakpoint agora. */
  | { type: 'getBreakpointPauses' }
  /** Painel → service worker: decisão sobre uma pausa (continuar, editar, abortar). */
  | { type: 'resolveBreakpointPause'; pauseId: string; decision: BreakpointDecision }
  /** Service worker → painel/popup: a lista de pausas mudou. */
  | { type: 'breakpointPausesChanged'; pauses: BreakpointPause[] }
  /** Popup → service worker: começar a gravar a sessão da aba (para a que estiver gravando). */
  | { type: 'startSessionRecording'; tabId: number }
  /** Popup/painel/content script → service worker: parar a gravação da sessão (sem motivo = o usuário parou). */
  | { type: 'stopSessionRecording'; reason?: SessionStopReason }
  /** Content script (frame principal) → service worker: esta aba está gravando sessão? Responde SessionRecordingTarget | null. */
  | { type: 'getSessionRecordingForSender' }
  /** Content script → service worker: injetar o gravador do DOM (rrweb) só agora, que a gravação começou. */
  | { type: 'injectSessionRecorder' }
  /** Content script → service worker: lote de eventos da sessão (DOM, rede e console). */
  | { type: 'saveSessionBatch'; sessionId: string; batch: SessionBatch }
  /** Service worker → content script: a gravação de sessão desta aba começou (target) ou parou (null). */
  | { type: 'sessionRecordingChanged'; target: SessionRecordingTarget | null }
  /** Service worker → content script: pare de gravar e devolva o último lote (SessionBatch). */
  | { type: 'stopSessionRecordingInTab' }
  /** Content script → service worker: rodar o código JS da regra do motor página (o código não passa pela página). */
  | { type: 'runRuleScript'; run: RuleScriptRunRequest }
  /** Service worker → documento offscreen: rodar o código na sandbox. */
  | { type: 'runScriptInOffscreen'; code: string; args: ScriptArguments; timeoutMs: number }
  /**
   * Content script (frame principal) → service worker: aplica o CSS das injeções que valem para a
   * página até o momento `stage`. `insertedStyles` é o que já foi inserido neste documento (para remover
   * o que deixou de valer). Responde a nova lista inserida.
   */
  | { type: 'syncPageInjectionStyles'; stage: InjectionRunAt; insertedStyles: InsertedInjectionStyle[] }
  /** Service worker → content scripts: injeções, grupos ou o liga/desliga geral mudaram. */
  | { type: 'pageInjectionsChanged' }
  /** Painel → service worker: o usuário liberou os scripts de usuário; registra as injeções JS já. */
  | { type: 'syncUserScripts' }
  /** Content script → service worker: chamada a um mock com memória (CRUD) do motor página. Responde CrudHttpResponse. */
  | { type: 'runCrudRequest'; run: CrudRunRequest }
  /** Content script → service worker: conta a chamada no limite da regra. Responde RateLimitDecision. */
  | { type: 'checkRuleRateLimit'; ruleId: string }
  /** Painel → service worker: dados atuais do mock com memória (inicia do seed se preciso). Responde CrudItemsResult. */
  | { type: 'getCrudResourceItems'; ruleId: string; crud: CrudResource }
  /** Painel → service worker: troca os dados atuais do mock com memória. Responde CrudItemsResult. */
  | { type: 'saveCrudResourceItems'; ruleId: string; crud: CrudResource; items: CrudItem[] }
  /** Painel → service worker: volta os dados do mock com memória para o seed. Responde CrudItemsResult. */
  | { type: 'resetCrudResource'; ruleId: string; crud: CrudResource }
  /** Content script da página /importar do site → service worker: fragmento do link de cenário compartilhado (scenario-share.ts). */
  | { type: 'openSharedScenarioImport'; payload: string }
  /**
   * Content script → service worker: conteúdo atual do arquivo local da regra (motor página), no passo
   * da sequência da chamada. Só para regra que vale na aba. Responde LiveFileContent | null.
   */
  | { type: 'getLiveFileContent'; ruleId: string; hitCount: number }
  /** Painel → service worker: relê agora o arquivo local (depois de reautorizar ou de escolher outro). Responde LiveFileStatus | null. */
  | { type: 'refreshLiveFile'; fileId: string }
  /** Service worker → painel: o tempo do "ligar por X min" acabou e estes itens foram desligados (nomes já prontos). */
  | { type: 'autoDisableTimersFired'; names: string[] };

/**
 * Pedido do motor página para rodar o código JS de uma regra. Leva o id da regra e a chamada
 * (para achar o passo da sequência), nunca o código: o service worker lê o código das regras salvas.
 */
export interface RuleScriptRunRequest {
  ruleId: string;
  hitCount: number;
  request: { url: string; method: string; headers: HeaderEntry[]; bodyText?: string };
  /** Ausente no mock (não houve resposta do servidor). */
  response?: { status: number; headers: HeaderEntry[]; bodyText: string };
}

/** Argumentos da função do usuário (`request`, `response`, `context`). Só dados: atravessam postMessage. */
export interface ScriptArguments {
  request: { url: string; method: string; headers: Record<string, string>; body: string; json: unknown };
  response: { status: number; headers: Record<string, string>; body: string; json: unknown };
  context: { hit: number; env: Record<string, string>; vars: Record<string, string> };
}

/**
 * O que a sandbox devolve: o valor de retorno serializado (string fica string; o resto vai em JSON)
 * ou o erro. `isTimeout` = o código passou do tempo e foi interrompido.
 */
export type ScriptOutcome =
  | { ok: true; kind: 'undefined' }
  | { ok: true; kind: 'string' | 'json'; text: string }
  | { ok: false; error: string; isTimeout?: boolean };

/** Resposta final do código: body novo (ausente = manter) e, opcionalmente, status e headers. */
export interface ScriptResult {
  body?: string;
  status?: number;
  headers?: HeaderEntry[];
}

/** Resposta do service worker ao `runRuleScript`. */
export type RuleScriptRunResponse = { ok: true; result: ScriptResult } | { ok: false; error: string };

/**
 * O que o motor página recebe de cada regra. Vai para o mundo da página (o JS do site
 * consegue ler), então fica de fora o que não é necessário para aplicar a regra, em
 * especial `curl`, que pode guardar Cookie e Authorization de outro site.
 */
export type PageEngineRule = Pick<
  Rule,
  'id' | 'name' | 'enabled' | 'scope' | 'engine' | 'match' | 'mode' | 'response' | 'delayMs'
  | 'failureReason' | 'request' | 'templatesEnabled' | 'updatedAt' | 'sequence' | 'groupVariables'
  | 'environmentVariables' | 'stream' | 'graphqlSchemas' | 'crud' | 'rateLimit'
>;

export interface PageRulesPayload {
  tabId: number;
  enabled: boolean;
  rules: PageEngineRule[];
  /**
   * URL da página de topo usada no escopo por domínio (no iframe, a origem do topo, que a página
   * já enxerga em `location.ancestorOrigins`).
   */
  pageUrl?: string;
  /** Escuta ativa pelo motor página nesta aba: o MAIN grava as trocas de fetch/XHR. */
  capture: boolean;
  /** Gravação de sessão nesta aba (só o frame principal): o MAIN grava fetch/XHR e o console. */
  recordSession?: boolean;
  /** Escuta ativa nesta aba (qualquer motor): o MAIN grava as conexões WebSocket/SSE e as mensagens. */
  captureStreams?: boolean;
  /** Viagem no tempo desta aba (só no payload do service worker; ausente = desligada). */
  timeTravel?: PageTimeTravelConfig;  /** Modo caos ligado nesta aba no motor página (ausente = desligado; ver chaos-roll.ts). */
  chaos?: ChaosSettings;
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
  scope: ListenScope;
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
  /** Conexão WebSocket/SSE (resourceType `websocket`/`eventsource`); as mensagens ficam nos bodies. */
  stream?: CapturedStreamInfo;
  /**
   * Origem da página que fez a chamada (diagnóstico de CORS). Motor página: a do frame; CDP: a do
   * documento. Ausente em gravações antigas e no preflight.
   */
  pageOrigin?: string;
  /** Motivo do bloqueio de CORS dito pelo navegador (só CDP: `Network.loadingFailed.corsErrorStatus`). */
  corsError?: { error: string; failedParameter?: string };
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
  /** Só em conexão WebSocket/SSE: mensagens recebidas e enviadas, na ordem. */
  streamMessages?: CapturedStreamMessage[];  /**
   * Só em gRPC-web/Protobuf (Content-Type reconhecido em `protobuf-content-type.ts`): bytes do body
   * em base64, até `CAPTURE_BODY_LIMIT` bytes. O body em texto não serve (bytes não são UTF-8).
   */
  requestBodyBase64?: string;
  responseBodyBase64?: string;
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

// ───────────────────────────── injeções de JS/CSS ─────────────────────────────

/** Quando a injeção entra na página (os mesmos momentos dos content scripts). */
export type InjectionRunAt = 'document_start' | 'document_end' | 'document_idle';

export type InjectionKind = 'js' | 'css';

/**
 * Trecho de JavaScript ou CSS que entra nas páginas cuja URL casa com o padrão. Diferente da
 * regra: casa pela URL da página (frame principal), não pela requisição.
 * JS: registrado com chrome.userScripts no mundo MAIN (exige "Permitir scripts de usuário").
 * CSS: chrome.scripting.insertCSS, aplicado ao carregar a página e removido ao desligar.
 */
export interface PageInjection {
  id: string;
  name: string;
  /** Só vale se ela E o grupo estiverem ativos. */
  enabled: boolean;
  /** Sem grupo = undefined. Os grupos são os mesmos das regras. */
  groupId?: string;
  match: { url: string; matchType: UrlMatchType };
  kind: InjectionKind;
  code: string;
  runAt: InjectionRunAt;
  createdAt: number;
  updatedAt: number;
}

/** CSS de uma injeção já inserido num documento (para o service worker remover depois). */
export interface InsertedInjectionStyle {
  injectionId: string;
  css: string;
}

// ───────────────────────────── escuta de WebSocket/SSE ─────────────────────────────

/** Resumo de uma conexão WebSocket/SSE gravada pela escuta. */
export interface CapturedStreamInfo {
  protocol: StreamMock['protocol'];
  /** Total de mensagens da conexão (inclui as que passaram do limite e não foram guardadas). */
  messageCount: number;
  /** A conexão ainda está aberta (até a página fechar ou o servidor encerrar). */
  isOpen: boolean;
  /** Quando abriu (base dos atrasos do mock criado a partir da gravação). Ausente = nunca abriu. */
  openedAt?: number;
  /** Só WebSocket: código do fechamento. */
  closeCode?: number;
  /** Passou do limite de mensagens ou de tamanho: o resto não foi guardado. */
  isTruncated: boolean;
}

/** Mensagem de uma conexão WebSocket/SSE gravada. */
export interface CapturedStreamMessage {
  at: number;
  /** in = o servidor mandou (o que a página recebeu); out = a página mandou. */
  direction: 'in' | 'out';
  /** Texto da mensagem; binário vira `[N B]`. */
  data: string;
  /** Só SSE: nome do evento (ausente = `message`). */
  event?: string;
  isBinary?: boolean;
  /** Texto cortado no limite por mensagem. */
  isTruncated?: boolean;
}

/** Conexão WebSocket/SSE gravada pelo motor página (mandada de novo a cada mudança, com a mesma chave). */
export interface PageStreamCapturePayload {
  /** Chave da conexão no frame (o service worker monta o id da gravação com ela e a aba). */
  connectionKey: string;
  exchange: Omit<CapturedExchange, 'id' | 'tabId'>;
  messages: CapturedStreamMessage[];
}

// ───────────────────────────── asserções da escuta ─────────────────────────────

/** Tipos de valor JSON que uma asserção confere. */
export type JsonValueType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';

/**
 * Verificação sobre uma troca gravada:
 * - `status`: status na lista/faixa (`200, 201-204, 2xx`, como no "só alterar quando").
 * - `duration`: tempo total menor que `maxMs`.
 * - `header`: header da resposta presente (`value` vazio) ou igual ao valor (aceita `*` como curinga).
 * - `jsonField`: campo do JSON da resposta (caminho como no JSON patch) presente, de um tipo ou igual a um valor.
 * - `bodyContains`: o body da resposta contém o texto.
 */
export type AssertionCheck =
  | { type: 'status'; statuses: string }
  | { type: 'duration'; maxMs: number }
  | { type: 'header'; name: string; value: string }
  | { type: 'jsonField'; path: string; condition: 'exists' | 'type' | 'equals'; valueType?: JsonValueType; value?: string }
  | { type: 'bodyContains'; text: string }
  /**
   * Referência de contrato: o formato inferido das respostas salvas (json-shape.ts). Cada resposta
   * que casa é comparada com ele (campo que sumiu, campo novo, tipo trocado, null inesperado).
   * `urlPattern` é o padrão legível (`https://api.test/users/:id`); `sampleCount`, quantas respostas
   * foram combinadas.
   */
  | { type: 'jsonShape'; shape: JsonShape; sampleCount: number; urlPattern: string };

/**
 * Formato inferido de um valor JSON (sem valores, só nomes de campo e tipos). `types` é a união dos
 * tipos vistos; vazio = nada visto (itens de um array que sempre veio vazio).
 */
export interface JsonShape {
  types: JsonValueType[];
  /** Campos, quando `types` tem 'object' (na ordem em que apareceram). */
  fields?: JsonShapeField[];
  /** Tipo dos itens, quando `types` tem 'array'; ausente = só vieram arrays vazios. */
  items?: JsonShape;
  /** Todas as strings vistas eram datas ISO 8601. */
  format?: 'date-time' | 'date';
}

export interface JsonShapeField {
  name: string;
  /** Faltou em alguma amostra. */
  optional: boolean;
  shape: JsonShape;
}

/** Diferença entre uma resposta e a referência de contrato. `path` vazio = raiz. */
export interface JsonShapeDiff {
  path: string;
  kind: 'missing' | 'added' | 'typeChanged' | 'unexpectedNull';
  expected?: string;
  actual?: string;
}

/** Asserção da escuta: um mini monitor de contrato sobre o tráfego gravado. */
export interface TrafficAssertion {
  id: string;
  name: string;
  enabled: boolean;
  match: {
    url: string;
    matchType: UrlMatchType;
    /** Vazio = qualquer método. */
    methods: string[];
  };
  checks: AssertionCheck[];
  createdAt: number;
  updatedAt: number;
  /** Notificação do sistema quando falha (com a opção global ligada). Ausente = não notifica. */
  notify?: boolean;
}

/**
 * Resultado de um check. `actual` é o dado que falhou (status, tempo, valor, tipo); o painel monta
 * a frase no idioma escolhido. `reason` = por que não deu para conferir (sem resposta, sem body…).
 */
export interface AssertionCheckResult {
  passed: boolean;
  actual?: string;
  reason?: 'noResponse' | 'noBody' | 'notJson' | 'missing' | 'truncated';
  /** Check de contrato (`jsonShape`): as diferenças encontradas. */
  diffs?: JsonShapeDiff[];
}

/** Resultado de uma asserção numa troca (só das asserções ligadas que casam a URL e o método). */
export interface AssertionResult {
  assertionId: string;
  assertionName: string;
  checks: AssertionCheckResult[];
  failedCount: number;
}

// ───────────────────────────── Protobuf / gRPC-web na escuta ─────────────────────────────

/** Arquivo .proto importado no inspetor da escuta (`STORAGE_KEYS.protoFiles`). */
export interface ProtoFile {
  id: string;
  /** Nome do arquivo como o usuário escolheu (os `import` casam por ele). */
  name: string;
  content: string;
  importedAt: number;
}

/**
 * Tipos escolhidos à mão para uma chamada, pelo caminho da URL (`STORAGE_KEYS.protoTypeBindings`).
 * Vazio = deduzido pelo caminho `/pacote.Servico/Metodo` ou decodificação crua.
 */
export interface ProtoTypeBinding {
  requestType?: string;
  responseType?: string;
}

// ───────────────────────────── mock com memória (CRUD) e limite de chamadas (429) ─────────────────────────────

/** Item de um mock com memória: um objeto JSON qualquer, com o campo do id. */
export type CrudItem = Record<string, unknown>;

/**
 * Recurso REST com memória no caminho base: `GET base` lista, `GET base/:id` devolve um, `POST base`
 * cria, `PUT`/`PATCH base/:id` alteram e `DELETE base/:id` remove (ver shared/crud-mock.ts).
 */
export interface CrudResource {
  /** Caminho do recurso na URL (`/api/users`). O id é o trecho logo depois dele. */
  basePath: string;
  /** Campo do id nos itens. Ausente = `id`. */
  idField?: string;
  /** Id gerado no POST: número incremental (padrão) ou UUID. */
  idType?: 'number' | 'uuid';
  /** Dados iniciais: JSON de uma lista de objetos. Trocar o seed volta os dados para ele. */
  seed: string;
}

/** Dados atuais de um mock com memória, guardados no service worker. */
export interface CrudResourceState {
  /** Seed de onde os dados partiram (seed diferente na regra = recomeça dele). */
  seed: string;
  items: CrudItem[];
  /** Próximo id numérico do POST. */
  nextId: number;
}

/** Chamada ao mock com memória: o que a página pediu. */
export interface CrudHttpRequest {
  method: string;
  url: string;
  headers?: HeaderEntry[];
  bodyText?: string;
}

/** Resposta do mock com memória (antes dos headers da regra e do CORS). */
export interface CrudHttpResponse {
  status: number;
  headers: HeaderEntry[];
  body: string;
}

/** Pedido do motor página: o id da regra (o service worker confere se ela vale para a aba) e a chamada. */
export interface CrudRunRequest {
  ruleId: string;
  request: CrudHttpRequest;
}

/** Dados do mock com memória para o painel (ou o erro). */
export type CrudItemsResult = { ok: true; items: CrudItem[] } | { ok: false; error: string };

/** Limite de chamadas da regra: passou de `maxRequests` em `windowSeconds`, responde 429 até a janela liberar. */
export interface RuleRateLimit {
  maxRequests: number;
  windowSeconds: number;
  /** Retry-After em segundos. Ausente = o que falta para a janela liberar. */
  retryAfterSeconds?: number;
  /** Body da resposta 429. Ausente = vazio. */
  body?: string;
  /** Conta separado por origem da página da aba (cada site tem a própria janela). */
  isPerOrigin?: boolean;
}

/** Decisão do limite para uma chamada. Com `isLimited`, a resposta 429 pronta. */
export type RateLimitDecision = { isLimited: false } | { isLimited: true; response: CrudHttpResponse };

/** Resposta guardada na biblioteca de respostas reutilizáveis (`STORAGE_KEYS.responseLibrary`). */
export interface ResponseLibraryEntry {
  id: string;
  name: string;
  /** Etiquetas para buscar ("admin", "vazio", "erro"). */
  tags: string[];
  body: string;
  /** Status sugerido: vale nas regras que usam a entrada sem status próprio. Ausente = o da regra. */
  status?: number;
  /** Headers da entrada: entram antes dos headers da regra (os da regra vencem). Ausente = nenhum. */
  headers?: HeaderEntry[];
  createdAt: number;
  updatedAt: number;
}

/** Conteúdo lido do arquivo local (service worker → motores). */
export interface LiveFileContent {
  name: string;
  mimeType: string;
  dataBase64: string;
  lastModified: number;
}

/** Problema ao ler o arquivo local. `permission` = o navegador pede a permissão de novo (botão "Reautorizar"). */
export type LiveFileErrorKind = 'permission' | 'notFound' | 'tooLarge' | 'read';

/** Situação de cada arquivo local (`STORAGE_KEYS.liveFiles`, por id): o painel mostra na regra. */
export interface LiveFileStatus {
  name: string;
  size: number;
  lastModified: number;
  /** Quando o conteúdo foi lido do disco pela última vez (só muda quando o arquivo mudou). */
  readAt: number;
  error?: LiveFileErrorKind;
  errorMessage?: string;
  /** Quando o erro aconteceu. */
  errorAt?: number;
}
