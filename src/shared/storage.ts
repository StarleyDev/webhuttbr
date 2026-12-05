import type { SessionRecordingState } from './session-recording';
import { sanitizePaneWidths, type PaneWidths } from './pane-widths';
import {
  addRuleVersion, insertRuleAtPosition, isTrashedRuleExpired, removeRulesFromHistory, type RuleHistory, type TrashedRule,
} from './rule-history';
import { removeRulesFromUsage, type RuleUsage } from './rule-usage';
import type { ApiCollection, Appearance, CdpStatus, EditorDraft, Environment, GraphqlSchema, PrivacySettings, Language, HitLogEntry, ListenState, PageInjection, ProtoFile, ProtoTypeBinding, Rule, RuleGroup, Settings, TrafficAssertion } from './types';

/**
 * Chaves de storage — cada uma guarda um único tipo de dado.
 * local: persiste entre sessões. session: some ao fechar o navegador.
 */
export const STORAGE_KEYS = {
  rules: 'webhutt.rules', // local — Rule[]
  groups: 'webhutt.groups', // local — RuleGroup[]
  settings: 'webhutt.settings', // local — Settings
  appearance: 'webhutt.appearance', // local — Appearance (paleta de cores)
  panelLayout: 'webhutt.panelLayout', // local — legado { sidebarWidth: number } (até a v0.3.2): só lido para migrar para paneWidths e removido em seguida
  language: 'webhutt.language', // local — Language (idioma da interface; ausente = idioma do navegador)
  hitLog: 'webhutt.hitLog', // session — HitLogEntry[]
  cdpStatus: 'webhutt.cdpStatus', // session — CdpStatus
  listenState: 'webhutt.listenState', // session — ListenState (os content scripts recebem por mensagem)
  editorDraft: 'webhutt.editorDraft', // session — EditorDraft (regra em edição ainda não salva)
  environments: 'webhutt.environments', // local — Environment[] (ambientes cadastrados, na ordem da lista)
  activeEnvironmentId: 'webhutt.activeEnvironmentId', // local — string (id do ambiente ativo; ausente = nenhum)
  privacy: 'webhutt.privacy', // local — PrivacySettings (máscara LGPD)
  sessionRecording: 'webhutt.sessionRecording', // session — SessionRecordingState (gravação de sessão em andamento; ausente = nenhuma)
  apiCollections: 'webhutt.apiCollections', // local — ApiCollection[] (coleções de requisições, na ordem da lista)
  injections: 'webhutt.injections', // local — PageInjection[] (JS/CSS injetados nas páginas, na ordem da lista)
  ruleHistory: 'webhutt.ruleHistory', // local — RuleHistory (versões anteriores de cada regra, por id)
  ruleTrash: 'webhutt.ruleTrash', // local — TrashedRule[] (regras excluídas, guardadas por 7 dias)
  ruleUsage: 'webhutt.ruleUsage', // local — RuleUsage (quantas vezes cada regra agiu, por id)
  lastUsedGroupId: 'webhutt.lastUsedGroupId', // local — string (id do último grupo ligado/desligado; atalho de teclado)
  graphqlSchemas: 'webhutt.graphqlSchemas', // local — GraphqlSchema[] (schemas do mock de GraphQL, em SDL)
  welcomeDismissed: 'webhutt.welcomeDismissed', // local — true (a boas-vindas da instalação já foi fechada; ausente = ainda não)
  releaseNotesVersion: 'webhutt.releaseNotesVersion', // local — string (versão com a faixa "Novidades" pendente; ausente = nenhuma)
  trafficAssertions: 'webhutt.trafficAssertions', // local — TrafficAssertion[] (asserções da escuta, na ordem da lista)
  commandPaletteRecents: 'webhutt.commandPaletteRecents', // local — string[] (ids dos comandos usados na paleta, o mais recente primeiro)
  protoFiles: 'webhutt.protoFiles', // local — ProtoFile[] (arquivos .proto importados no inspetor Protobuf da escuta)
  protoTypeBindings: 'webhutt.protoTypeBindings', // local — Record<string, ProtoTypeBinding> (tipos escolhidos por caminho de URL)
  crudResources: 'webhutt.crudResources', // local — Record<id da regra, CrudResourceState> (dados atuais dos mocks com memória; só o service worker grava)
  rateLimitWindows: 'webhutt.rateLimitWindows', // session — RateLimitWindows (chamadas recentes de cada regra com limite 429; só o service worker grava)
  personas: 'webhutt.personas', // local — SitePersona[] (estado salvo de um site: cookies, localStorage e sessionStorage; ver personas.ts)
  featureFlagSources: 'webhutt.featureFlagSources', // local — CustomFeatureFlagSource[] ("JSON próprio" das feature flags: URL e caminho; ver feature-flags.ts)
  timeTravelByTab: 'webhutt.timeTravelByTab', // session — TimeTravelByTab (viagem no tempo ligada, por id da aba; sai quando a aba fecha)
  timeTravelPresets: 'webhutt.timeTravelPresets', // local — TimeTravelPreset[] (configurações salvas da viagem no tempo, na ordem da lista)
  timeTravelCdpScripts: 'webhutt.timeTravelCdpScripts', // session — Record<string, string> (id do script do Page.addScriptToEvaluateOnNewDocument, por id da aba)
  paneWidths: 'webhutt.paneWidths', // local — PaneWidths (largura de cada painel lateral arrastável, por id do painel; ver pane-widths.ts)
  railCollapsed: 'webhutt.railCollapsed', // local — true (barra lateral de ícones recolhida, só ícones; ausente = expandida)
  projectFolderSettings: 'webhutt.projectFolderSettings', // local — ProjectFolderSettings (opções da pasta do projeto .webhutt/; o handle fica no IndexedDB)
  projectFolderBase: 'webhutt.projectFolderBase', // local — Record<chave da entidade, hash> (estado da última sincronização com a pasta do projeto)
  browserSyncSettings: 'webhutt.browserSyncSettings', // local — BrowserSyncSettings (sincronizar entre computadores pelo chrome.storage.sync; ausente = desligado)
  browserSyncBase: 'webhutt.browserSyncBase', // local — BrowserSyncBase (hash e data de cada entidade na última sincronização pelo chrome.storage.sync)
  browserSyncStatus: 'webhutt.browserSyncStatus', // local — BrowserSyncStatus (indicador: sincronizado, pendente, erro, cota)
  proxyConfig: 'webhutt.proxyConfig', // local — ProxyConfig (perfis, regras de roteamento, regra padrão, exceções e modo do proxy; ver proxy-config.ts)
  proxyCredentials: 'webhutt.proxyCredentials', // local — ProxyCredentialsByProfile (usuário e senha dos perfis HTTP/HTTPS, por id do perfil)
  proxyLastError: 'webhutt.proxyLastError', // session — ProxyLastError (último erro do proxy avisado pelo navegador; só o service worker grava)
  mapRemotes: 'webhutt.mapRemotes', // local — MapRemote[] (Map Remote: host de origem → servidor de destino, na ordem da lista; ver map-remote.ts)
  sharedScenarioImport: 'webhutt.sharedScenarioImport', // session — string (fragmento do link de cenário compartilhado esperando a confirmação no painel; só o service worker grava)
  responseLibrary: 'webhutt.responseLibrary', // local — ResponseLibraryEntry[] (biblioteca de respostas reutilizáveis, na ordem da lista)
  liveFiles: 'webhutt.liveFiles', // local — Record<id do arquivo, LiveFileStatus> (arquivos locais sempre atualizados: última leitura e erro; só o service worker grava)
  testRoutines: 'webhutt.testRoutines', // local — TestRoutine[] (roteiros de teste, na ordem da lista; ver test-routines.ts)
  testRoutineRuns: 'webhutt.testRoutineRuns', // local — RoutineRun[] (histórico das execuções dos roteiros, a mais recente primeiro)
  sessionAiSummaries: 'webhutt.sessionAiSummaries', // session — Record<id da sessão gravada, SessionAiSummary> (resumo da IA local, lido pelo Relatório de bug)
  pageTestsByTab: 'webhutt.pageTestsByTab', // session — PageTestsByTab (Testes da página ligados, por id da aba; sai quando a aba fecha)
  chaosConfig: 'webhutt.chaosConfig', // local — ChaosConfig (modo caos: ligado, onde, motor e os % do sorteio; ver chaos.ts)
  chaosStats: 'webhutt.chaosStats', // session — ChaosStats (quantas chamadas o caos alterou desde que ligou, por tipo; só o service worker grava, o painel zera)
  autoDisableTimers: 'webhutt.autoDisableTimers', // local — AutoDisableTimers (prazo do "ligar por X min" de regras, grupos e do caos; ver auto-disable.ts)
  assertionNotifications: 'webhutt.assertionNotifications', // local — AssertionNotificationSettings (notificação do sistema quando asserção falha: ligada e intervalo)
  assertionNotifyState: 'webhutt.assertionNotifyState', // session — AssertionNotifyState (última notificação e falhas agrupadas por asserção; só o service worker grava)
} as const;

