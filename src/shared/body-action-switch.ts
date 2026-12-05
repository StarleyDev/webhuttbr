/**
 * Troca do tipo de ação de body no editor (manter / substituir / campos JSON / regex / código JS) sem perder
 * o que o usuário já digitou em cada tipo.
 */
import type { BodyAction } from './types';

type BodyActionsByType = Partial<{ [K in BodyAction['type']]: Extract<BodyAction, { type: K }> }>;

/**
 * Última versão de cada tipo de ação já editada neste body. A memória acompanha a ação ativa:
 * ao trocar de tipo, ela passa para a ação nova, então ir e voltar entre as abas não perde nada.
 * Fica só em memória (WeakMap): não vai para o storage nem para a exportação.
 */
const actionsByTypeByAction = new WeakMap<BodyAction, BodyActionsByType>();

export function createDefaultBodyAction(type: BodyAction['type']): BodyAction {
  switch (type) {
    case 'none':
      return { type: 'none' };
    case 'replace':
      return { type: 'replace', content: '' };
    case 'jsonPatch':
      return { type: 'jsonPatch', operations: [{ op: 'set', path: '', value: '' }] };
    case 'regex':
      return { type: 'regex', pattern: '', flags: 'g', replacement: '' };
    case 'script':
      return { type: 'script', code: '' };
    case 'file':
      return { type: 'file', name: '', mimeType: '', dataBase64: '' };
    case 'graphqlSchema':
      return { type: 'graphqlSchema', schemaId: '' };
  }
}

/** Ação do tipo escolhido: a que o usuário já tinha editado nesse tipo ou uma nova. */
export function switchBodyActionType(type: BodyAction['type'], current: BodyAction): BodyAction {
  if (type === current.type) return current;
  const actionsByType = actionsByTypeByAction.get(current) ?? {};
  (actionsByType as Record<string, BodyAction>)[current.type] = current;
  const next = actionsByType[type] ?? createDefaultBodyAction(type);
  actionsByTypeByAction.delete(current);
  actionsByTypeByAction.set(next, actionsByType);
  return next;
}
