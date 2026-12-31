import {
  DOMParser,
  XMLSerializer,
  type Attr,
  type Document as DomDocument,
  type Element as DomElement,
  type Node as DomNode,
} from '@xmldom/xmldom';
import { useNamespaces } from 'xpath';

type Namespaces = string | Record<string, string>;
type Options = { noblanks?: boolean; blanks?: boolean; nonet?: boolean; encoding?: string };

const serializer = new XMLSerializer();
const names: Record<number, string> = {
  1: 'element',
  2: 'attribute',
  3: 'text',
  4: 'cdata',
  7: 'pi',
  8: 'comment',
  9: 'document',
};

// Wrap the DOM only as nodes are visited. An XPath lookup and a child()
// traversal of the same document must see the same mutable element.
class XmlNode {
  constructor(
    protected owner: Document,
    protected item: DomNode,
  ) {}
  doc() {
    return this.owner;
  }
  type() {
    return names[this.item.nodeType];
  }
  name() {
    return this.item.localName ?? this.item.nodeName;
  }
  line() {
    return this.item.lineNumber ?? 0;
  }
  parent() {
    const parent =
      this.item.nodeType === 2 ? (this.item as Attr).ownerElement : this.item.parentNode;
    return this.owner.wrap(parent);
  }
  prevSibling() {
    return this.owner.wrap(this.item.previousSibling);
  }
  nextSibling() {
    return this.owner.wrap(this.item.nextSibling);
  }
  text(value?: string) {
    if (value === undefined) return this.item.textContent ?? '';
    this.item.textContent = value;
    return this;
  }
  remove() {
    if (this.item.nodeType === 2) {
      const attr = this.item as Attr;
      attr.ownerElement?.removeAttributeNode(attr);
    } else this.item.parentNode?.removeChild(this.item);
    return this;
  }
  toString() {
    return serializer.serializeToString(this.item);
  }
}

class Attribute extends XmlNode {
  value(value?: string) {
    const attr = this.item as Attr;
    if (value === undefined) return attr.value;
    attr.value = attr.nodeValue = value;
    return this;
  }
  node() {
    return this.parent();
  }
}

export class Element extends XmlNode {
  constructor(
    owner: Document,
    private element: DomElement,
  ) {
    super(owner, element);
  }
  child(index: number) {
    return this.owner.wrap(this.element.childNodes.item(index));
  }
  childNodes() {
    return Array.from(this.element.childNodes, (child) => this.owner.wrap(child));
  }
  attrs() {
    return Array.from(this.element.attributes)
      .filter((a) => a.namespaceURI !== 'http://www.w3.org/2000/xmlns/')
      .map((a) => this.owner.wrap(a));
  }
  attr(key: string | Record<string, string>, value?: string) {
    if (typeof key === 'string') {
      if (value === undefined) return this.owner.wrap(this.element.getAttributeNode(key));
      this.element.setAttribute(key, value);
    } else for (const [k, v] of Object.entries(key)) this.element.setAttribute(k, v);
    return this;
  }
  node(name: string, value?: string) {
    const child = this.element.ownerDocument!.createElement(name);
    if (value != null) child.textContent = value;
    this.element.appendChild(child);
    return this.owner.wrap(child);
  }
  find(expression: string, namespaces: Namespaces = {}) {
    const select = useNamespaces(
      typeof namespaces === 'string' ? { xmlns: namespaces } : namespaces,
    );
    // xpath's types refer to the browser DOM. xmldom supplies its XML subset.
    const result = select(expression, this.element as unknown as Node);
    return Array.isArray(result)
      ? result.map((n) => this.owner.wrap(n as unknown as DomNode))
      : result;
  }
  get(expression: string, namespaces?: Namespaces) {
    const found = this.find(expression, namespaces);
    return Array.isArray(found) ? found[0] : found;
  }
}

export class Document {
  static fromXml = parseXml;
  static fromXmlString = parseXml;
  readonly errors: SyntaxError[] = [];
  #nodes = new WeakMap<DomNode, XmlNode>();
  constructor(private dom: DomDocument) {}
  wrap(node: DomNode | null): XmlNode | Document | null {
    if (!node) return null;
    if (node === this.dom) return this;
    let wrapper = this.#nodes.get(node);
    if (!wrapper) {
      wrapper =
        node.nodeType === 1
          ? new Element(this, node as DomElement)
          : node.nodeType === 2
            ? new Attribute(this, node)
            : new XmlNode(this, node);
      this.#nodes.set(node, wrapper);
    }
    return wrapper;
  }
  type() {
    return 'document';
  }
  encoding() {
    return 'UTF-8';
  }
  root() {
    return this.wrap(this.dom.documentElement) as Element;
  }
  child(index: number) {
    return this.root().child(index);
  }
  childNodes() {
    return this.root().childNodes();
  }
  get(expression: string, namespaces?: Namespaces) {
    return this.root().get(expression, namespaces);
  }
  find(expression: string, namespaces?: Namespaces) {
    return this.root().find(expression, namespaces);
  }
  toString(formatted = false) {
    if (formatted) throw new Error('XML pretty printing requires libxml2');
    return serializer.serializeToString(this.dom);
  }
}

export const version = '0.37.0';

export function parseXml(data: string | Uint8Array, options: Options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('Expected XML parser options');
  for (const key of Object.keys(options))
    if (!['noblanks', 'blanks', 'nonet', 'encoding'].includes(key))
      throw new Error('Unsupported XML parser option: ' + key);
  if (options.encoding && !/^utf-?8$/i.test(options.encoding))
    throw new Error('Only UTF-8 XML documents are supported');
  const source =
    typeof data === 'string' ? data : new TextDecoder('utf-8', { fatal: true }).decode(data);
  // No external resources, entity declarations or implicit network access.
  if (/<!DOCTYPE\s/i.test(source)) throw new Error('XML document types are unsupported');
  const dom = new DOMParser({
    onError(level, message) {
      if (level !== 'warning') throw new SyntaxError(message);
    },
  }).parseFromString(source, 'application/xml');
  if (!dom.documentElement) throw new SyntaxError('Document has no root element');
  if (options.noblanks || options.blanks === false) {
    const pending: DomNode[] = [dom.documentElement];
    while (pending.length) {
      const item = pending.pop()!;
      for (const child of Array.from(item.childNodes)) {
        if (child.nodeType === 3 && !/\S/.test(child.nodeValue ?? '')) item.removeChild(child);
        else if (child.nodeType === 1) pending.push(child);
      }
    }
  }
  return new Document(dom);
}

export const parseXmlString = parseXml;
