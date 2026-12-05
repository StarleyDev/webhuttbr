/**
 * Passos do usuário tirados da gravação de sessão (eventos do rrweb): páginas abertas, cliques e
 * campos preenchidos, em texto legível ("Clicou em botão "Salvar""). Usado no relatório de bug.
 * Só contas puras sobre os eventos gravados; nada de chrome.* nem DOM.
 */
import { t } from './i18n';
import type { SessionDomEvent } from './session-recording';

/** Números do rrweb (EventType, IncrementalSource, MouseInteractions, NodeType). */
const RRWEB_FULL_SNAPSHOT = 2;
const RRWEB_INCREMENTAL_SNAPSHOT = 3;
const RRWEB_META = 4;
const RRWEB_SOURCE_MUTATION = 0;
const RRWEB_SOURCE_MOUSE_INTERACTION = 2;
const RRWEB_SOURCE_INPUT = 5;
const RRWEB_MOUSE_CLICK = 2;
const RRWEB_MOUSE_DOUBLE_CLICK = 4;
const RRWEB_NODE_ELEMENT = 2;
const RRWEB_NODE_TEXT = 3;

/** Ações demais viram ruído: o relatório fica com as primeiras. */
export const SESSION_ACTIONS_LIMIT = 40;
const LABEL_MAX_LENGTH = 60;

export interface SessionUserAction {
  at: number;
  kind: 'navigate' | 'click' | 'input';
  text: string;
}

interface SerializedNode {
  id: number;
  type: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SerializedNode[];
  textContent?: string;
}

interface NodeInfo {
  tagName: string;
  attributes: Record<string, unknown>;
  text: string;
}

function getShortText(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > LABEL_MAX_LENGTH ? `${clean.slice(0, LABEL_MAX_LENGTH - 1)}…` : clean;
}

/** Texto visível do nó (soma dos textos dos filhos, curto). */
function getSerializedNodeText(node: SerializedNode): string {
  if (node.type === RRWEB_NODE_TEXT) return node.textContent ?? '';
  if (node.tagName === 'script' || node.tagName === 'style') return '';
  let text = '';
  for (const child of node.childNodes ?? []) {
    text += ` ${getSerializedNodeText(child)}`;
    if (text.length > LABEL_MAX_LENGTH * 2) break;
  }
  return text;
}

function addSerializedNodes(node: SerializedNode, nodes: Map<number, NodeInfo>): void {
  if (node.type === RRWEB_NODE_ELEMENT && node.tagName) {
    nodes.set(node.id, { tagName: node.tagName.toLowerCase(), attributes: node.attributes ?? {}, text: getSerializedNodeText(node) });
  }
  for (const child of node.childNodes ?? []) addSerializedNodes(child, nodes);
}

function getAttributeText(info: NodeInfo, name: string): string {
  const value = info.attributes[name];
  return typeof value === 'string' ? value : '';
}

/** Como o elemento aparece no passo: `botão "Salvar"`, `campo "E-mail"`, `link "Entrar"`. */
export function describeSessionElement(info: NodeInfo | undefined): string {
  if (!info) return t('bugReport.actionUnknownElement');
  const label = getShortText(
    getAttributeText(info, 'aria-label') || info.text || getAttributeText(info, 'placeholder') || getAttributeText(info, 'title')
    || getAttributeText(info, 'alt') || getAttributeText(info, 'name') || getAttributeText(info, 'value')
    || (getAttributeText(info, 'id') ? `#${getAttributeText(info, 'id')}` : ''),
  );
  const type = getAttributeText(info, 'type');
  let kind: string;
  if (info.tagName === 'button' || (info.tagName === 'input' && ['button', 'submit', 'reset'].includes(type))) kind = t('bugReport.elementButton');
  else if (info.tagName === 'a') kind = t('bugReport.elementLink');
  else if (['input', 'textarea', 'select'].includes(info.tagName)) kind = t('bugReport.elementField');
  else kind = `<${info.tagName}>`;
  return label ? `${kind} "${label}"` : kind;
}

/** O valor digitado vai junto só quando o rrweb não mascarou (asteriscos = senha ou Máscara LGPD). */
function getTypedValue(text: unknown): string {
  if (typeof text !== 'string' || text === '' || /^\*+$/.test(text)) return '';
  return getShortText(text);
}

/**
 * Passos na ordem: página aberta (meta do rrweb), cliques e campos preenchidos. Digitação seguida
 * no mesmo campo vira um passo só (com o último valor).
 */
export function getSessionUserActions(dom: SessionDomEvent[], limit = SESSION_ACTIONS_LIMIT): SessionUserAction[] {
  const nodes = new Map<number, NodeInfo>();
  const actions: SessionUserAction[] = [];
  let lastInputNodeId: number | undefined;
  let lastHref: string | undefined;
  const events = [...dom].sort((a, b) => a.timestamp - b.timestamp);

  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === RRWEB_META && typeof data.href === 'string') {
      if (data.href !== lastHref) actions.push({ at: event.timestamp, kind: 'navigate', text: t('bugReport.actionOpen', { url: data.href }) });
      lastHref = data.href;
      lastInputNodeId = undefined;
    } else if (event.type === RRWEB_FULL_SNAPSHOT && data.node) {
      nodes.clear();
      addSerializedNodes(data.node as SerializedNode, nodes);
    } else if (event.type === RRWEB_INCREMENTAL_SNAPSHOT) {
      if (data.source === RRWEB_SOURCE_MUTATION && Array.isArray(data.adds)) {
        for (const add of data.adds as Array<{ node?: SerializedNode }>) if (add.node) addSerializedNodes(add.node, nodes);
      } else if (data.source === RRWEB_SOURCE_MOUSE_INTERACTION && (data.type === RRWEB_MOUSE_CLICK || data.type === RRWEB_MOUSE_DOUBLE_CLICK)) {
        const element = describeSessionElement(nodes.get(data.id as number));
        const key = data.type === RRWEB_MOUSE_DOUBLE_CLICK ? 'bugReport.actionDoubleClick' : 'bugReport.actionClick';
        actions.push({ at: event.timestamp, kind: 'click', text: t(key, { element }) });
        lastInputNodeId = undefined;
      } else if (data.source === RRWEB_SOURCE_INPUT) {
        const nodeId = data.id as number;
        const info = nodes.get(nodeId);
        const element = describeSessionElement(info);
        const isCheckbox = typeof data.isChecked === 'boolean' && ['checkbox', 'radio'].includes(info ? getAttributeText(info, 'type') : '');
        const value = getTypedValue(data.text);
        const text = isCheckbox
          ? t(data.isChecked ? 'bugReport.actionCheck' : 'bugReport.actionUncheck', { element })
          : value ? t('bugReport.actionTypeValue', { element, value }) : t('bugReport.actionType', { element });
        const previous = actions[actions.length - 1];
        // Cada tecla gera um evento: digitação seguida no mesmo campo é um passo só.
        if (!isCheckbox && lastInputNodeId === nodeId && previous?.kind === 'input') previous.text = text;
        else actions.push({ at: event.timestamp, kind: 'input', text });
        lastInputNodeId = nodeId;
      }
    }
  }
  return actions.slice(0, limit);
}
