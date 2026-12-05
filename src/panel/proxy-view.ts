/**
 * Tela "Proxy" do painel: modo (desligado, por regras, tudo por um perfil), perfis, regras de
 * roteamento em ordem, regra padrão, exceções, teste "Para onde vai esta URL?", Map Remote e
 * exportar/importar. Quem aplica no navegador é o service worker (background/proxy-manager.ts),
 * que observa as chaves do storage.
 *
 * As edições ficam num rascunho até "Salvar" (o PAC só muda com a configuração válida); trocar o
 * modo grava na hora. O redesenho completo acontece só em mudanças de estrutura (incluir, remover,
 * mover, trocar tipo); digitar só atualiza o rascunho.
 */
import { runInDialogQueue, showAlertDialog, showConfirmDialog } from '../shared/app-dialog';
import { createElement, downloadJsonFile, showToast } from '../shared/dom';
import { type TranslationKey, t } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import {
  MAP_REMOTE_ENGINES, type MapRemote, type MapRemoteEngine, type MapRemoteProblem, applyMapRemoteToUrl, convertToMapRemotes,
  getMapRemoteListProblems,
} from '../shared/map-remote';
import { getCachedOptionalPermission, hasOptionalPermission, watchOptionalPermissionChanges } from '../shared/optional-permissions';
import {
  DEFAULT_PROXY_BYPASS, PROXY_SCHEMES, type ProxyConfig, type ProxyCredentialsByProfile, type ProxyMode, type ProxyProfile, type ProxyScheme,
  convertToProxyConfigImport, describeActiveProxy, evaluateProxyRoute, getProxyConfigErrors, isProxySchemeWithCredentials,
} from '../shared/proxy-config';
import {
  type ProxyControlLevel, type ProxyLastError, getMapRemotes, getProxyConfig, getProxyControlLevel, getProxyCredentials, getProxyLastError,
  saveMapRemotes, saveProxyConfig, saveProxyCredentials,
} from '../shared/proxy-store';
import { STORAGE_KEYS, getSettings } from '../shared/storage';
import { registerCommandProvider, showPanelView } from './command-registry';
import { renderPermissionNotice } from './permission-notice';

const VIEW_ID = 'proxy-view';
const EXPORT_FORMAT = 'webhuttbr-proxy';

interface ProxyViewOptions {
  /** Avisa o painel (barra de status) o proxy ativo: nome do perfil/"por regras", ou undefined. */
  onActiveProxyChanged?: (label: string | undefined) => void;
}

let options: ProxyViewOptions = {};
let draft: ProxyConfig | undefined;
let draftCredentials: ProxyCredentialsByProfile = {};
let draftMappings: MapRemote[] = [];
let isProxyDirty = false;
let isMappingsDirty = false;
let controlLevel: ProxyControlLevel | undefined;
let lastError: ProxyLastError | undefined;
let isExtensionEnabled = true;
let testUrl = '';

function getContainer(): HTMLElement | null {
  return document.getElementById(VIEW_ID);
}

function cloneConfig(config: ProxyConfig): ProxyConfig {
  return JSON.parse(JSON.stringify(config)) as ProxyConfig;
}

/** Lê o que está salvo para o rascunho (descarta edições não salvas da parte indicada). */
async function loadDrafts(parts: { proxy: boolean; mappings: boolean }): Promise<void> {
  const [config, credentials, mappings] = await Promise.all([getProxyConfig(), getProxyCredentials(), getMapRemotes()]);
  if (parts.proxy) {
    draft = cloneConfig(config);
    draftCredentials = JSON.parse(JSON.stringify(credentials)) as ProxyCredentialsByProfile;
    isProxyDirty = false;
  }
  if (parts.mappings) {
    draftMappings = JSON.parse(JSON.stringify(mappings)) as MapRemote[];
    isMappingsDirty = false;
  }
  options.onActiveProxyChanged?.(isExtensionEnabled ? describeActiveProxy(config) : undefined);
}

function markProxyDirty(): void {
  isProxyDirty = true;
  getContainer()?.querySelector('#proxy-dirty')?.classList.remove('hidden');
}

function markMappingsDirty(): void {
  isMappingsDirty = true;
  getContainer()?.querySelector('#map-remote-dirty')?.classList.remove('hidden');
}

/** Redesenha e devolve o foco ao elemento com `focusId` (ou ao que estava focado, se ainda existir). */
function redrawWithFocus(focusId?: string): void {
  const container = getContainer();
  const previousId = document.activeElement instanceof HTMLElement && container?.contains(document.activeElement) ? document.activeElement.id : '';
  renderProxyView();
  const target = (focusId && document.getElementById(focusId)) || (previousId && document.getElementById(previousId));
  if (target instanceof HTMLElement) target.focus();
}

// ───────────────────────────── modo ─────────────────────────────

