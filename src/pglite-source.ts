import { createHash } from 'node:crypto';

import { asset } from './embedded-wasm.js';
import { packageAssets } from './package-assets.js';

// These two Emscripten builds import a growable memory. Their default
// reservations (128 and 18 MiB) exceed the isolate budget before initdb
// even starts. Lower the imported minimum AND the supplied Memory's initial
// size, preserving the code, layout and maximum. Only change the exact,
// reviewed binaries, with two-byte unsigned LEB128 page counts in both.
const modules = [
  ['pglite', 'c1a3ac5a4d29723133b4fdff6dc8ea7d0e2754dd3820992ca72a525a35cb7ad8', 128, 12],
  ['initdb', 'e2e7561c575ed5793539246d8198235fa98a6354ab5aef085fc1243973bb6a77', 18, 8],
] as const;

function linked(files: ReturnType<typeof packageAssets>, index: 0 | 1) {
  const [name, digest, original, initial] = modules[index];
  const binary = files.read('dist/' + name + '.wasm', 10 * 1024 * 1024);
  const pages = (mib: number) => [128 | ((mib * 16) & 127), mib >> 3];
  const header = Buffer.from('\x03env\x06memory\x02\x01');
  const pattern = Buffer.concat([header, Buffer.from([...pages(original), 128, 128, 2])]);
  const offset = binary.indexOf(pattern);
  if (
    offset < 0 ||
    offset !== binary.lastIndexOf(pattern) ||
    createHash('sha256').update(binary).digest('hex') !== digest
  )
    throw new Error('Unexpected PGlite memory import: ' + name);
  binary.set(pages(initial), offset + header.length);
  return asset(binary).replace('phinbelWasm', index === 0 ? 'phinbelPg' : 'phinbelInitdb');
}

// The data archive contains Wasm shared objects needed for initdb,
// PL/pgSQL, text search and character conversion.
function postgresLibraries(code: string, data: Buffer) {
  const files = [
    ...code.matchAll(/filename:"(\/pglite\/lib\/postgresql\/[\w-]+\.so)",start:(\d+),end:(\d+)/g),
  ];
  if (files.length !== 26) throw new Error('Unexpected PGlite extension manifest');
  let imports = '';
  const modules = files.map(([, path, start, end], index) => {
    const name = 'phinbelLibrary' + index;
    imports += asset(data.subarray(Number(start), Number(end))).replace('phinbelWasm', name);
    return '[' + JSON.stringify(path) + ',' + name + ']';
  });
  return imports + 'const phinbelLibraries=new Map([' + modules.join(',') + ']);\n';
}

export function postgresSource(
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  const files = packageAssets(file, entry, track);
  const initdb = linked(files, 1);
  if (entry === 'dist/chunk-7UUTIDJI.js') {
    return (
      initdb +
      code.replace(
        'g=await Pe({arguments:t,',
        'g=await Pe({INITIAL_MEMORY:n===phinbelInitdb?' +
          modules[1][3] * 1024 ** 2 +
          ':undefined,arguments:t,',
      )
    );
  }
  const fs = 'q.getFsBundle(new URL("./pglite.data",import.meta.url))';
  const start = 'Ve=async function(_){';
  if (!code.includes(start) || !code.includes(fs)) throw new Error('Unexpected PGlite loader');
  const data = files.bytes('dist/pglite.data', 7 * 1024 * 1024);
  const libs = postgresLibraries(code, files.read('dist/pglite.data', 7 * 1024 * 1024));
  // Keep explicit modules, memory and settings. initdb otherwise selects
  // a 128 MiB pool of shared buffers even on a single-connection server.
  const defaults = [
    '--set=shared_buffers=1MB',
    '--set=max_connections=10',
    '--set=wal_buffers=64kB',
    '--set=maintenance_work_mem=1MB',
    '--wal-segsize=1',
  ];
  const setup =
    '_={..._,pgliteWasmModule:_.pgliteWasmModule??phinbelPg,initdbWasmModule:_.initdbWasmModule??phinbelInitdb,' +
    'initialMemory:_.initialMemory??(_.pgliteWasmModule?undefined:' +
    modules[0][3] * 1024 ** 2 +
    '),' +
    'initDbStartParams:' +
    JSON.stringify(defaults) +
    '.concat(_.initDbStartParams??[])};';
  return (
    linked(files, 0) +
    initdb +
    libs +
    code
      .replace(
        'var metadata=getDylinkMetadata(binary);',
        'binary=phinbelLibraries.get(libName)??binary;var metadata=getDylinkMetadata(binary);',
      )
      .replace(start, start + setup)
      .replace(fs, () => 'Promise.resolve(' + data + ')')
  );
}
