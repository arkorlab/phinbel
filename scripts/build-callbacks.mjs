import { writeFile } from 'node:fs/promises';

// C/C++ APIs take function pointers. Emscripten normally constructs a
// tiny Wasm module at runtime to turn each JS callback into a typed Wasm
// export. Workers can only instantiate compiled modules. Ship one module
// re-exporting the same callback at each ABI used by the supported glue.
const types = { i: 0x7f, j: 0x7e, f: 0x7d, d: 0x7c };
const signatures = [
  ...['v', 'i', 'j', 'd', 'f'].flatMap((result) =>
    Array.from({ length: 10 }, (_, n) => result + 'i'.repeat(n)),
  ),
  'viiiij',
  'viiiiijj',
  'vjj',
  'vjjj',
  'vij',
  'vji',
  'vijj',
  'vjij',
  'ij',
  'iij',
  'iji',
  'ijj',
  'iiij',
  'iiiiij',
  'viiiiij',
  'viiij',
  'viij',
  'viiiijj',
  'jij',
  'ijij',
  'iijii',
  'iiiji',
  'iiiij',
  'iiijii',
  'iiijj',
  'iiijiij',
  'vd',
  'vid',
  'vidd',
  'vf',
  'vif',
  'id',
  'if',
  'dd',
  'ddd',
  'ff',
  'fff',
  // Additional pointer and floating-point ABIs in DuckDB's generated bindings.
  'idii',
  'ifff',
  'iid',
  'iidd',
  'iiddi',
  'iidi',
  'iiiid',
  'iiiiiiiiiiiii',
  'vdd',
  'vff',
  'vfff',
  'vffff',
  'vfi',
  'vidi',
  'viff',
  'vifff',
  'viffff',
  'viid',
  'viif',
  'viifff',
  'viiiiiiiiii',
  'viiiiiiiiiiii',
  'viiiiiiiiiiiii',
];

function uleb(n) {
  const bytes = [];
  while (n >= 128) {
    bytes.push(128 | (n & 127));
    n >>>= 7;
  }
  bytes.push(n);
  return bytes;
}
function section(code, makeEntry) {
  const body = [...uleb(signatures.length), ...signatures.flatMap(makeEntry)];
  return [code, ...uleb(body.length), ...body];
}
const bytes = Uint8Array.of(
  0,
  97,
  115,
  109,
  1,
  0,
  0,
  0,
  ...section(1, (signature) => {
    const [result, ...args] = signature;
    return [
      0x60,
      ...uleb(args.length),
      ...args.map((a) => types[a]),
      ...(result === 'v' ? [0] : [1, types[result]]),
    ];
  }),
  ...section(2, (_, id) => [1, 101, 1, 102, 0, ...uleb(id)]),
  ...section(7, (name, id) => [...uleb(name.length), ...Buffer.from(name), 0, ...uleb(id)]),
);
if (!WebAssembly.validate(bytes)) throw new Error('Invalid callback signatures');
await writeFile(new URL('../dist/adapters/portable/callbacks.wasm', import.meta.url), bytes);
