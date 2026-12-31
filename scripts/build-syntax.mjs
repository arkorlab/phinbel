import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { rewriteSource } from '../dist/source-rules.js';

function change(code, match, replacement) {
  const result = code.replace(match, () => replacement);
  if (code === result) throw new Error('Review tree-sitter binding: ' + match);
  return result;
}

// The native Parser API is synchronous. Make a private build of the web
// binding that takes *only* compiled modules. There is no fallback download
// or async instantiation hook in this copy. Public web-tree-sitter keeps
// its normal asynchronous initialization options.
function synchronousTreeSitter(source, destination) {
  let code = rewriteSource(
    'web-tree-sitter',
    '0.27.3',
    'web-tree-sitter.js',
    resolve(destination),
    source,
  );
  if (
    !code.includes('var ENVIRONMENT_IS_NODE = false;') ||
    !code.includes('phinbelCallback(func2,sig)')
  )
    throw new Error('Review tree-sitter runtime');
  code = change(code, 'async function Module2(', 'function Module2(');
  code = change(
    code,
    /if \(ENVIRONMENT_IS_NODE\) \{\s*const \{ createRequire \} = await import\("module"\);[^}]+\}/,
    '',
  );
  code = change(code, 'async function createWasm()', 'function createWasm()');
  code = change(
    code,
    /var info2 = getWasmImports\(\);[\s\S]*?return exports;\s*}/,
    'var info2=getWasmImports(); return receiveInstance(new WebAssembly.Instance(phinbelWasm,info2),phinbelWasm); }',
  );
  code = change(code, 'wasmExports = await createWasm();', 'wasmExports = createWasm();');
  code = change(
    code,
    /async function initializeBinding\(moduleOptions\) \{[\s\S]*?\n}/,
    'function initializeBinding(){return Module3 ??= web_tree_sitter_default();}',
  );
  code = change(
    code,
    /static async init\(moduleOptions\) \{\s*setModule\(await initializeBinding\(moduleOptions\)\);/,
    'static init(){if(checkModule())return;setModule(initializeBinding());',
  );
  return code.replace('//# sourceMappingURL=web-tree-sitter.js.map', '');
}

export async function buildSyntax(outdir) {
  const notices = [];
  const installed = async (name, version, files, license = 'LICENSE') => {
    const root = join('node_modules', name);
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== name || pkg.version !== version) throw new Error('Review ' + name);
    notices.push(
      name + ' ' + version + '\n',
      await readFile(license === 'LICENSE' ? join(root, license) : license, 'utf8'),
    );
    for (const file of files) await copyFile(join(root, file), join(outdir, file));
    return (file) => readFile(join(root, file), 'utf8');
  };
  const tree = await installed('web-tree-sitter', '0.27.3', ['web-tree-sitter.wasm']);
  const target = join(outdir, 'tree.js');
  await writeFile(target, synchronousTreeSitter(await tree('web-tree-sitter.js'), target));
  const ast = await installed(
    '@ast-grep/wasm',
    '0.51.4',
    ['wasm_bg.wasm'],
    'scripts/licenses/ast-grep.txt',
  );
  await installed('tree-sitter-javascript', '0.25.0', ['tree-sitter-javascript.wasm']);
  await installed('tree-sitter-typescript', '0.23.2', [
    'tree-sitter-tsx.wasm',
    'tree-sitter-typescript.wasm',
  ]);
  await installed('tree-sitter-css', '0.25.0', ['tree-sitter-css.wasm']);
  await installed('tree-sitter-html', '0.23.2', ['tree-sitter-html.wasm']);

  let glue = change(
    await ast('wasm_bg.js'),
    "from 'web-tree-sitter';",
    "from './tree.js';\nimport {grammars} from '../grammars.js';",
  );
  glue = change(glue, 'const ret = Parser.init();', 'const ret = Promise.resolve(Parser.init());');
  glue = change(
    glue,
    'Language.load(getStringFromWasm0(arg0, arg1))',
    'Promise.resolve(Language.loadSync(grammars[getStringFromWasm0(arg0, arg1)]))',
  );
  await writeFile(join(outdir, 'wasm_bg.js'), glue);

  let entry = change(
    await ast('wasm.js'),
    'import * as wasm from "./wasm_bg.wasm";',
    'import binary from "./wasm_bg.wasm";\nimport * as glue from "./wasm_bg.js";\n' +
      'const wasm = new WebAssembly.Instance(binary, {"./wasm_bg.js":glue}).exports;',
  );
  await writeFile(join(outdir, 'ast.js'), entry);
  await writeFile(join(outdir, 'SYNTAX-LICENSES.txt'), notices.join('\n'));
}