/** Grava só o modo (e o perfil do "tudo por"), em cima do que está salvo. */
async function saveProxyMode(mode: ProxyMode, fixedProfileId: string | undefined): Promise<void> {
  const saved = await getProxyConfig();
  const next: ProxyConfig = { ...saved, mode, ...(fixedProfileId ? { fixedProfileId } : {}) };
  if (mode !== 'fixed') delete next.fixedProfileId;
  if (mode !== 'off' && saved.profiles.length === 0) {
    showToast(t('proxy.needSavedProfile'), 'error');
    redrawWithFocus();
    return;
  }
  if (mode === 'fixed' && !saved.profiles.some((profile) => profile.id === fixedProfileId)) {
    showToast(t('proxy.needSavedProfile'), 'error');
    redrawWithFocus();
    return;
  }
  await saveProxyConfig(next);
  if (draft) {
    draft.mode = next.mode;
    if (next.fixedProfileId) draft.fixedProfileId = next.fixedProfileId;
    else delete draft.fixedProfileId;
  }
  showToast(mode === 'off' ? t('proxy.turnedOffToast') : t('proxy.turnedOnToast', { name: describeActiveProxy(next) ?? '' }));
}

function renderModeCard(config: ProxyConfig, savedProfiles: ProxyProfile[]): HTMLElement {
  const fixedSelect = createElement('select', { id: 'proxy-fixed-profile', 'aria-label': t('proxy.fixedProfileLabel') },
    ...savedProfiles.map((profile) => createElement('option', { value: profile.id }, profile.name)));
  fixedSelect.value = config.fixedProfileId ?? savedProfiles[0]?.id ?? '';
  fixedSelect.disabled = savedProfiles.length === 0;
  fixedSelect.addEventListener('change', () => {
    if (config.mode === 'fixed') void saveProxyMode('fixed', fixedSelect.value);
  });
  const radio = (mode: ProxyMode, labelKey: TranslationKey, extra?: HTMLElement) => {
    const input = createElement('input', {
      type: 'radio', name: 'proxy-mode', id: `proxy-mode-${mode}`, value: mode, checked: config.mode === mode,
      disabled: mode !== 'off' && savedProfiles.length === 0,
    });
    input.addEventListener('change', () => {
      if (input.checked) void saveProxyMode(mode, mode === 'fixed' ? fixedSelect.value : undefined);
    });
    return createElement('div', { class: 'proxy-mode-option' },
      input, createElement('label', { for: input.id }, t(labelKey)), extra ?? null);
  };
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'proxy-mode-title' },
    createElement('h3', { id: 'proxy-mode-title', class: 'proxy-card-title' }, t('proxy.modeTitle')),
    createElement('fieldset', { class: 'proxy-mode-options' },
      createElement('legend', { class: 'proxy-sr-only' }, t('proxy.modeTitle')),
      radio('off', 'proxy.modeOff'),
      radio('rules', 'proxy.modeRules'),
      radio('fixed', 'proxy.modeFixed', fixedSelect)),
    savedProfiles.length === 0 ? createElement('p', { class: 'help' }, t('proxy.modeNeedsProfile')) : null,
    !isExtensionEnabled && config.mode !== 'off' ? createElement('p', { class: 'small status-warn' }, t('proxy.extensionOffNote')) : null,
  );
}

function renderControlWarning(): HTMLElement | null {
  if (controlLevel === 'controlled_by_other_extensions' || controlLevel === 'not_controllable') {
    return createElement('div', { class: 'card proxy-warning', id: 'proxy-control-warning', role: 'alert' },
      createIcon('warning', { size: 16, tone: 'shelf' }),
      createElement('p', {}, t(controlLevel === 'not_controllable' ? 'proxy.controlPolicy' : 'proxy.controlOtherExtension')));
  }
  return null;
}

function renderLastError(): HTMLElement | null {
  if (!lastError) return null;
  return createElement('p', { class: 'small status-error', id: 'proxy-last-error', role: 'status' },
    t('proxy.lastError', { error: lastError.error, time: new Date(lastError.at).toLocaleTimeString() }));
}

// ───────────────────────────── perfis ─────────────────────────────

function createProfile(): ProxyProfile {
  const index = (draft?.profiles.length ?? 0) + 1;
  return { id: crypto.randomUUID(), name: t('proxy.newProfileName', { index }), scheme: 'http', host: '', port: 8080 };
}

