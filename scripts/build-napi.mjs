import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// These packages restrict their CPU to wasm32, so they cannot be runtime
// dependencies of the npm CLI. Ship only their Wasm and the matching notice.
// The JS glue targets browsers with Worker threads and is not executed here.
const bindings = [
  ['@napi-rs/image', 'image'],
  ['@napi-rs/pinyin', 'pinyin'],
  ['@napi-rs/wasm-tools', 'walrus'],
  ['oxc-resolver', 'resolver', '@oxc-resolver/binding-wasm32-wasi'],
];

function directory(id) {
  return dirname(fileURLToPath(import.meta.resolve(id)));
}

export async function buildNapi(outdir) {
  const notices = [];
  for (const [name, base, id = name + '-wasm32-wasi'] of bindings) {
    const path = directory(id);
    const native = directory(name);
    const { version } = JSON.parse(await readFile(join(native, 'package.json'), 'utf8'));
    const binary = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
    if (version !== binary.version || binary.name !== id || binary.license !== 'MIT')
      throw new Error('Review N-API Wasm artifact for ' + name);
    notices.push(id + ' ' + version + '\n\n' + (await readFile(join(native, 'LICENSE'), 'utf8')));
    const entry = await readFile(join(path, base + '.wasi-browser.js'), 'utf8');
    const fields = Array.from(
      entry.matchAll(/^export const (\w+) = __napiModule\.exports\.\1$/gm),
      (m) => m[1],
    );
    if (!fields.length) throw new Error('No binding exports found for ' + name);
    const file = base + '.wasm32-wasi.wasm';
    await copyFile(join(path, file), join(outdir, file));
    await writeFile(
      join(outdir, base + '.js'),
      [
        'import module from "./' + file + '";',
        'import { binding } from "../napi.js";',
        'const api = binding(module, "' + base + '");',
        'export const {' + fields.join(', ') + '} = api;',
        'export const __napiBindingTarget = "wasm32-wasi";',
        'export default api;',
        '',
      ].join('\n'),
    );
  }
  // The unknown-word model is shared by the two Jieba interfaces.
  const jieba = join(directory('nodejieba'), 'submodules/cppjieba');
  const model = gzipSync(await readFile(join(jieba, 'dict/hmm_model.utf8')));
  await writeFile(
    join(outdir, 'jieba-hmm.cjs'),
    'module.exports="' + model.toString('base64') + '";\n',
  );
  notices.push(
    'CppJieba HMM data (nodejieba 3.5.8)\n\n' + (await readFile(join(jieba, 'LICENSE'), 'utf8')),
  );
  await writeFile(join(outdir, 'NAPI-NOTICES.txt'), notices.join('\n'));
}
