import { adapterRequest } from './package-assets.js';

type Row = [string, string[], string[], string];
const files: Row[] = [
  ['oxc-parser', ['0.153.0', '0.165.1'], ['src-js/wasm.js', 'src-js/bindings.js'], 'parser'],
  ['oxc-minify', ['0.165.1'], ['browser.js', 'index.js'], 'minify'],
  ['oxc-transform', ['0.165.1'], ['browser.js', 'index.js'], 'transform'],
  ['oxc-resolver', ['11.25.1'], ['browser.js', 'index.js'], 'resolver'],
  ['@napi-rs/image', ['1.17.1'], ['browser.js', 'index.js'], 'image'],
  ['@napi-rs/pinyin', ['1.8.0'], ['index.js'], 'pinyin'],
  ['@napi-rs/wasm-tools', ['1.1.2'], ['wasm-tools.browser.mjs', 'index.js'], 'walrus'],
];
export const napiRules = files.map(([name, versions, entries, binary]) => ({
  name,
  versions,
  entries,
  binary,
  needsNode: true,
  reason: 'Use the published N-API Wasm build on one Worker thread.',
}));

export function napiSource(binary: string, entry: string, file: string, code: string) {
  // Oxc ships the matching single-threaded binary alongside its JS package.
  // Retain the upstream AST decoder and the generated list of JS exports.
  if (entry === 'src-js/wasm.js') {
    return code.replaceAll('"@oxc-parser/binding-wasm32-wasip1"', '"./bindings.js"');
  }
  if (binary === 'parser' || binary === 'minify' || binary === 'transform') {
    if (entry === 'browser.js')
      return code.replace(/'@oxc-\w+\/binding-wasm32-wasip1'/, "'./index.js'");
    const start = code.search(/^const \{ [\w, ]+ \} = nativeBinding$/m);
    if (start === -1 || !code.includes('requireNative()')) return code;
    const wasm = (binary === 'parser' ? '../' : './') + binary + '.wasm32-wasip1.wasm';
    return (
      'import compiled from ' +
      JSON.stringify(wasm) +
      ';\n' +
      'import { binding } from ' +
      adapterRequest(file, 'napi.js') +
      ';\n' +
      'const __napiLoadedBindingTarget = "wasm32-wasip1";\n' +
      'const nativeBinding = binding(compiled, "wasip1");\n' +
      code.slice(start)
    );
  }
  const request = adapterRequest(file, 'portable/' + binary + '.js');
  if (entry === 'index.js')
    return code.includes('module.exports = nativeBinding')
      ? 'module.exports = require(' + request + ').default;'
      : code;
  return code.replaceAll(/'@[\w-]+\/[\w-]+-wasm32-wasi'/g, () => request);
}