function renderProfileRow(profile: ProxyProfile, index: number): HTMLElement {
  const label = (key: TranslationKey) => `${t(key)} — ${profile.name || index + 1}`;
  const nameInput = createElement('input', {
    type: 'text', id: `proxy-profile-name-${index}`, 'data-field': 'name', value: profile.name, 'aria-label': label('proxy.profileName'),
    placeholder: t('proxy.profileName'),
  });
  nameInput.addEventListener('input', () => { profile.name = nameInput.value; markProxyDirty(); });
  const schemeSelect = createElement('select', { id: `proxy-profile-scheme-${index}`, 'data-field': 'scheme', 'aria-label': label('proxy.profileScheme') },
    ...PROXY_SCHEMES.map((scheme) => createElement('option', { value: scheme }, scheme.toUpperCase())));
  schemeSelect.value = profile.scheme;
  schemeSelect.addEventListener('change', () => {
    profile.scheme = schemeSelect.value as ProxyScheme;
    if (!isProxySchemeWithCredentials(profile.scheme)) delete draftCredentials[profile.id];
    markProxyDirty();
    redrawWithFocus(schemeSelect.id);
  });
  const hostInput = createElement('input', {
    type: 'text', class: 'mono', id: `proxy-profile-host-${index}`, 'data-field': 'host', value: profile.host, spellcheck: 'false',
    placeholder: 'proxy.empresa.com.br', 'aria-label': label('proxy.profileHost'),
  });
  hostInput.addEventListener('input', () => { profile.host = hostInput.value.trim(); markProxyDirty(); });
  const portInput = createElement('input', {
    type: 'number', class: 'mono proxy-port', id: `proxy-profile-port-${index}`, 'data-field': 'port', min: '1', max: '65535',
    value: String(profile.port), 'aria-label': label('proxy.profilePort'),
  });
  portInput.addEventListener('input', () => { profile.port = Number(portInput.value); markProxyDirty(); });
  const removeButton = createElement('button', {
    type: 'button', class: 'icon-button', title: t('proxy.removeProfile'), 'aria-label': label('proxy.removeProfile'),
    onclick: () => {
      if (!draft) return;
      draft.profiles = draft.profiles.filter((item) => item.id !== profile.id);
      delete draftCredentials[profile.id];
      // Quem apontava para o perfil volta a ir direto.
      draft.routes = draft.routes.map((route) => (route.profileId === profile.id ? { ...route, profileId: null } : route));
      if (draft.defaultProfileId === profile.id) draft.defaultProfileId = null;
      markProxyDirty();
      redrawWithFocus('proxy-add-profile');
    },
  }, createIcon('trash', { size: 14, tone: 'guard' }));

  const row = createElement('li', { class: 'proxy-profile', 'data-profile-id': profile.id },
    createElement('div', { class: 'proxy-profile-main' }, nameInput, schemeSelect, hostInput, portInput, removeButton));
  if (isProxySchemeWithCredentials(profile.scheme)) {
    const credentials = draftCredentials[profile.id] ?? { username: '', password: '' };
    const updateCredentials = () => {
      const username = userInput.value;
      const password = passwordInput.value;
      if (username || password) draftCredentials[profile.id] = { username, password };
      else delete draftCredentials[profile.id];
      markProxyDirty();
    };
    const userInput = createElement('input', {
      type: 'text', id: `proxy-profile-user-${index}`, 'data-field': 'username', value: credentials.username, autocomplete: 'off',
      placeholder: t('proxy.profileUser'), 'aria-label': label('proxy.profileUser'),
    });
    const passwordInput = createElement('input', {
      type: 'password', id: `proxy-profile-password-${index}`, 'data-field': 'password', value: credentials.password, autocomplete: 'new-password',
      placeholder: t('proxy.profilePassword'), 'aria-label': label('proxy.profilePassword'),
    });
    userInput.addEventListener('input', updateCredentials);
    passwordInput.addEventListener('input', updateCredentials);
    row.append(createElement('div', { class: 'proxy-profile-credentials' }, userInput, passwordInput));
    const notice = credentials.username || credentials.password ? renderProxyAuthPermissionNotice() : null;
    if (notice) row.append(notice);
  } else if (profile.scheme === 'socks5') {
    row.append(createElement('p', { class: 'help' }, t('proxy.socksNoAuth')));
  }
  return row;
}

/** Sem a permissão, a senha não é enviada: aviso com o "Permitir" (some ao conceder). */
function renderProxyAuthPermissionNotice(): HTMLElement | null {
  if (getCachedOptionalPermission('webRequestAuthProvider') !== false) return null;
  return renderPermissionNotice({ permission: 'webRequestAuthProvider', titleKey: 'proxy.authPermissionTitle', textKey: 'proxy.authPermissionText' });
}

function renderProfilesCard(config: ProxyConfig): HTMLElement {
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'proxy-profiles-title' },
    createElement('h3', { id: 'proxy-profiles-title', class: 'proxy-card-title' }, t('proxy.profilesTitle')),
    config.profiles.length
      ? createElement('ul', { class: 'proxy-list', id: 'proxy-profiles' }, ...config.profiles.map(renderProfileRow))
      : createElement('p', { class: 'help' }, t('proxy.noProfiles')),
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn', id: 'proxy-add-profile',
        onclick: () => {
          if (!draft) return;
          draft.profiles.push(createProfile());
          markProxyDirty();
          redrawWithFocus(`proxy-profile-name-${draft.profiles.length - 1}`);
        },
      }, createIcon('plus', { size: 14 }), ` ${t('proxy.addProfile')}`)),
    createElement('p', { class: 'help' }, t('proxy.passwordStorageNote')),
  );
}

// ───────────────────────────── regras de roteamento ─────────────────────────────

