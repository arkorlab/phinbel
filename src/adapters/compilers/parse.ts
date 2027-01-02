// Vite imports this chunk even when only transforming a file. Initializing
// both the parser and transformer would allocate two 64 MiB Wasm memories.
// Keep rolldown/parseAst independent of the other Oxc bindings.
type Parser = typeof import('oxc-parser');
const parser = () => require('oxc-parser') as Parser;

export const parseSync: Parser['parseSync'] = (...args) => parser().parseSync(...args);
export const parse: Parser['parse'] = (...args) => parser().parse(...args);
