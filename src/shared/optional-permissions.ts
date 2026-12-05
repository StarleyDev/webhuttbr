/**
 * Permissões opcionais (`optional_permissions` do manifest), pedidas só quando a pessoa usa o recurso:
 * - `offscreen`: documento offscreen que embute a sandbox do "Código JS" das regras;
 * - `userScripts`: injeções JS (chrome.userScripts);
 * - `cookies`: personas (ler e gravar os cookies do site, inclusive HttpOnly, com chrome.cookies);
 * - `webRequestAuthProvider` (junto com `webRequest`): responder ao pedido de senha dos perfis de
 *   proxy HTTP/HTTPS com as credenciais salvas (chrome.webRequest.onAuthRequired).
 * - `alarms`: "ligar por X minutos" desliga no prazo mesmo com o service worker dormindo (sem pergunta);
 * - `notifications`: notificação do sistema quando uma asserção falha ou um tempo acaba.
 * Assim uma atualização pela loja não desativa a extensão esperando a pessoa aceitar permissão nova.
 *
 * Cada contexto (service worker, painel) guarda o estado em cache e o atualiza com
 * chrome.permissions.onAdded/onRemoved (concedida ou revogada no painel, nas Configurações ou
 * em chrome://extensions).
 */
import type { Rule } from './types';

export type OptionalPermission = 'offscreen' | 'userScripts' | 'cookies' | 'webRequestAuthProvider' | 'alarms' | 'notifications';

/** Na ordem em que aparecem nas Configurações. */
export const OPTIONAL_PERMISSIONS: readonly OptionalPermission[] = ['offscreen', 'userScripts', 'cookies', 'webRequestAuthProvider', 'alarms', 'notifications'];

/** Permissões do navegador pedidas juntas (o onAuthRequired bloqueante precisa das duas). */
function getBrowserPermissions(permission: OptionalPermission): string[] {
  return permission === 'webRequestAuthProvider' ? ['webRequest', 'webRequestAuthProvider'] : [permission];
}

export interface OptionalPermissionChange {
  permission: OptionalPermission;
  isGranted: boolean;
}

const grantedCache = new Map<OptionalPermission, boolean>();
const changeListeners = new Set<(change: OptionalPermissionChange) => void>();
let isWatchingPermissionEvents = false;

function isOptionalPermission(value: string): value is OptionalPermission {
  return (OPTIONAL_PERMISSIONS as readonly string[]).includes(value);
}

/**
 * Grava no cache e avisa os ouvintes quando o estado muda. A leitura inicial (`isInitialRead`)
 * só preenche o cache: não é mudança.
 */
function setCachedPermission(permission: OptionalPermission, isGranted: boolean, isInitialRead = false): void {
  if (grantedCache.get(permission) === isGranted) return;
  grantedCache.set(permission, isGranted);
  if (isInitialRead) return;
  for (const listener of changeListeners) {
    try {
      listener({ permission, isGranted });
    } catch (error) {
      console.warn('[WebHuttBr] permissões:', error);
    }
  }
}

function setCachedPermissions(permissions: chrome.permissions.Permissions, isGranted: boolean): void {
  for (const permission of permissions.permissions ?? []) {
    if (isOptionalPermission(permission)) setCachedPermission(permission, isGranted);
  }
}

function watchPermissionEvents(): void {
  if (isWatchingPermissionEvents || typeof chrome === 'undefined' || !chrome.permissions?.onAdded) return;
  isWatchingPermissionEvents = true;
  chrome.permissions.onAdded.addListener((permissions) => setCachedPermissions(permissions, true));
  chrome.permissions.onRemoved.addListener((permissions) => setCachedPermissions(permissions, false));
}

/** A permissão está concedida? Lê do cache; na primeira vez, pergunta ao navegador. */
export async function hasOptionalPermission(permission: OptionalPermission): Promise<boolean> {
  watchPermissionEvents();
  const cached = grantedCache.get(permission);
  if (cached !== undefined) return cached;
  try {
    const isGranted = await chrome.permissions.contains({ permissions: getBrowserPermissions(permission) });
    // Um evento pode ter chegado durante a leitura: ele vale mais.
    if (!grantedCache.has(permission)) setCachedPermission(permission, isGranted, true);
    return grantedCache.get(permission) ?? isGranted;
  } catch {
    return false;
  }
}

/** Estado de todas as opcionais (Configurações e o carregamento do painel, que deixa o cache pronto). */
export async function getOptionalPermissionStates(): Promise<Record<OptionalPermission, boolean>> {
  const states = await Promise.all(OPTIONAL_PERMISSIONS.map(async (permission) => [permission, await hasOptionalPermission(permission)] as const));
  return Object.fromEntries(states) as Record<OptionalPermission, boolean>;
}

/**
 * Estado já em cache, para quem desenha sem esperar (editor). undefined = ainda não foi lido
 * (o painel lê todas ao abrir com `getOptionalPermissionStates`).
 */
export function getCachedOptionalPermission(permission: OptionalPermission): boolean | undefined {
  return grantedCache.get(permission);
}

/**
 * Pede a permissão ao navegador. Precisa de gesto do usuário: chame direto no clique, antes de
 * qualquer `await`. Resolve false se a pessoa recusar (pode pedir de novo pelo mesmo botão).
 */
export function requestOptionalPermission(permission: OptionalPermission): Promise<boolean> {
  watchPermissionEvents();
  let request: Promise<boolean>;
  try {
    request = chrome.permissions.request({ permissions: getBrowserPermissions(permission) });
  } catch {
    return Promise.resolve(false);
  }
  return request.then((isGranted) => {
    if (isGranted) setCachedPermission(permission, true);
    return isGranted;
  }, () => false);
}

/** Revoga a permissão (Configurações). Resolve false se o navegador não deixar. */
export async function removeOptionalPermission(permission: OptionalPermission): Promise<boolean> {
  watchPermissionEvents();
  try {
    const isRemoved = await chrome.permissions.remove({ permissions: getBrowserPermissions(permission) });
    if (isRemoved) setCachedPermission(permission, false);
    return isRemoved;
  } catch {
    return false;
  }
}

/** Chama `listener` quando uma permissão opcional é concedida ou revogada (neste contexto ou fora). */
export function watchOptionalPermissionChanges(listener: (change: OptionalPermissionChange) => void): () => void {
  watchPermissionEvents();
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** A regra usa "Código JS" (no body da resposta ou num passo da sequência)? Precisa da permissão `offscreen`. */
export function isRuleUsingScript(rule: Pick<Rule, 'response' | 'sequence'>): boolean {
  return rule.response.body.type === 'script' || !!rule.sequence?.steps.some((step) => step.body.type === 'script');
}

/** Só para os testes: zera o cache e os ouvintes. */
export function resetOptionalPermissionsForTests(): void {
  grantedCache.clear();
  changeListeners.clear();
  isWatchingPermissionEvents = false;
}