function createTargetSelect(id: string, ariaLabel: string, profiles: ProxyProfile[], value: string | null, onChange: (value: string | null) => void): HTMLSelectElement {
  const select = createElement('select', { id, 'aria-label': ariaLabel },
    createElement('option', { value: '' }, t('proxy.direct')),
    ...profiles.map((profile) => createElement('option', { value: profile.id }, profile.name || profile.host || '?')));
  select.value = value ?? '';
  select.addEventListener('change', () => onChange(select.value || null));
  return select;
}

function moveRoute(index: number, offset: number): void {
  if (!draft) return;
  const target = index + offset;
  if (target < 0 || target >= draft.routes.length) return;
  const routes = [...draft.routes];
  [routes[index], routes[target]] = [routes[target], routes[index]];
  draft.routes = routes;
  markProxyDirty();
  redrawWithFocus(`proxy-route-${offset < 0 ? 'up' : 'down'}-${target}`);
}

function renderRouteRow(config: ProxyConfig, index: number): HTMLElement {
  const route = config.routes[index];
  const position = index + 1;
  const patternInput = createElement('input', {
    type: 'text', class: 'mono grow', id: `proxy-route-pattern-${index}`, value: route.pattern, spellcheck: 'false',
    placeholder: '*.empresa.com.br', 'aria-label': t('proxy.routePatternLabel', { index: position }),
  });
  patternInput.addEventListener('input', () => { route.pattern = patternInput.value.trim(); markProxyDirty(); });
  const targetSelect = createTargetSelect(`proxy-route-target-${index}`, t('proxy.routeTargetLabel', { index: position }), config.profiles, route.profileId,
    (value) => { route.profileId = value; markProxyDirty(); });
  const button = (id: string, icon: Parameters<typeof createIcon>[0], labelKey: TranslationKey, onclick: () => void, disabled = false) =>
    createElement('button', {
      type: 'button', class: 'icon-button', id, title: t(labelKey), 'aria-label': `${t(labelKey)} — ${t('proxy.routeLabel', { index: position })}`, onclick, disabled,
    }, createIcon(icon, { size: 14 }));
  return createElement('li', { class: 'proxy-route', 'data-route-index': String(index) },
    createElement('span', { class: 'proxy-route-index mono', 'aria-hidden': 'true' }, String(position)),
    patternInput, createElement('span', { class: 'proxy-route-arrow', 'aria-hidden': 'true' }, '→'), targetSelect,
    button(`proxy-route-up-${index}`, 'chevron-up', 'proxy.moveUp', () => moveRoute(index, -1), index === 0),
    button(`proxy-route-down-${index}`, 'chevron-down', 'proxy.moveDown', () => moveRoute(index, 1), index === config.routes.length - 1),
    button(`proxy-route-remove-${index}`, 'trash', 'proxy.removeRoute', () => {
      draft?.routes.splice(index, 1);
      markProxyDirty();
      redrawWithFocus('proxy-add-route');
    }));
}

function renderRoutesCard(config: ProxyConfig): HTMLElement {
  const bypassInput = createElement('textarea', {
    id: 'proxy-bypass', class: 'mono', rows: 4, spellcheck: 'false', 'aria-describedby': 'proxy-bypass-help',
  });
  bypassInput.value = config.bypass.join('\n');
  bypassInput.addEventListener('input', () => {
    if (!draft) return;
    draft.bypass = bypassInput.value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
    markProxyDirty();
  });
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'proxy-routes-title' },
    createElement('h3', { id: 'proxy-routes-title', class: 'proxy-card-title' }, t('proxy.routesTitle')),
    createElement('p', { class: 'help' }, t('proxy.routesHelp')),
    config.routes.length
      ? createElement('ol', { class: 'proxy-list', id: 'proxy-routes' }, ...config.routes.map((_route, index) => renderRouteRow(config, index)))
      : createElement('p', { class: 'help' }, t('proxy.noRoutes')),
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn', id: 'proxy-add-route',
        onclick: () => {
          if (!draft) return;
          draft.routes.push({ id: crypto.randomUUID(), pattern: '', profileId: draft.profiles[0]?.id ?? null });
          markProxyDirty();
          redrawWithFocus(`proxy-route-pattern-${draft.routes.length - 1}`);
        },
      }, createIcon('plus', { size: 14 }), ` ${t('proxy.addRoute')}`)),
    createElement('div', { class: 'proxy-field' },
      createElement('label', { for: 'proxy-default-target' }, t('proxy.defaultTarget')),
      createTargetSelect('proxy-default-target', t('proxy.defaultTarget'), config.profiles, config.defaultProfileId,
        (value) => { if (draft) draft.defaultProfileId = value; markProxyDirty(); })),
    createElement('div', { class: 'proxy-field' },
      createElement('label', { for: 'proxy-bypass' }, t('proxy.bypassLabel')),
      bypassInput,
      createElement('p', { class: 'help', id: 'proxy-bypass-help' }, t('proxy.bypassHelp', { defaults: DEFAULT_PROXY_BYPASS.join(', ') }))),
  );
}