export const DEFAULT_LISTEN_STATE: ListenState = { active: false, scope: { type: 'global' }, engine: 'page' };

export const DEFAULT_SETTINGS: Settings = { enabled: true };
export const HIT_LOG_LIMIT = 300;

export async function getRules(): Promise<Rule[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.rules);
  return (data[STORAGE_KEYS.rules] as Rule[] | undefined) ?? [];
}

/**
 * Trava única para gravar regras e grupos. Vale entre service worker, painel e popup (mesma
 * origem): sem ela, dois "ler → alterar → gravar" simultâneos fazem um apagar o outro
 * (ex.: fechar uma janela com duas abas que têm regra de aba).
 */
const RULES_AND_GROUPS_LOCK = 'webhutt.rules-and-groups';

function runWithRulesLock<T>(task: () => Promise<T>): Promise<T> {
  return navigator.locks.request(RULES_AND_GROUPS_LOCK, task) as Promise<T>;
}

async function writeRules(rules: Rule[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.rules]: rules });
}

async function writeGroups(groups: RuleGroup[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.groups]: groups });
}

/** Lê as regras atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export function updateRules(changeRules: (rules: Rule[]) => Rule[]): Promise<Rule[]> {
  return runWithRulesLock(async () => {
    const next = changeRules(await getRules());
    await writeRules(next);
    return next;
  });
}

/**
 * Lê os grupos atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada.
 * O grupo que foi ligado/desligado vira o "último grupo usado" (atalho de teclado).
 */
