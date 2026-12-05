/**
 * Seções da Ajuda, só dados: usadas pela aba Ajuda do painel e pelo site (scripts/build-site.mjs),
 * para os dois mostrarem o mesmo texto.
 */
import type { TranslationKey } from './i18n/pt-BR';
import type { IconName, IconTone } from './icons';

export interface HelpSection {
  id: string;
  icon: IconName;
  tone?: IconTone;
  titleKey: TranslationKey;
  /** Parágrafos (texto corrido: o porquê). */
  paragraphKeys: TranslationKey[];
  /** Itens de lista (passos ou opções). */
  itemKeys?: TranslationKey[];
  /** Lista numerada (passos em ordem) em vez de marcadores. */
  isOrdered?: boolean;
}

/** Guarda as chaves, não o texto: o idioma pode mudar com o painel aberto. */
export const HELP_SECTIONS: HelpSection[] = [
  { id: 'what', icon: 'wand', tone: 'outgoing', titleKey: 'help.whatTitle', paragraphKeys: ['help.whatText1', 'help.whatText2'] },
  {
    id: 'quick-start', icon: 'send', tone: 'incoming', titleKey: 'help.quickStartTitle', paragraphKeys: [], isOrdered: true,
    itemKeys: ['help.quickStart1', 'help.quickStart2', 'help.quickStart3', 'help.quickStart4'],
  },
  {
    id: 'scenarios', icon: 'layout-template', tone: 'outgoing', titleKey: 'help.scenariosTitle', paragraphKeys: ['help.scenariosText'],
    itemKeys: ['help.scenariosOpen', 'help.scenariosList'],
  },
  {
    id: 'rules', icon: 'pencil', titleKey: 'help.rulesTitle', paragraphKeys: ['help.rulesText'],
    itemKeys: ['help.rulesMatch', 'help.rulesConditions', 'help.rulesMode', 'help.rulesBody', 'help.rulesRequest', 'help.rulesSequence', 'help.rulesStream', 'help.rulesWhenStatus', 'help.rulesTemplates', 'help.rulesExtras', 'help.rulesFile', 'help.rulesCookies', 'help.rulesUserAgent'],
  },
  {
    id: 'script', icon: 'braces', tone: 'incoming', titleKey: 'help.scriptTitle', paragraphKeys: ['help.scriptText'],
    itemKeys: ['help.scriptContract', 'help.scriptTest', 'help.scriptIsolation', 'help.scriptPermission'],
  },
  {
    id: 'crud-rate-limit', icon: 'file-json', tone: 'incoming', titleKey: 'help.crudRateLimitTitle', paragraphKeys: ['help.crudRateLimitText'],
    itemKeys: ['help.crudRoutes', 'help.crudQuery', 'help.crudData', 'help.rateLimitHow', 'help.rateLimitCount'],
  },
  {
    id: 'graphql-mock', icon: 'code', tone: 'incoming', titleKey: 'help.graphqlMockTitle', paragraphKeys: ['help.graphqlMockText'],
    itemKeys: ['help.graphqlMockSchema', 'help.graphqlMockData', 'help.graphqlMockOverrides'],
  },
  {
    id: 'br-data', icon: 'dices', tone: 'incoming', titleKey: 'help.brDataTitle', paragraphKeys: ['help.brDataText'],
    itemKeys: ['help.brDataVariables', 'help.brDataLabels', 'help.brDataGenerators', 'help.brDataAi'],
  },
  {
    id: 'code-editor-library', icon: 'library-big', tone: 'incoming', titleKey: 'help.codeLibraryTitle', paragraphKeys: ['help.codeLibraryText'],
    itemKeys: ['help.codeEditorItem', 'help.codeEditorKeys', 'help.libraryItem', 'help.libraryReferenceItem', 'help.liveFileItem', 'help.liveFilePermissionItem'],
  },
  {
    id: 'editor', icon: 'circle-check', tone: 'outgoing', titleKey: 'help.editorTitle', paragraphKeys: ['help.editorText'],
    itemKeys: ['help.editorLayout', 'help.editorPanes', 'help.editorAutoSave', 'help.editorSave', 'help.editorSend', 'help.editorSearch', 'help.editorEscape', 'help.editorDialogs', 'help.editorKeyboard', 'help.editorHistory', 'help.editorTrash'],
  },
  {
    id: 'engines', icon: 'circle-dot', tone: 'ref', titleKey: 'help.enginesTitle', paragraphKeys: ['help.enginesText'],
    itemKeys: ['help.enginesPage', 'help.enginesCdp'],
  },
  {
    id: 'time-travel', icon: 'hourglass', tone: 'ref', titleKey: 'help.timeTravelTitle', paragraphKeys: ['help.timeTravelText'],
    itemKeys: ['help.timeTravelWhere', 'help.timeTravelClock', 'help.timeTravelZone', 'help.timeTravelEngines'],
  },
  {
    id: 'proxy', icon: 'network', tone: 'ref', titleKey: 'help.proxyTitle', paragraphKeys: ['help.proxyText'],
    itemKeys: ['help.proxyModes', 'help.proxyAuth', 'help.proxyTest', 'help.proxyMapRemote'],
  },
  {
    id: 'page-tests', icon: 'scan-eye', tone: 'ref', titleKey: 'help.pageTestsTitle', paragraphKeys: ['help.pageTestsText'],
    itemKeys: ['help.pageTestsPseudo', 'help.pageTestsMedia'],
  },
  {
    id: 'cors', icon: 'wand', tone: 'outgoing', titleKey: 'help.corsTitle', paragraphKeys: ['help.corsText'],
    itemKeys: ['help.corsDiagnosis', 'help.corsFix', 'help.corsTrackers'],
  },
  {
    id: 'chaos', icon: 'zap', tone: 'guard', titleKey: 'help.chaosTitle', paragraphKeys: ['help.chaosText'],
    itemKeys: ['help.chaosWhere', 'help.chaosSeed', 'help.chaosLog'],
  },
  {
    id: 'auto-disable', icon: 'timer', tone: 'shelf', titleKey: 'help.autoDisableTitle', paragraphKeys: ['help.autoDisableText'],
  },
  {
    id: 'scope', icon: 'globe', tone: 'outgoing', titleKey: 'help.scopeTitle', paragraphKeys: [],
    itemKeys: ['help.scopeGlobal', 'help.scopeTab', 'help.scopeDomain'],
  },
  {
    id: 'groups', icon: 'folder', tone: 'ref', titleKey: 'help.groupsTitle', paragraphKeys: ['help.groupsText'],
    itemKeys: ['help.groupsPriority', 'help.groupsToggle', 'help.groupsDrag', 'help.groupsVariables', 'help.groupsEnvironments', 'help.groupsExport'],
  },
  {
    id: 'lists', icon: 'warning', tone: 'guard', titleKey: 'help.listsTitle', paragraphKeys: [],
    itemKeys: ['help.listsHazard', 'help.listsFilters', 'help.listsSearch', 'help.listsCounters', 'help.listsUsage'],
  },
  {
    id: 'breakpoint', icon: 'pause', tone: 'guard', titleKey: 'help.breakpointTitle', paragraphKeys: ['help.breakpointText'],
    itemKeys: ['help.breakpointPause', 'help.breakpointThrottle'],
  },
  {
    id: 'injections', icon: 'code', tone: 'incoming', titleKey: 'help.injectionsTitle', paragraphKeys: ['help.injectionsText'],
    itemKeys: ['help.injectionsCss', 'help.injectionsJs', 'help.injectionsPermission', 'help.injectionsUserScripts', 'help.injectionsData'],
  },
  {
    id: 'listen', icon: 'radio', tone: 'incoming', titleKey: 'help.listenTitle', paragraphKeys: ['help.listenText'],
    itemKeys: ['help.listenStart', 'help.listenCreate', 'help.listenLimits', 'help.listenAssertions', 'help.listenAssertionNotify', 'help.listenContract', 'help.listenTypes', 'help.listenStreams', 'help.listenProtobuf'],
  },
  {
    id: 'recordings', icon: 'archive', tone: 'outgoing', titleKey: 'help.recordingsTitle', paragraphKeys: ['help.recordingsText'],
    itemKeys: ['help.recordingsReplay', 'help.recordingsCompare', 'help.recordingsEnvironments'],
  },
  {
    id: 'sessions', icon: 'video', tone: 'incoming', titleKey: 'help.sessionsTitle', paragraphKeys: ['help.sessionsText'],
    itemKeys: ['help.sessionsStart', 'help.sessionsPlayer', 'help.sessionsExport', 'help.sessionsPrivacy', 'help.sessionsLimits'],
  },
  {
    id: 'bug-report', icon: 'bug', tone: 'guard', titleKey: 'help.bugReportTitle', paragraphKeys: ['help.bugReportText'],
    itemKeys: ['help.bugReportContents', 'help.bugReportOutputs', 'help.bugReportPrivacy'],
  },
  {
    id: 'routines', icon: 'list-checks', tone: 'outgoing', titleKey: 'help.routinesTitle', paragraphKeys: ['help.routinesText'],
    itemKeys: ['help.routinesSteps', 'help.routinesRequests', 'help.routinesRun', 'help.routinesRestore', 'help.routinesExport'],
  },
  {
    id: 'local-ai', icon: 'sparkles', tone: 'outgoing', titleKey: 'help.localAiTitle', paragraphKeys: ['help.localAiText'],
    itemKeys: ['help.localAiExplain', 'help.localAiSummary', 'help.localAiPrivacy', 'help.localAiEnable'],
  },
  {
    id: 'traffic-search', icon: 'text-search', tone: 'incoming', titleKey: 'help.trafficSearchTitle', paragraphKeys: ['help.trafficSearchText'],
  },
  {
    id: 'personas', icon: 'users', tone: 'ref', titleKey: 'help.personasTitle', paragraphKeys: ['help.personasText'],
    itemKeys: ['help.personasSave', 'help.personasEnter', 'help.personasManage', 'help.personasLimits'],
  },
  {
    id: 'feature-flags', icon: 'flag', tone: 'outgoing', titleKey: 'help.featureFlagsTitle', paragraphKeys: ['help.featureFlagsText'],
    itemKeys: ['help.featureFlagsProviders', 'help.featureFlagsUse', 'help.featureFlagsLimits'],
  },
  {
    id: 'devtools', icon: 'activity', tone: 'incoming', titleKey: 'help.devtoolsTitle', paragraphKeys: ['help.devtoolsText'],
    itemKeys: ['help.devtoolsPanel', 'help.devtoolsAnalytics', 'help.devtoolsJwt'],
  },
  {
    id: 'request', icon: 'clipboard-paste', tone: 'incoming', titleKey: 'help.requestTitle', paragraphKeys: ['help.requestText'],
    itemKeys: ['help.requestCurl', 'help.requestSend', 'help.requestTest', 'help.requestCurlToRule', 'help.requestCopyAs'],
  },
  {
    id: 'collections', icon: 'folder', tone: 'ref', titleKey: 'help.collectionsTitle', paragraphKeys: ['help.collectionsText'],
    itemKeys: ['help.collectionsEdit', 'help.collectionsSave', 'help.collectionsRule', 'help.collectionsFiles'],
  },
  {
    id: 'export-share', icon: 'share', tone: 'outgoing', titleKey: 'help.exportShareTitle', paragraphKeys: ['help.exportShareText'],
    itemKeys: ['help.exportShareTestCode', 'help.exportShareTestCodeLimits', 'help.exportShareLink', 'help.exportShareLinkImport', 'help.exportShareCollections'],
  },
  {
    // No painel, a lista vem de chrome.commands.getAll (as teclas que o usuário definiu); no site, as sugeridas.
    id: 'shortcuts', icon: 'keyboard', tone: 'ref', titleKey: 'help.shortcutsTitle', paragraphKeys: ['help.shortcutsText'],
    itemKeys: ['help.shortcutsToggle', 'help.shortcutsPanel', 'help.shortcutsGroup'],
  },
  {
    id: 'command-palette', icon: 'command', tone: 'ref', titleKey: 'help.commandPaletteTitle', paragraphKeys: ['help.commandPaletteText'],
    itemKeys: ['help.commandPaletteActions', 'help.commandPaletteKeys'],
  },
  {
    id: 'popup', icon: 'panel', tone: 'ref', titleKey: 'help.popupTitle', paragraphKeys: ['help.popupText'],
  },
  {
    id: 'sync', icon: 'share', tone: 'outgoing', titleKey: 'help.syncTitle', paragraphKeys: ['help.syncText'],
    itemKeys: ['help.syncFolder', 'help.syncPullPush', 'help.syncAuto', 'help.syncBrowser', 'help.syncSecrets'],
  },
  {
    id: 'data', icon: 'file-json', tone: 'outgoing', titleKey: 'help.dataTitle', paragraphKeys: [],
    itemKeys: ['help.dataExport', 'help.dataImport', 'help.dataImportApps', 'help.dataImportOpenApi', 'help.dataLog', 'help.dataLogExport', 'help.dataSettings', 'help.dataPrivacy'],
  },
  {
    id: 'limits', icon: 'warning', tone: 'shelf', titleKey: 'help.limitsTitle', paragraphKeys: ['help.limitsText'],
    itemKeys: ['help.limitsPages', 'help.limitsPageEngine', 'help.limitsCdp', 'help.limitsPrivacy'],
  },
];