async function saveProxyDraft(errorBox: HTMLElement): Promise<void> {
  if (!draft) return;
  const saved = await getProxyConfig();
  // O modo é o salvo (trocar o modo grava na hora); o perfil fixo removido desliga o proxy.
  const next: ProxyConfig = { ...cloneConfig(draft), mode: saved.mode, ...(saved.fixedProfileId ? { fixedProfileId: saved.fixedProfileId } : {}) };
  if (next.mode === 'fixed' && !next.profiles.some((profile) => profile.id === next.fixedProfileId)) {
    next.mode = 'off';
    delete next.fixedProfileId;
  }
  if (next.profiles.length === 0) next.mode = 'off';
  next.profiles = next.profiles.map((profile) => ({ ...profile, name: profile.name.trim(), host: profile.host.trim().toLowerCase() }));
  const errors = getProxyConfigErrors(next);
  if (errors.length) {
    errorBox.replaceChildren(...errors.map((error) => createElement('li', {}, error)));
    errorBox.classList.remove('hidden');
    errorBox.focus();
    return;
  }
  errorBox.replaceChildren();
  errorBox.classList.add('hidden');
  const credentials = Object.fromEntries(Object.entries(draftCredentials)
    .filter(([profileId]) => next.profiles.some((profile) => profile.id === profileId && isProxySchemeWithCredentials(profile.scheme))));
  await saveProxyCredentials(credentials);
  await saveProxyConfig(next);
  isProxyDirty = false;
  showToast(t('proxy.savedToast'));
  await loadDrafts({ proxy: true, mappings: false });
  redrawWithFocus('proxy-save');
}

function renderSaveRow(): HTMLElement {
  const errorBox = createElement('ul', { class: 'small status-error proxy-errors hidden', id: 'proxy-errors', role: 'alert', tabindex: '-1' });
  return createElement('div', { class: 'stack proxy-save-row' },
    errorBox,
    createElement('div', { class: 'row wrap' },
      createElement('button', { type: 'button', class: 'btn btn-primary', id: 'proxy-save', onclick: () => void saveProxyDraft(errorBox) },
        createIcon('check', { size: 14 }), ` ${t('proxy.save')}`),
      createElement('button', {
        type: 'button', class: 'btn', id: 'proxy-discard',
        onclick: () => void loadDrafts({ proxy: true, mappings: false }).then(() => redrawWithFocus('proxy-discard')),
      }, t('proxy.discard')),
      createElement('span', { class: `small status-warn ${isProxyDirty ? '' : 'hidden'}`, id: 'proxy-dirty' }, t('proxy.unsaved'))));
}

// ───────────────────────────── teste ─────────────────────────────

function describeRouteResult(config: ProxyConfig, url: string): string {
  const evaluated = evaluateProxyRoute(config.mode === 'off' ? { ...config, mode: 'rules' } : config, url);
  const target = evaluated.target === 'DIRECT' ? t('proxy.direct') : evaluated.target;
  let text: string;
  switch (evaluated.reason) {
    case 'invalid-url': return t('proxy.testInvalidUrl');
    case 'bypass': text = t('proxy.testBypass', { entry: evaluated.bypassEntry ?? '' }); break;
    case 'route': text = t('proxy.testRoute', { index: (evaluated.routeIndex ?? 0) + 1, target }); break;
    case 'fixed': text = t('proxy.testFixed', { target }); break;
    default: text = t('proxy.testDefault', { target });
  }
  return config.mode === 'off' ? `${text} ${t('proxy.testModeOff')}` : text;
}

function renderTestCard(config: ProxyConfig): HTMLElement {
  const result = createElement('p', { class: 'proxy-test-result mono', id: 'proxy-test-result', role: 'status', 'aria-live': 'polite' });
  const input = createElement('input', {
    type: 'url', class: 'mono grow', id: 'proxy-test-url', value: testUrl, placeholder: 'https://api.empresa.com.br/v1/users',
    'aria-label': t('proxy.testLabel'), spellcheck: 'false',
  });
  const runTest = () => {
    testUrl = input.value;
    result.textContent = input.value.trim() ? describeRouteResult(config, input.value) : '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runTest();
  });
  if (testUrl) runTest();
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'proxy-test-title' },
    createElement('h3', { id: 'proxy-test-title', class: 'proxy-card-title' }, t('proxy.testTitle')),
    createElement('div', { class: 'row' }, input,
      createElement('button', { type: 'button', class: 'btn', id: 'proxy-test-run', onclick: runTest }, t('proxy.testRun'))),
    result,
    createElement('p', { class: 'help' }, t('proxy.testHelp')));
}

// ───────────────────────────── Map Remote ─────────────────────────────

const ENGINE_LABEL_KEYS: Record<MapRemoteEngine, TranslationKey> = {
  dnr: 'mapRemote.engineDnr', cdp: 'mapRemote.engineCdp', page: 'mapRemote.enginePage',
};

