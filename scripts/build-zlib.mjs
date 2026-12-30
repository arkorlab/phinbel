import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { build } from 'esbuild';

// Snapshot Node's public numeric tables at pack time. No node: imports or
// runtime lookup in Workers. CommonJS also exposes non-enumerable constants.
const dir = 'dist/adapters/zlib/';
const { Z_MAX_CHUNK, ...constants } = zlib.constants;
const legacy = Object.keys(zlib.constants).filter((key) => Object.hasOwn(zlib, key));
await writeFile(
  dir + 'constants.js',
  [
    'export const constants = Object.freeze({ ...' +
      JSON.stringify(constants) +
      ', Z_MAX_CHUNK: ' +
      Z_MAX_CHUNK +
      ' });',
    'export const codes = Object.freeze(' + JSON.stringify(zlib.codes) + ');',
    'export const { ' + legacy.join(', ') + ' } = constants;',
    '',
  ].join('\n'),
);
// Resolve the browser build here. A consuming bundler can have both the
// workerd and node conditions active, which would select node:stream again.
const { metafile } = await build({
  stdin: {
    contents:
      "export { Readable, Transform, Writable } from 'readable-stream'; export { Buffer } from 'phinbel-buffer'",
    resolveDir: process.cwd(),
  },
  outfile: dir + 'stream.js',
  bundle: true,
  metafile: true,
  alias: { buffer: 'phinbel-buffer' },
  platform: 'browser',
  format: 'esm',
  target: 'es2023',
});
// brotli-lib 0.2.0 validates the bit reader's final position but discards
// it. Expose it when bundling so bytesWritten and strict mode never have
// to decompress prefixes repeatedly. Keep the installed dependency intact.
const decoder = fileURLToPath(new URL('chunks/decode.js', import.meta.resolve('brotli-lib')));
const brotli = await build({
  entryPoints: ['brotli-lib'],
  outfile: dir + 'brotli.js',
  bundle: true,
  metafile: true,
  platform: 'browser',
  format: 'esm',
  charset: 'utf8',
  target: 'es2023',
  plugins: [
    {
      name: 'brotli-position',
      setup(build) {
        build.onLoad({ filter: /[\\/]decode\.js$/ }, async ({ path }) => {
          if (path !== decoder) return;
          let contents = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
          function edit(before, after) {
            if (contents.split(before).length !== 2)
              throw new Error('Recheck brotli-lib decoder layout: ' + before);
            contents = contents.replace(before, after);
          }
          // The Huffman repeat loop keeps its cursor in locals until it
          // exits. Save those also on its one early error path.
          edit('makeError(s, -2);', '{ s.halfOffset = _ho; s.bitOffset = _bo; makeError(s, -2); }');
          // The bit reader pads input with zeroes. An overread can therefore
          // look like a format error before the normal final health check.
          edit(
            'decompress(s);\n\tjumpToByteBoundary(s);\n\tcheckHealth(s);',
            'try { decompress(s); jumpToByteBoundary(s); } finally { checkHealth(s); }\n' +
              'options.onEnd((s.halfOffset << 1) + (s.bitOffset >> 3) - 4);',
          );
          edit('outputSize: output_size,', 'outputSize: output_size, onEnd: options.onEnd,');
          return { contents };
        });
      },
    },
  ],
});
if (!Object.keys(brotli.metafile.inputs).some((file) => file.endsWith('/chunks/decode.js')))
  throw new Error('Missing brotli-lib decoder');

for (const name of ['constants.d.ts', 'stream.d.ts', 'brotli.d.ts']) {
  await copyFile('src/adapters/zlib/' + name, dir + name);
}

// Compile the ZIP and iterator adapters against two backends.
// Keep real node: imports for nodejs_compat. On plain Workers reuse the
// already-built codecs and stream shim, without bundling a second copy.

// Scope this hint to the pure runtime adapters. A named import such as
// gzipSync must not retain the ZIP reader or the other compression codecs.
await writeFile(dir + 'package.json', '{"type":"module","sideEffects":false}\n');
const common = {
  bundle: true,
  metafile: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2023',
  outdir: dir,
  external: ['crc-32', 'crc-32/*'],
};
const source = 'src/adapters/zlib/';
const { metafile: native } = await build({
  ...common,
  entryPoints: {
    'native-extra': source + 'native-extra.ts',
    'native-iter-api': source + 'iter.ts',
    'native-streams-api': source + 'streams.ts',
  },
  external: [...common.external, 'node:*'],
  plugins: [
    {
      name: 'native-codecs',
      setup(ctx) {
        ctx.onResolve({ filter: /^node:zlib$/ }, () => ({
          path: './native-bindings.js',
          external: true,
        }));
      },
    },
  ],
});
const { metafile: portable } = await build({
  ...common,
  entryPoints: {
    zip: source + 'zip.ts',
    iter: source + 'iter.ts',
    streams: source + 'streams.ts',
  },
  plugins: [
    {
      name: 'plain-worker',
      setup(ctx) {
        ctx.onResolve({ filter: /^node:(buffer|stream|zlib)$/ }, ({ path }) => ({
          path: path === 'node:zlib' ? './api.js' : './stream.js',
          external: true,
        }));
      },
    },
  ],
});
// Keep namespace/default exports in separate facades so consumers can
// tree-shake individual transforms without retaining the whole namespace.
for (const name of ['iter', 'streams']) {
  const target = './native-' + name + '-api.js';
  await writeFile(
    dir + 'native-' + name + '.js',
    `export * as default from '${target}';\nexport * from '${target}';\n`,
  );
}

// Only require the default runtime export at link time. Workerd and the
// Node release building this package can expose different named exports.
// Derive the supported surface from our codec API and let bundlers remove
// unused property lookups, including those in ZIP and iterator imports.
const additions = native.outputs[dir + 'native-extra.js'].exports;
const api = await import('../dist/adapters/zlib/api.js');
const passthrough = Object.keys(api).filter((key) => !additions.includes(key));
await writeFile(
  dir + 'native-bindings.js',
  [
    "import host from 'node:zlib';",
    'export default host;',
    'function binding(key) { return host[key]; }',
    ...passthrough.map(
      (key) => 'export const ' + key + " = /* @__PURE__ */ binding('" + key + "');",
    ),
    '',
  ].join('\n'),
);
await writeFile(
  dir + 'native.js',
  [
    'export { ' + passthrough.join(', ') + " } from './native-bindings.js';",
    'export { ' + additions.join(', ') + " } from './native-extra.js';",
    '',
  ].join('\n'),
);

// Include the license of every dependency actually shipped in the bundle.
const packages = new Set();
for (const file of Object.keys({
  ...metafile.inputs,
  ...brotli.metafile.inputs,
  ...native.inputs,
  ...portable.inputs,
})) {
  const dir = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
  if (dir) packages.add(dir);
}
const notices = [];
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'));
  notices.push(name + ' ' + version + '\n\n' + (await readFile(dir + '/LICENSE', 'utf8')));
}
await writeFile(dir + 'THIRD-PARTY.txt', notices.join('\n'));
