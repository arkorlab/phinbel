import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { compileSource } from '../dist/compile-source.js';

// Use a new, private MEMFS instance for each libmagic invocation. No native
// filesystem mounts, environment detection, process hooks or user filenames.
export async function buildMagic(outdir) {
  const root = 'node_modules/@npcz/magic';
  const read = (path) => readFile(join(root, path), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  if (pkg.name !== '@npcz/magic' || pkg.version !== '1.3.16') throw new Error('Review libmagic');
  let code = await read('dist/magic-js.js');
  const edit = (needle, value) => {
    const updated = code.replace(needle, () => value);
    if (updated === code) throw new Error('Review libmagic: ' + needle);
    code = updated;
  };
  edit('var ENVIRONMENT_IS_NODE=true;', 'var ENVIRONMENT_IS_NODE=false;');
  edit(
    /if\(ENVIRONMENT_IS_NODE\)\{if\(typeof process==[\s\S]+?throw new Error\("environment detection error"\)\}/,
    '',
  );
  edit(
    /FS\.staticInit\(\);if\(ENVIRONMENT_IS_NODE\)\{NODEFS\.staticInit\(\)\}[\s\S]+?throw new Error\("NODERAWFS is currently only supported on Node\.js environment\."\)\}/,
    'FS.staticInit();Module.put=(name,data)=>FS.writeFile(name,data);',
  );
  edit(
    'runDependencyWatcher===null&&typeof setInterval!="undefined"',
    '!Module.instantiateWasm&&runDependencyWatcher===null&&typeof setInterval!="undefined"',
  );
  edit(
    /if \(typeof exports === 'object' && typeof module === 'object'\)[\s\S]*$/,
    'export function binding(){return Module({instantiateWasm(imports,ready){return ready(new WebAssembly.Instance(binary,imports),binary)}})}',
  );
  code = compileSource('@npcz/magic', code, '"../generated.js"');
  if (!code.includes('newFunc(_phinbelCompiler.compile,'))
    throw new Error('Review libmagic embind');
  const database = await readFile(join(root, 'dist/magic.mgc'));
  const data = gzipSync(database).toString('base64');
  await copyFile(join(root, 'dist/magic-js.wasm'), join(outdir, 'magic.wasm'));
  await writeFile(
    join(outdir, 'magic.js'),
    'import nodePath from "node:path";import binary from "./magic.wasm";\nimport {gunzipSync} from "node:zlib";\n' +
      code +
      '\nexport function database(){return gunzipSync(Buffer.from("' +
      data +
      '","base64"))}\n',
  );
  await writeFile(
    join(outdir, 'MAGIC-LICENSE.txt'),
    pkg.name + ' ' + pkg.version + '\n' + (await read('LICENSE')),
  );
}