function describeMapRemoteProblem(problem: MapRemoteProblem): string {
  switch (problem.code) {
    case 'source': return t('mapRemote.errorSource', { value: problem.value });
    case 'target': return t('mapRemote.errorTarget', { value: problem.value });
    case 'same': return t('mapRemote.errorSame', { value: problem.value });
    case 'duplicate': return t('mapRemote.errorDuplicate', { value: problem.value });
    case 'tooMany': return t('proxy.errorTooMany', { max: problem.value });
    default: return t('mapRemote.errorEngine');
  }
}

function renderMappingRow(mapping: MapRemote, index: number): HTMLElement {
  const position = index + 1;
  const label = (key: TranslationKey) => `${t(key)} — ${t('mapRemote.rowLabel', { index: position })}`;
  const enabledInput = createElement('input', { type: 'checkbox', id: `map-remote-enabled-${index}`, checked: mapping.enabled, 'aria-label': label('mapRemote.enabled') });
  enabledInput.addEventListener('change', () => { mapping.enabled = enabledInput.checked; markMappingsDirty(); });
  const preview = createElement('span', { class: 'help mono map-remote-preview', id: `map-remote-preview-${index}` });
  const updatePreview = () => {
    const example = applyMapRemoteToUrl(mapping, `${/^https?:\/\//i.test(mapping.source) ? mapping.source.replace(/\/$/, '') : `https://${mapping.source}`}/caminho?q=1`);
    preview.textContent = example ? `→ ${example}` : '';
  };
  const sourceInput = createElement('input', {
    type: 'text', class: 'mono grow', id: `map-remote-source-${index}`, value: mapping.source, spellcheck: 'false',
    placeholder: 'www.loja.com', 'aria-label': label('mapRemote.source'),
  });
  sourceInput.addEventListener('input', () => { mapping.source = sourceInput.value.trim(); markMappingsDirty(); updatePreview(); });
  const targetInput = createElement('input', {
    type: 'text', class: 'mono grow', id: `map-remote-target-${index}`, value: mapping.target, spellcheck: 'false',
    placeholder: 'http://localhost:3000', 'aria-label': label('mapRemote.target'),
  });
  targetInput.addEventListener('input', () => { mapping.target = targetInput.value.trim(); markMappingsDirty(); updatePreview(); });
  const engineSelect = createElement('select', { id: `map-remote-engine-${index}`, 'aria-label': label('mapRemote.engine') },
    ...MAP_REMOTE_ENGINES.map((engine) => createElement('option', { value: engine }, t(ENGINE_LABEL_KEYS[engine]))));
  engineSelect.value = mapping.engine;
  engineSelect.addEventListener('change', () => {
    mapping.engine = engineSelect.value as MapRemoteEngine;
    markMappingsDirty();
    redrawWithFocus(engineSelect.id);
  });
  const checkbox = (id: string, key: TranslationKey, checked: boolean, disabled: boolean, onChange: (checked: boolean) => void) => {
    const input = createElement('input', { type: 'checkbox', id, checked, disabled });
    input.addEventListener('change', () => { onChange(input.checked); markMappingsDirty(); });
    return createElement('span', { class: 'map-remote-option' }, input, createElement('label', { for: id }, t(key)));
  };
  updatePreview();
  return createElement('li', { class: 'map-remote-row', 'data-mapping-id': mapping.id },
    createElement('div', { class: 'map-remote-main' },
      createElement('label', { class: 'switch switch-sm', title: t('mapRemote.enabled') }, enabledInput, createElement('span')),
      sourceInput, createElement('span', { class: 'proxy-route-arrow', 'aria-hidden': 'true' }, '→'), targetInput, engineSelect,
      createElement('button', {
        type: 'button', class: 'icon-button', title: t('mapRemote.remove'), 'aria-label': label('mapRemote.remove'),
        onclick: () => {
          draftMappings.splice(index, 1);
          markMappingsDirty();
          redrawWithFocus('map-remote-add');
        },
      }, createIcon('trash', { size: 14, tone: 'guard' }))),
    createElement('div', { class: 'map-remote-options' },
      checkbox(`map-remote-keep-host-${index}`, 'mapRemote.keepHost', !!mapping.keepHostHeader, mapping.engine !== 'dnr',
        (checked) => { if (checked) mapping.keepHostHeader = true; else delete mapping.keepHostHeader; }),
      checkbox(`map-remote-fix-cors-${index}`, 'mapRemote.fixCors', !!mapping.fixCors, mapping.engine === 'cdp',
        (checked) => { if (checked) mapping.fixCors = true; else delete mapping.fixCors; }),
      preview));
}

async function saveMappingsDraft(errorBox: HTMLElement): Promise<void> {
  const problems = getMapRemoteListProblems(draftMappings);
  if (problems.length) {
    errorBox.replaceChildren(...problems.map((problem) => createElement('li', {}, describeMapRemoteProblem(problem))));
    errorBox.classList.remove('hidden');
    errorBox.focus();
    return;
  }
  errorBox.replaceChildren();
  errorBox.classList.add('hidden');
  await saveMapRemotes(draftMappings.map((mapping) => ({ ...mapping, source: mapping.source.trim(), target: mapping.target.trim() })));
  isMappingsDirty = false;
  showToast(t('mapRemote.savedToast'));
  await loadDrafts({ proxy: false, mappings: true });
  redrawWithFocus('map-remote-save');
}

function renderMapRemoteCard(): HTMLElement {
  const errorBox = createElement('ul', { class: 'small status-error proxy-errors hidden', id: 'map-remote-errors', role: 'alert', tabindex: '-1' });
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'map-remote-title', id: 'map-remote-card' },
    createElement('h3', { id: 'map-remote-title', class: 'proxy-card-title' }, t('mapRemote.title')),
    createElement('p', { class: 'help' }, t('mapRemote.help')),
    createElement('ul', { class: 'help map-remote-engines' },
      createElement('li', {}, createElement('strong', {}, t('mapRemote.engineDnr')), ` — ${t('mapRemote.engineDnrHelp')}`),
      createElement('li', {}, createElement('strong', {}, t('mapRemote.engineCdp')), ` — ${t('mapRemote.engineCdpHelp')}`),
      createElement('li', {}, createElement('strong', {}, t('mapRemote.enginePage')), ` — ${t('mapRemote.enginePageHelp')}`)),
    draftMappings.length
      ? createElement('ul', { class: 'proxy-list', id: 'map-remote-list' }, ...draftMappings.map(renderMappingRow))
      : createElement('p', { class: 'help' }, t('mapRemote.empty')),
    errorBox,
    createElement('div', { class: 'row wrap' },
      createElement('button', {
        type: 'button', class: 'btn', id: 'map-remote-add',
        onclick: () => {
          draftMappings.push({ id: crypto.randomUUID(), enabled: true, source: '', target: '', engine: 'dnr', fixCors: false });
          markMappingsDirty();
          redrawWithFocus(`map-remote-source-${draftMappings.length - 1}`);
        },
      }, createIcon('plus', { size: 14 }), ` ${t('mapRemote.add')}`),
      createElement('button', { type: 'button', class: 'btn btn-primary', id: 'map-remote-save', onclick: () => void saveMappingsDraft(errorBox) },
        createIcon('check', { size: 14 }), ` ${t('mapRemote.save')}`),
      createElement('button', {
        type: 'button', class: 'btn', id: 'map-remote-discard',
        onclick: () => void loadDrafts({ proxy: false, mappings: true }).then(() => redrawWithFocus('map-remote-discard')),
      }, t('proxy.discard')),
      createElement('span', { class: `small status-warn ${isMappingsDirty ? '' : 'hidden'}`, id: 'map-remote-dirty' }, t('proxy.unsaved'))),
    createElement('p', { class: 'help' }, t('mapRemote.limitsNote')),
  );
}