export function updateGroups(changeGroups: (groups: RuleGroup[]) => RuleGroup[]): Promise<RuleGroup[]> {
  return runWithRulesLock(async () => {
    const current = await getGroups();
    const next = changeGroups(current);
    await writeGroups(next);
    const toggled = next.find((group) => current.some((g) => g.id === group.id && g.enabled !== group.enabled));
    if (toggled) await saveLastUsedGroupId(toggled.id);
    return next;
  });
}

/**
 * Insere ou atualiza uma regra pelo id, mantendo a posição (ordem = prioridade). A versão
 * anterior vai para o histórico (`isHistoryVersionForced`: guarda mesmo dentro da janela de 60 s,
 * usado ao restaurar uma versão).
 */
export async function saveRule(rule: Rule, options: { isHistoryVersionForced?: boolean } = {}): Promise<void> {
  const updated = { ...rule, updatedAt: Date.now() };
  let previous: Rule | undefined;
  await updateRules((rules) => {
    const index = rules.findIndex((r) => r.id === rule.id);
    previous = index >= 0 ? rules[index] : undefined;
    return index >= 0 ? rules.map((r, i) => (i === index ? updated : r)) : [...rules, updated];
  });
  const before = previous;
  if (before) {
    await updateRuleHistory((history) => addRuleVersion(history, before, updated, Date.now(), { isForced: options.isHistoryVersionForced }));
  }
}

export async function removeRule(ruleId: string): Promise<void> {
  await updateRules((rules) => rules.filter((r) => r.id !== ruleId));
}

export async function getGroups(): Promise<RuleGroup[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.groups);
  return (data[STORAGE_KEYS.groups] as RuleGroup[] | undefined) ?? [];
}

export function createGroup(name: string): RuleGroup {
  return { id: crypto.randomUUID(), name, enabled: true, collapsed: false, createdAt: Date.now() };
}

/** Exclui o grupo; as regras e injeções dele ficam sem grupo (não são apagadas). */
export async function removeGroup(groupId: string): Promise<void> {
  await runWithRulesLock(async () => {
    const [groups, rules] = await Promise.all([getGroups(), getRules()]);
    await writeRules(rules.map((r) => (r.groupId === groupId ? { ...r, groupId: undefined } : r)));
    await updateInjections((injections) => (injections.some((i) => i.groupId === groupId)
      ? injections.map((i) => (i.groupId === groupId ? { ...i, groupId: undefined } : i))
      : injections));
    await writeGroups(groups.filter((g) => g.id !== groupId));
  });
}

/** Capivara (o laranja do mascote) é a padrão; quem escolheu outra paleta mantém a escolha. */
export const DEFAULT_APPEARANCE: Appearance = { palette: 'capybara' };

export async function getAppearance(): Promise<Appearance> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.appearance);
  return { ...DEFAULT_APPEARANCE, ...(data[STORAGE_KEYS.appearance] as Partial<Appearance> | undefined) };
}

