import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import type { PluginBuild } from 'esbuild';

import { parseSource } from './source-analysis.js';

// A data URL keeps the source transform independent of the output directory.
// Only handle the tagged assets we emit. Neither part reads a path from source.
const prefix = 'data:application/wasm;name=phinbel.wasm;base64,';

export function workerWasm(build: PluginBuild) {
  const options = build.initialOptions;
  // esbuild rejects the copy loader up front in stdout-only builds,
  // even if the graph contains no Wasm. Leave those builds untouched.
  if (
    (options.outdir || options.outfile) &&
    options.conditions?.includes('workerd') &&
    options.loader?.['.wasm'] === undefined
  ) {
    options.loader = { ...options.loader, '.wasm': 'copy' };
  }
  const namespace = 'phinbel-wasm';
  build.onResolve({ filter: /^data:application\/wasm;name=phinbel\.wasm;base64,/ }, ({ path }) => {
    const data = Buffer.from(path.slice(prefix.length), 'base64');
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16);
    return { namespace, path: 'module-' + digest + '.wasm', pluginData: data };
  });
  build.onLoad({ filter: /\.wasm$/, namespace }, ({ pluginData }) => ({
    contents: pluginData,
    loader: 'copy',
  }));
}

export function asset(binary: Buffer) {
  if (!binary.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])))
    throw new Error('Invalid embedded Wasm header');
  return 'import phinbelWasm from "' + prefix + binary.toString('base64') + '";\n';
}

export function oniguruma(code: string) {
  const match =
    /^var binary = Uint8Array\.from\(atob\("([\w+/=]+)"\), c => c\.charCodeAt\(0\)\);/.exec(code);
  const end = code.indexOf(
    'export { getWasmInstance as default, getWasmInstance, wasmBinaryPromise };',
  );
  if (!match || end < 0 || !code.includes('WebAssembly.instantiate(await wasmBinaryPromise, info)'))
    return code;
  const binary = gunzipSync(Buffer.from(match[1], 'base64'), { maxOutputLength: 1024 * 1024 });
  // Keep the public bytes API, without opening a DecompressionStream in
  // global scope. The unused copy can be dropped when importing the loader.
  return (
    asset(binary) +
    'const wasmBinaryPromise = /* @__PURE__ */ (()=>Promise.resolve(Uint8Array.from(atob("' +
    binary.toString('base64') +
    '"),c=>c.charCodeAt(0))))();\n' +
    'const getWasmInstance = async info => new WebAssembly.Instance(phinbelWasm,info).exports;\n' +
    code.slice(end)
  );
}

export function viz(code: string) {
  // Decode Emscripten's binary string as data. Never evaluate package source.
  const start = 'function findWasmBinary(){return binaryDecode(';
  const end = ')}function getBinarySync(file)';
  const create = 'var instance=await WebAssembly.instantiate(binary,imports);';
  const i = code.indexOf(start),
    j = code.indexOf(end, i);
  if (i < 0 || j < 0 || !code.includes(create)) return code;
  const program = parseSource('(' + code.slice(i + start.length, j) + ')');
  const statement = program?.body[0];
  if (program?.body.length !== 1 || statement?.type !== 'ExpressionStatement') return code;
  const node = statement.expression;
  if (node.type !== 'Literal' || typeof node.value !== 'string') return code;
  const data = Buffer.alloc(node.value.length);
  for (let n = 0; n < data.length; n++) {
    const value = node.value.charCodeAt(n);
    data[n] = (~value >> 8) & value;
  }
  return (
    asset(data) +
    code.slice(0, i) +
    'function findWasmBinary(){return phinbelWasm' +
    code
      .slice(j + 1)
      .replace(
        create,
        'var instance={module:binary,instance:new WebAssembly.Instance(binary,imports)};',
      )
  );
}
