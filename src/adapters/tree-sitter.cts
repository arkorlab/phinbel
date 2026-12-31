import type { Language } from 'web-tree-sitter';

const tree: typeof import('web-tree-sitter') = require('./portable/tree.js');
type Grammar = { language: WebAssembly.Module };
const languages = new WeakMap<WebAssembly.Module, Language>();

function load(binding: Grammar | Language) {
  if (binding instanceof tree.Language) return binding;
  const wasm = binding.language;
  if (!(wasm instanceof WebAssembly.Module))
    throw new TypeError('Expected a linked Tree-sitter grammar');
  let result = languages.get(wasm);
  if (!result) {
    result = tree.Language.loadSync(wasm);
    languages.set(wasm, result);
  }
  return result;
}

class Parser extends tree.Parser {
  static Query = class Query extends tree.Query {
    constructor(lang: Grammar | Language, query: string) {
      super(load(lang), query);
    }
  };
  static Tree = tree.Tree;
  static TreeCursor = tree.TreeCursor;
  static SyntaxNode = tree.Node;
  static LookaheadIterator = tree.LookaheadIterator;

  #binding: Grammar | Language | null = null;
  constructor() {
    // The private build uses new WebAssembly.Instance for both modules.
    tree.Parser.init();
    super();
  }
  getLanguage() {
    return this.#binding;
  }
  override setLanguage(language: Grammar | Language | null) {
    super.setLanguage(language && load(language));
    this.#binding = language;
    return this;
  }
}
export = Parser;