export async function saveAppearance(appearance: Appearance): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.appearance]: appearance });
}

/**
 * Larguras salvas dos painéis laterais. Na primeira leitura migra a largura da lista de regras da
 * chave antiga (`webhutt.panelLayout`, { sidebarWidth }) para `webhutt.paneWidths.rules` e apaga a antiga.
 */
export async function getPaneWidths(): Promise<PaneWidths> {
  const data = await chrome.storage.local.get([STORAGE_KEYS.paneWidths, STORAGE_KEYS.panelLayout]);
  if (data[STORAGE_KEYS.paneWidths] !== undefined) return sanitizePaneWidths(data[STORAGE_KEYS.paneWidths]);
  const legacy = data[STORAGE_KEYS.panelLayout] as { sidebarWidth?: unknown } | undefined;
  if (legacy === undefined) return {};
  const migrated = sanitizePaneWidths({ rules: legacy?.sidebarWidth });
  await chrome.storage.local.set({ [STORAGE_KEYS.paneWidths]: migrated });
  await chrome.storage.local.remove(STORAGE_KEYS.panelLayout);
  return migrated;
}

export async function savePaneWidths(widths: PaneWidths): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.paneWidths]: widths });
}

export async function isRailCollapsed(): Promise<boolean> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.railCollapsed);
  return data[STORAGE_KEYS.railCollapsed] === true;
}

export async function saveRailCollapsed(isCollapsed: boolean): Promise<void> {
  if (isCollapsed) await chrome.storage.local.set({ [STORAGE_KEYS.railCollapsed]: true });
  else await chrome.storage.local.remove(STORAGE_KEYS.railCollapsed);
}

/** Idioma escolhido nas Configurações; undefined = ainda não escolheu (vale o do navegador). */
export async function getLanguagePreference(): Promise<Language | undefined> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.language);
  return data[STORAGE_KEYS.language] as Language | undefined;
}

export async function saveLanguagePreference(language: Language): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.language]: language });
}

/** Volta a seguir o idioma do navegador. */
export async function removeLanguagePreference(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.language);
}

export async function getSettings(): Promise<Settings> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.settings);
  return { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEYS.settings] as Partial<Settings> | undefined) };
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: settings });
}

export async function getHitLog(): Promise<HitLogEntry[]> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.hitLog);
  return (data[STORAGE_KEYS.hitLog] as HitLogEntry[] | undefined) ?? [];
}

export async function saveHitLog(entries: HitLogEntry[]): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.hitLog]: entries.slice(-HIT_LOG_LIMIT) });
}

export async function clearHitLog(): Promise<void> {
  await chrome.storage.session.remove(STORAGE_KEYS.hitLog);
}

export async function getCdpStatus(): Promise<CdpStatus> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.cdpStatus);
  return (data[STORAGE_KEYS.cdpStatus] as CdpStatus | undefined) ?? { attachedTabIds: [], suspendedByUser: false };
}

export async function saveCdpStatus(status: CdpStatus): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.cdpStatus]: status });
}

export async function getListenState(): Promise<ListenState> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.listenState);
  return (data[STORAGE_KEYS.listenState] as ListenState | undefined) ?? DEFAULT_LISTEN_STATE;
}

export async function saveListenState(state: ListenState): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.listenState]: state });
}

export async function getEnvironments(): Promise<Environment[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.environments);
  return (data[STORAGE_KEYS.environments] as Environment[] | undefined) ?? [];
}

export async function saveEnvironments(environments: Environment[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.environments]: environments });
}

/** Trava dos ambientes: painel e popup podem gravar a lista ao mesmo tempo. */
const ENVIRONMENTS_LOCK = 'webhutt.environments';

/** Lê os ambientes atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateEnvironments(changeEnvironments: (environments: Environment[]) => Environment[]): Promise<Environment[]> {
  let next: Environment[] = [];
  await navigator.locks.request(ENVIRONMENTS_LOCK, async () => {
    next = changeEnvironments(await getEnvironments());
    await saveEnvironments(next);
  });
  return next;
}

export function createEnvironment(name: string): Environment {
  return { id: crypto.randomUUID(), name, variables: [] };
}

/** Id do ambiente ativo; undefined = nenhum (as variáveis {{env.*}} ficam como estão). */
export async function getActiveEnvironmentId(): Promise<string | undefined> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.activeEnvironmentId);
  return data[STORAGE_KEYS.activeEnvironmentId] as string | undefined;
}