// ───────────────────────────── exportar / importar ─────────────────────────────

async function exportProxySettings(includePasswords: boolean, trigger: HTMLElement): Promise<void> {
  if (includePasswords) {
    const isConfirmed = await runInDialogQueue(() => showConfirmDialog({
      title: t('proxy.exportSecretsTitle'), message: t('proxy.exportSecretsMessage'), confirmLabel: t('proxy.exportSecrets'), tone: 'danger',
    }));
    trigger.focus();
    if (!isConfirmed) return;
  }
  const [config, credentials, mappings] = await Promise.all([getProxyConfig(), getProxyCredentials(), getMapRemotes()]);
  const { mode: _mode, fixedProfileId: _fixed, ...portable } = config;
  const stamp = new Date().toISOString().slice(0, 10);
  downloadJsonFile({
    format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(),
    config: portable, mapRemotes: mappings,
    ...(includePasswords && Object.keys(credentials).length ? { credentials } : {}),
  }, `webhuttbr-proxy-${stamp}.json`);
  showToast(t('proxy.exportedToast'));
}

async function importProxySettings(file: File, trigger: HTMLElement): Promise<void> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    await runInDialogQueue(() => showAlertDialog({ title: t('proxy.importTitle'), message: t('proxy.importInvalid') }));
    trigger.focus();
    return;
  }
  const record = typeof data === 'object' && data !== null ? data as Record<string, unknown> : {};
  const parsed = record.format === EXPORT_FORMAT ? convertToProxyConfigImport(record) : undefined;
  if (!parsed) {
    await runInDialogQueue(() => showAlertDialog({ title: t('proxy.importTitle'), message: t('proxy.importInvalid') }));
    trigger.focus();
    return;
  }
  const mappingsImport = convertToMapRemotes(record.mapRemotes);
  const hasPasswords = Object.keys(parsed.credentials).length > 0;
  const isConfirmed = await runInDialogQueue(() => showConfirmDialog({
    title: t('proxy.importTitle'),
    message: t(hasPasswords ? 'proxy.importConfirmWithPasswords' : 'proxy.importConfirm', {
      profiles: parsed.config.profiles.length, routes: parsed.config.routes.length, mappings: mappingsImport.mappings.length,
    }),
    confirmLabel: t('proxy.importAction'), tone: 'primary',
  }));
  trigger.focus();
  if (!isConfirmed) return;
  await saveProxyCredentials(parsed.credentials);
  await saveProxyConfig(parsed.config);
  await saveMapRemotes(mappingsImport.mappings);
  await loadDrafts({ proxy: true, mappings: true });
  const skipped = parsed.skippedCount + mappingsImport.skippedCount;
  showToast(skipped ? t('proxy.importedSkippedToast', { count: skipped }) : t('proxy.importedToast'));
  redrawWithFocus('proxy-import');
}

