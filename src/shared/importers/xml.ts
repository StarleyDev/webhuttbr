/**
 * Leitor de XML mínimo para os arquivos do Charles: elementos, atributos, texto, CDATA,
 * comentários e instruções de processamento. Sem DOMParser para funcionar igual no painel, no
 * service worker e nos testes (Node). Não valida o documento: o que não entende, ignora.
 */

export interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  /** Texto direto do elemento (sem o dos filhos), já com as entidades trocadas. */
  text: string;
}

export class XmlParseError extends Error {}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function parseAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of text.matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    attributes[match[1]] = decodeEntities(match[3] ?? match[4] ?? '');
  }
  return attributes;
}

/** Elemento raiz do documento. Lança XmlParseError se não houver nenhum elemento. */
export function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: '#document', attributes: {}, children: [], text: '' };
  const stack: XmlElement[] = [root];
  let index = 0;
  while (index < source.length) {
    const next = source.indexOf('<', index);
    const current = stack[stack.length - 1];
    if (next < 0) {
      current.text += decodeEntities(source.slice(index));
      break;
    }
    if (next > index) current.text += decodeEntities(source.slice(index, next));
    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next);
      index = end < 0 ? source.length : end + 3;
    } else if (source.startsWith('<![CDATA[', next)) {
      const end = source.indexOf(']]>', next);
      current.text += source.slice(next + 9, end < 0 ? source.length : end);
      index = end < 0 ? source.length : end + 3;
    } else if (source.startsWith('<?', next) || source.startsWith('<!', next)) {
      const end = source.indexOf('>', next);
      index = end < 0 ? source.length : end + 1;
    } else if (source.startsWith('</', next)) {
      const end = source.indexOf('>', next);
      const name = source.slice(next + 2, end < 0 ? source.length : end).trim();
      // Fecha até o elemento com esse nome (tolera fechamento faltando).
      const position = stack.map((element) => element.name).lastIndexOf(name);
      if (position > 0) stack.length = position;
      index = end < 0 ? source.length : end + 1;
    } else {
      const end = source.indexOf('>', next);
      if (end < 0) throw new XmlParseError('unterminated tag');
      let inner = source.slice(next + 1, end);
      const isSelfClosing = inner.endsWith('/');
      if (isSelfClosing) inner = inner.slice(0, -1);
      const nameMatch = /^[^\s/>]+/.exec(inner);
      if (!nameMatch) throw new XmlParseError('invalid tag');
      const element: XmlElement = { name: nameMatch[0], attributes: parseAttributes(inner.slice(nameMatch[0].length)), children: [], text: '' };
      current.children.push(element);
      if (!isSelfClosing) stack.push(element);
      index = end + 1;
    }
  }
  const documentElement = root.children[0];
  if (!documentElement) throw new XmlParseError('no root element');
  return documentElement;
}

/** Primeiro filho com o nome. */
export function getXmlChild(element: XmlElement | undefined, name: string): XmlElement | undefined {
  return element?.children.find((child) => child.name === name);
}

/** Texto (aparado) do primeiro filho com o nome; '' se não existir. */
export function getXmlChildText(element: XmlElement | undefined, name: string): string {
  return getXmlChild(element, name)?.text.trim() ?? '';
}

/** Todos os descendentes com o nome, em ordem de documento. */
export function findXmlDescendants(element: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement) => {
    for (const child of node.children) {
      if (child.name === name) found.push(child);
      visit(child);
    }
  };
  visit(element);
  return found;
}