export async function saveActiveEnvironmentId(environmentId: string | undefined): Promise<void> {
  if (environmentId === undefined) await chrome.storage.local.remove(STORAGE_KEYS.activeEnvironmentId);
  else await chrome.storage.local.set({ [STORAGE_KEYS.activeEnvironmentId]: environmentId });
}

/** O ambiente ativo, se ainda existir na lista. */
export async function getActiveEnvironment(): Promise<Environment | undefined> {
  const [environments, activeId] = await Promise.all([getEnvironments(), getActiveEnvironmentId()]);
  return environments.find((environment) => environment.id === activeId);
}

/** Máscara LGPD ligada por padrão: quem compartilha um HAR ou um log não vaza dado de cliente sem querer. */
export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings = { maskSensitiveData: true };

export async function getPrivacySettings(): Promise<PrivacySettings> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.privacy);
  return { ...DEFAULT_PRIVACY_SETTINGS, ...(data[STORAGE_KEYS.privacy] as Partial<PrivacySettings> | undefined) };
}

export async function savePrivacySettings(settings: PrivacySettings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.privacy]: settings });
}

/** Regra em edição que ainda não foi salva (sobrevive a fechar e reabrir o painel). */
export async function getEditorDraft(): Promise<EditorDraft | undefined> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.editorDraft);
  return data[STORAGE_KEYS.editorDraft] as EditorDraft | undefined;
}

export async function saveEditorDraft(draft: EditorDraft): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.editorDraft]: draft });
}

export async function removeEditorDraft(): Promise<void> {
  await chrome.storage.session.remove(STORAGE_KEYS.editorDraft);
}

export async function getApiCollections(): Promise<ApiCollection[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.apiCollections);
  return (data[STORAGE_KEYS.apiCollections] as ApiCollection[] | undefined) ?? [];
}

async function writeApiCollections(collections: ApiCollection[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.apiCollections]: collections });
}

/** Trava das coleções: o painel pode estar aberto em mais de uma aba. */
const API_COLLECTIONS_LOCK = 'webhutt.apiCollections';

/** Lê as coleções atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateApiCollections(changeCollections: (collections: ApiCollection[]) => ApiCollection[]): Promise<ApiCollection[]> {
  let next: ApiCollection[] = [];
  await navigator.locks.request(API_COLLECTIONS_LOCK, async () => {
    next = changeCollections(await getApiCollections());
    await writeApiCollections(next);
  });
  return next;
}

export function createApiCollection(name: string): ApiCollection {
  return { id: crypto.randomUUID(), name, requests: [] };
}

export function createRuleId(): string {
  return crypto.randomUUID();
}

export function createEmptyRule(partial: Partial<Rule> = {}): Rule {
  const now = Date.now();
  return {
    id: createRuleId(),
    name: 'Nova regra',
    enabled: true,
    scope: { type: 'global' },
    engine: 'page',
    match: { url: '', matchType: 'contains', methods: [] },
    mode: 'modify',
    response: { headers: [], body: { type: 'none' } },
    delayMs: 0,
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

/** Gravação de sessão em andamento (só uma por vez); undefined = nenhuma. */
export async function getSessionRecordingState(): Promise<SessionRecordingState | undefined> {
  const data = await chrome.storage.session.get(STORAGE_KEYS.sessionRecording);
  return data[STORAGE_KEYS.sessionRecording] as SessionRecordingState | undefined;
}

export async function saveSessionRecordingState(state: SessionRecordingState): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.sessionRecording]: state });
}

export async function removeSessionRecordingState(): Promise<void> {
  await chrome.storage.session.remove(STORAGE_KEYS.sessionRecording);
}

// ───────────────────────────── injeções de JS/CSS ─────────────────────────────

export async function getInjections(): Promise<PageInjection[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.injections);
  return (data[STORAGE_KEYS.injections] as PageInjection[] | undefined) ?? [];
}

/** Trava das injeções: painel e popup podem gravar a lista ao mesmo tempo. */
const INJECTIONS_LOCK = 'webhutt.injections';

/** Lê as injeções atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateInjections(changeInjections: (injections: PageInjection[]) => PageInjection[]): Promise<PageInjection[]> {
  let next: PageInjection[] = [];
  await navigator.locks.request(INJECTIONS_LOCK, async () => {
    const current = await getInjections();
    next = changeInjections(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.injections]: next });
  });
  return next;
}

/** Insere ou atualiza uma injeção pelo id, mantendo a posição. */
export async function saveInjection(injection: PageInjection): Promise<void> {
  const updated = { ...injection, updatedAt: Date.now() };
  await updateInjections((injections) => {
    const index = injections.findIndex((i) => i.id === injection.id);
    return index >= 0 ? injections.map((i, position) => (position === index ? updated : i)) : [...injections, updated];
  });
}