function renderTransferCard(): HTMLElement {
  const fileInput = createElement('input', { type: 'file', accept: 'application/json,.json', class: 'hidden', id: 'proxy-import-file', 'aria-hidden': 'true', tabindex: '-1' });
  const importButton = createElement('button', { type: 'button', class: 'btn', id: 'proxy-import', onclick: () => fileInput.click() },
    createIcon('upload', { size: 14 }), ` ${t('proxy.import')}`);
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) void importProxySettings(file, importButton);
  });
  const exportButton = createElement('button', { type: 'button', class: 'btn', id: 'proxy-export' }, createIcon('download', { size: 14 }), ` ${t('proxy.export')}`);
  exportButton.addEventListener('click', () => void exportProxySettings(false, exportButton));
  const exportSecretsButton = createElement('button', { type: 'button', class: 'btn', id: 'proxy-export-secrets' }, t('proxy.exportSecrets'));
  exportSecretsButton.addEventListener('click', () => void exportProxySettings(true, exportSecretsButton));
  return createElement('section', { class: 'card proxy-card', 'aria-labelledby': 'proxy-transfer-title' },
    createElement('h3', { id: 'proxy-transfer-title', class: 'proxy-card-title' }, t('proxy.transferTitle')),
    createElement('p', { class: 'help' }, t('proxy.transferHelp')),
    createElement('div', { class: 'row wrap' }, exportButton, exportSecretsButton, importButton, fileInput));
}

// ───────────────────────────── tela ─────────────────────────────

let savedProfilesForMode: ProxyProfile[] = [];

/** Desenha a tela inteira a partir do rascunho. */
export function renderProxyView(): void {
  const container = getContainer();
  if (!container || !draft) return;
  container.replaceChildren(createElement('div', { class: 'proxy-view stack' },
    createElement('div', {},
      createElement('h2', {}, t('proxy.title')),
      createElement('p', { class: 'help' }, t('proxy.subtitle'))),
    renderControlWarning(),
    renderLastError(),
    renderModeCard(draft, savedProfilesForMode),
    renderProfilesCard(draft),
    renderRoutesCard(draft),
    renderSaveRow(),
    renderTestCard(draft),
    renderMapRemoteCard(),
    renderTransferCard(),
  ));
}

async function refreshProxyStatus(): Promise<void> {
  const [level, error, settings, saved] = await Promise.all([getProxyControlLevel(), getProxyLastError(), getSettings(), getProxyConfig()]);
  controlLevel = level;
  lastError = error;
  isExtensionEnabled = settings.enabled;
  savedProfilesForMode = saved.profiles;
  options.onActiveProxyChanged?.(isExtensionEnabled ? describeActiveProxy(saved) : undefined);
}

/** Recarrega do storage o que não está em edição e redesenha. */
export async function redrawProxyView(): Promise<void> {
  await refreshProxyStatus();
  await loadDrafts({ proxy: !isProxyDirty, mappings: !isMappingsDirty });
  redrawWithFocus();
}

async function turnProxyOff(): Promise<void> {
  await saveProxyMode('off', undefined);
}

function registerProxyCommands(): void {
  registerCommandProvider('proxy', async () => {
    const config = await getProxyConfig();
    return [
      { id: 'proxy.open', category: 'navigate', title: t('proxy.commandOpen'), icon: 'network', run: () => showPanelView('proxy') },
      ...(config.mode !== 'off'
        ? [{ id: 'proxy.turnOff', category: 'settings', title: t('proxy.commandTurnOff'), icon: 'network' as const, run: turnProxyOff }]
        : []),
    ];
  });
}

export function initProxyView(viewOptions: ProxyViewOptions): void {
  options = viewOptions;
  registerProxyCommands();
  void hasOptionalPermission('webRequestAuthProvider').then(() => redrawProxyView());
  chrome.storage.onChanged.addListener((changes, area) => {
    const isRelevant = (area === 'local' && (STORAGE_KEYS.proxyConfig in changes || STORAGE_KEYS.proxyCredentials in changes
      || STORAGE_KEYS.mapRemotes in changes || STORAGE_KEYS.settings in changes))
      || (area === 'session' && STORAGE_KEYS.proxyLastError in changes);
    if (isRelevant) void redrawProxyView();
  });
  chrome.proxy?.settings.onChange.addListener(() => void redrawProxyView());
  watchOptionalPermissionChanges(({ permission }) => {
    if (permission === 'webRequestAuthProvider') void redrawProxyView();
  });
}
