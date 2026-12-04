/**
 * Árvore de um JSON de amostra (a resposta do "Enviar"): clicar num campo devolve o caminho
 * (`data.items[0].price`) e o valor atual em JSON, para virar uma operação "Definir".
 */
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';

/** Mais que isso a árvore fica lenta e ilegível; o resto aparece como "…". */
const MAX_NODES = 400;
const MAX_PREVIEW_LENGTH = 60;

export interface PickedJsonField {
  path: string;
  /** Valor atual em JSON (`123`, `"texto"`, `{…}`). */
  value: string;
}

function appendPathSegment(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  if (/^[A-Za-z_][\w-]*$/.test(key)) return path ? `${path}.${key}` : key;
  return `${path}["${key}"]`;
}

function describeValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).length}}`;
  const text = JSON.stringify(value);
  return text.length > MAX_PREVIEW_LENGTH ? `${text.slice(0, MAX_PREVIEW_LENGTH)}…` : text;
}

export function renderJsonPathPicker(json: unknown, onPick: (field: PickedJsonField) => void): HTMLElement {
  let nodeCount = 0;

  const renderPickButton = (path: string, value: unknown, label: string) =>
    createElement('button', {
      type: 'button', class: 'json-pick mono', title: t('jsonPicker.pickTitle', { path }),
      onclick: (e: Event) => {
        // Dentro do <summary>, o clique também abriria/fecharia o nó.
        e.preventDefault();
        e.stopPropagation();
        onPick({ path, value: JSON.stringify(value) });
      },
    }, label);

  const renderNode = (key: string | number, value: unknown, path: string): HTMLElement => {
    nodeCount++;
    const label = `${typeof key === 'number' ? `[${key}]` : key}: ${describeValue(value)}`;
    if (value === null || typeof value !== 'object') {
      return createElement('div', { class: 'json-node' }, renderPickButton(path, value, label));
    }
    const details = createElement('details', { class: 'json-node' },
      createElement('summary', {}, renderPickButton(path, value, label)));
    // Os filhos só são montados ao abrir: JSON grande não trava o editor.
    details.addEventListener('toggle', () => {
      if (!details.open || details.dataset.rendered) return;
      details.dataset.rendered = 'true';
      details.append(...renderChildren(value, path));
    }, { once: false });
    return details;
  };

  const renderChildren = (value: object, path: string): HTMLElement[] => {
    const entries: Array<[string | number, unknown]> = Array.isArray(value)
      ? value.map((item, index) => [index, item])
      : Object.entries(value);
    const children: HTMLElement[] = [];
    for (const [key, child] of entries) {
      if (nodeCount >= MAX_NODES) {
        children.push(createElement('div', { class: 'json-node muted small' }, t('jsonPicker.tooMany')));
        break;
      }
      children.push(renderNode(key, child, appendPathSegment(path, key)));
    }
    return children;
  };

  const root = createElement('div', { class: 'json-tree' });
  if (json !== null && typeof json === 'object') root.append(...renderChildren(json, ''));
  else root.append(renderPickButton('$', json, `$: ${describeValue(json)}`));
  return root;
}