export async function removeInjection(injectionId: string): Promise<void> {
  await updateInjections((injections) => injections.filter((i) => i.id !== injectionId));
}

export function createEmptyInjection(partial: Partial<PageInjection> = {}): PageInjection {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: '',
    enabled: true,
    match: { url: '', matchType: 'contains' },
    kind: 'css',
    code: '',
    // CSS no início do carregamento evita o pisca do estilo original.
    runAt: 'document_start',
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

// ───────────────────────────── histórico e lixeira das regras ─────────────────────────────

export async function getRuleHistory(): Promise<RuleHistory> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.ruleHistory);
  return (data[STORAGE_KEYS.ruleHistory] as RuleHistory | undefined) ?? {};
}

/** Trava do histórico: painel e outra aba do painel podem salvar regras ao mesmo tempo. */
const RULE_HISTORY_LOCK = 'webhutt.ruleHistory';

/** Lê o histórico, aplica a alteração e grava (só se mudou), sob a trava. */
export async function updateRuleHistory(changeHistory: (history: RuleHistory) => RuleHistory): Promise<void> {
  await navigator.locks.request(RULE_HISTORY_LOCK, async () => {
    const current = await getRuleHistory();
    const next = changeHistory(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.ruleHistory]: next });
  });
}

/** Regras na lixeira (as vencidas ficam de fora mesmo antes da limpeza). */
export async function getRuleTrash(now = Date.now()): Promise<TrashedRule[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.ruleTrash);
  return ((data[STORAGE_KEYS.ruleTrash] as TrashedRule[] | undefined) ?? []).filter((item) => !isTrashedRuleExpired(item, now));
}

async function writeRuleTrash(trash: TrashedRule[]): Promise<void> {
  if (trash.length) await chrome.storage.local.set({ [STORAGE_KEYS.ruleTrash]: trash });
  else await chrome.storage.local.remove(STORAGE_KEYS.ruleTrash);
}

/** Exclui a regra da lista e guarda na lixeira (volta com `restoreRuleFromTrash`). */
export async function moveRuleToTrash(ruleId: string): Promise<TrashedRule | undefined> {
  return runWithRulesLock(async () => {
    const rules = await getRules();
    const position = rules.findIndex((r) => r.id === ruleId);
    if (position < 0) return undefined;
    const item: TrashedRule = { rule: rules[position], deletedAt: Date.now(), position };
    await writeRules(rules.filter((r) => r.id !== ruleId));
    await writeRuleTrash([...(await getRuleTrash()).filter((t) => t.rule.id !== ruleId), item]);
    return item;
  });
}

/** Devolve a regra da lixeira para a lista, na posição de antes. false = não estava na lixeira. */
export async function restoreRuleFromTrash(ruleId: string): Promise<boolean> {
  return runWithRulesLock(async () => {
    const trash = await getRuleTrash();
    const item = trash.find((t) => t.rule.id === ruleId);
    if (!item) return false;
    await writeRules(insertRuleAtPosition(await getRules(), item.rule, item.position));
    await writeRuleTrash(trash.filter((t) => t !== item));
    return true;
  });
}

/** Apaga de vez regras da lixeira (com o histórico e a contagem de uso delas). Sem ids: esvazia a lixeira. */
export async function removeRulesFromTrash(ruleIds?: string[]): Promise<void> {
  const removedIds = await runWithRulesLock(async () => {
    const trash = await getRuleTrash();
    const removed = ruleIds ? trash.filter((t) => ruleIds.includes(t.rule.id)) : trash;
    await writeRuleTrash(trash.filter((t) => !removed.includes(t)));
    return removed.map((t) => t.rule.id);
  });
  await removeRuleDataOfDeletedRules(removedIds);
}

/** Tira da lixeira o que passou de 7 dias (e o histórico e a contagem dessas regras). */
export async function removeExpiredRulesFromTrash(now = Date.now()): Promise<void> {
  const expiredIds = await runWithRulesLock(async () => {
    const data = await chrome.storage.local.get(STORAGE_KEYS.ruleTrash);
    const stored = (data[STORAGE_KEYS.ruleTrash] as TrashedRule[] | undefined) ?? [];
    const expired = stored.filter((item) => isTrashedRuleExpired(item, now));
    if (expired.length) await writeRuleTrash(stored.filter((item) => !expired.includes(item)));
    return expired.map((item) => item.rule.id);
  });
  await removeRuleDataOfDeletedRules(expiredIds);
}

async function removeRuleDataOfDeletedRules(ruleIds: string[]): Promise<void> {
  if (ruleIds.length === 0) return;
  await updateRuleHistory((history) => (ruleIds.some((id) => id in history) ? removeRulesFromHistory(history, ruleIds) : history));
  await updateRuleUsage((usage) => (ruleIds.some((id) => id in usage) ? removeRulesFromUsage(usage, ruleIds) : usage));
}

// ───────────────────────────── contador de uso das regras ─────────────────────────────

export async function getRuleUsage(): Promise<RuleUsage> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.ruleUsage);
  return (data[STORAGE_KEYS.ruleUsage] as RuleUsage | undefined) ?? {};
}

/** Trava da contagem: o service worker grava os lotes e as Configurações zeram. */
const RULE_USAGE_LOCK = 'webhutt.ruleUsage';

/** Lê a contagem, aplica a alteração e grava (só se mudou), sob a trava. */
export async function updateRuleUsage(changeUsage: (usage: RuleUsage) => RuleUsage): Promise<void> {
  await navigator.locks.request(RULE_USAGE_LOCK, async () => {
    const current = await getRuleUsage();
    const next = changeUsage(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.ruleUsage]: next });
  });
}

/** Zera os contadores de todas as regras. */
export async function clearRuleUsage(): Promise<void> {
  await navigator.locks.request(RULE_USAGE_LOCK, () => chrome.storage.local.remove(STORAGE_KEYS.ruleUsage));
}

// ───────────────────────────── último grupo usado ─────────────────────────────

/** Id do último grupo ligado/desligado; undefined = nenhum ainda. */
export async function getLastUsedGroupId(): Promise<string | undefined> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.lastUsedGroupId);
  return data[STORAGE_KEYS.lastUsedGroupId] as string | undefined;
}

export async function saveLastUsedGroupId(groupId: string): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.lastUsedGroupId]: groupId });
}

// ───────────────────────────── schemas GraphQL (mock por schema) ─────────────────────────────

export async function getGraphqlSchemas(): Promise<GraphqlSchema[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.graphqlSchemas);
  return (data[STORAGE_KEYS.graphqlSchemas] as GraphqlSchema[] | undefined) ?? [];
}

/** Trava própria: dois painéis salvando schemas ao mesmo tempo não apagam um ao outro. */
const GRAPHQL_SCHEMAS_LOCK = 'webhutt.graphqlSchemas';

/** Lê os schemas atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateGraphqlSchemas(changeSchemas: (schemas: GraphqlSchema[]) => GraphqlSchema[]): Promise<GraphqlSchema[]> {
  let next: GraphqlSchema[] = [];
  await navigator.locks.request(GRAPHQL_SCHEMAS_LOCK, async () => {
    const current = await getGraphqlSchemas();
    next = changeSchemas(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.graphqlSchemas]: next });
  });
  return next;
}

/** Insere ou atualiza um schema pelo id, mantendo a posição. */
export async function saveGraphqlSchema(schema: GraphqlSchema): Promise<void> {
  await updateGraphqlSchemas((schemas) => {
    const index = schemas.findIndex((s) => s.id === schema.id);
    return index >= 0 ? schemas.map((s, position) => (position === index ? schema : s)) : [...schemas, schema];
  });
}

export async function removeGraphqlSchema(schemaId: string): Promise<void> {
  await updateGraphqlSchemas((schemas) => schemas.filter((s) => s.id !== schemaId));
}

// ───────────────────────────── primeira experiência ─────────────────────────────

/** A boas-vindas da instalação já foi fechada (não volta a abrir). */
export async function isWelcomeDismissed(): Promise<boolean> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.welcomeDismissed);
  return data[STORAGE_KEYS.welcomeDismissed] === true;
}

export async function saveWelcomeDismissed(): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.welcomeDismissed]: true });
}

/** Versão atualizada cuja faixa "Novidades da vX" ainda não foi fechada; undefined = nenhuma. */
export async function getPendingReleaseNotesVersion(): Promise<string | undefined> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.releaseNotesVersion);
  const version: unknown = data[STORAGE_KEYS.releaseNotesVersion];
  return typeof version === 'string' ? version : undefined;
}

export async function savePendingReleaseNotesVersion(version: string): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.releaseNotesVersion]: version });
}

export async function removePendingReleaseNotesVersion(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.releaseNotesVersion);
}

// ───────────────────────────── asserções da escuta ─────────────────────────────

export async function getTrafficAssertions(): Promise<TrafficAssertion[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.trafficAssertions);
  return (data[STORAGE_KEYS.trafficAssertions] as TrafficAssertion[] | undefined) ?? [];
}

/** Trava das asserções: o salvamento automático do editor e a importação podem gravar juntos. */
const TRAFFIC_ASSERTIONS_LOCK = 'webhutt.trafficAssertions';

/** Lê as asserções atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateTrafficAssertions(
  changeAssertions: (assertions: TrafficAssertion[]) => TrafficAssertion[],
): Promise<TrafficAssertion[]> {
  let next: TrafficAssertion[] = [];
  await navigator.locks.request(TRAFFIC_ASSERTIONS_LOCK, async () => {
    const current = await getTrafficAssertions();
    next = changeAssertions(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.trafficAssertions]: next });
  });
  return next;
}

/** Insere ou atualiza uma asserção pelo id, mantendo a posição. */
export async function saveTrafficAssertion(assertion: TrafficAssertion): Promise<void> {
  const updated = { ...assertion, updatedAt: Date.now() };
  await updateTrafficAssertions((assertions) => {
    const index = assertions.findIndex((a) => a.id === assertion.id);
    return index >= 0 ? assertions.map((a, position) => (position === index ? updated : a)) : [...assertions, updated];
  });
}

export async function removeTrafficAssertion(assertionId: string): Promise<void> {
  await updateTrafficAssertions((assertions) => assertions.filter((a) => a.id !== assertionId));
}

/** Comandos usados por último na paleta (Ctrl+Shift+P), o mais recente primeiro. */
export async function getCommandPaletteRecentIds(): Promise<string[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.commandPaletteRecents);
  const saved: unknown = data[STORAGE_KEYS.commandPaletteRecents];
  return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
}

export async function saveCommandPaletteRecentIds(commandIds: string[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.commandPaletteRecents]: commandIds });
}

// ───────────────────────────── Protobuf da escuta ─────────────────────────────

export async function getProtoFiles(): Promise<ProtoFile[]> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.protoFiles);
  return (data[STORAGE_KEYS.protoFiles] as ProtoFile[] | undefined) ?? [];
}

/** Trava dos .proto: dois painéis importando ao mesmo tempo não apagam um ao outro. */
const PROTO_FILES_LOCK = 'webhutt.protoFiles';

/** Lê os .proto atuais, aplica a alteração e grava, sob a trava. Devolve a lista gravada. */
export async function updateProtoFiles(changeFiles: (files: ProtoFile[]) => ProtoFile[]): Promise<ProtoFile[]> {
  let next: ProtoFile[] = [];
  await navigator.locks.request(PROTO_FILES_LOCK, async () => {
    const current = await getProtoFiles();
    next = changeFiles(current);
    if (next !== current) await chrome.storage.local.set({ [STORAGE_KEYS.protoFiles]: next });
  });
  return next;
}

export async function getProtoTypeBindings(): Promise<Record<string, ProtoTypeBinding>> {
  const data = await chrome.storage.local.get(STORAGE_KEYS.protoTypeBindings);
  return (data[STORAGE_KEYS.protoTypeBindings] as Record<string, ProtoTypeBinding> | undefined) ?? {};
}

/** Grava os tipos de um caminho; os dois vazios = remove a escolha (volta a deduzir). */
export async function saveProtoTypeBinding(urlPath: string, binding: ProtoTypeBinding): Promise<void> {
  await navigator.locks.request(STORAGE_KEYS.protoTypeBindings, async () => {
    const bindings = { ...(await getProtoTypeBindings()) };
    if (binding.requestType || binding.responseType) bindings[urlPath] = binding;
    else delete bindings[urlPath];
    await chrome.storage.local.set({ [STORAGE_KEYS.protoTypeBindings]: bindings });
  });
}

/**
 * Troca regras e grupos juntos sob a mesma trava de `updateRules`/`updateGroups` (sincronização:
 * um grupo que chega de fora traz as regras dele). `change` recebe o estado atual e devolve o novo.
 */
export function replaceRulesAndGroups(
  change: (state: { rules: Rule[]; groups: RuleGroup[] }) => { rules: Rule[]; groups: RuleGroup[] },
): Promise<{ rules: Rule[]; groups: RuleGroup[] }> {
  return runWithRulesLock(async () => {
    const [rules, groups] = await Promise.all([getRules(), getGroups()]);
    const next = change({ rules, groups });
    if (next.groups !== groups) await writeGroups(next.groups);
    if (next.rules !== rules) await writeRules(next.rules);
    return next;
  });
}
