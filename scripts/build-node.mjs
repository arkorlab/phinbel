import { writeFile } from 'node:fs/promises';

import { build } from 'esbuild';

import { writeNotices } from './notices.mjs';
import { workerBuffer } from './worker-buffer.mjs';

const src = 'src/adapters/node/';
const outdir = 'dist/adapters/node/';
const options = {
  bundle: true,
  format: 'esm',
  metafile: true,
  platform: 'browser',
  target: 'es2023',
  outdir,
};
const { metafile: native } = await build({
  ...options,
  entryPoints: {
    'native-buffer-api': src + 'buffer.ts',
    'native-fs-api': src + 'fs.ts',
    'native-fs-promises-api': src + 'native-fs-promises.ts',
    'native-util-api': src + 'util.ts',
    'native-module-api': src + 'module.ts',
    'native-readline': src + 'readline.ts',
  },
  external: [
    'node:*',
    './parseargs.js',
    './parser.js',
    './registration.js',
    './blob.js',
    './native-*.js',
    './readline/*.js',
  ],
});
// Isolate the parsers so named imports of other helpers can omit them.
const parsers = await Promise.all(
  Object.entries({
    parseargs: "export { parseArgs } from '@pkgjs/parseargs';",
    parser: "export { parse } from '@babel/parser';",
  }).map(async ([entryNames, contents]) => {
    const { metafile } = await build({
      ...options,
      stdin: { contents, resolveDir: process.cwd() },
      // Older compatibility dates have globalThis but no Node global alias.
      define: { global: 'globalThis' },
      minify: true,
      entryNames,
    });
    return metafile;
  }),
);
const { metafile: shim } = await build({
  entryPoints: ['phinbel-buffer'],
  outfile: 'dist/adapters/buffer-shim.cjs',
  platform: 'browser',
  target: 'es2023',
  format: 'cjs',
  bundle: true,
  metafile: true,
  plugins: [workerBuffer],
});
await writeNotices('dist/adapters/', shim);
const { metafile: portable } = await build({
  ...options,
  plugins: [workerBuffer],
  entryPoints: { 'buffer-api': src + 'buffer.ts', readline: src + 'readline.ts' },
  external: ['./blob.js', './readline/*.js'],
  alias: { 'node:buffer': './' + src + 'portable-buffer.ts', 'node:events': 'phinbel-events' },
});
await writeFile(outdir + 'package.json', '{"type":"module","sideEffects":false}\n');

// Import only the default host object. Workerd can expose a different set
// of named bindings than the Node release that builds the package. Separate
// re-exports keep the supplements out of bundles using only existing APIs.
for (const [id, extra] of Object.entries({
  fs: ['F_OK', 'R_OK', 'W_OK', 'X_OK'],
  'fs/promises': ['FileHandle'],
  util: [
    'convertProcessSignalToExitCode',
    'getCallSite',
    'log',
    'isBoolean',
    'isBuffer',
    'isDate',
    'isError',
    'isFunction',
    'isNull',
    'isNullOrUndefined',
    'isNumber',
    'isObject',
    'isPrimitive',
    'isRegExp',
    'isString',
    'isSymbol',
    'isUndefined',
  ],
  module: ['wrap', 'wrapper', '_debug'],
})) {
  const stem = 'native-' + id.replace('/', '-');
  const api = stem + '-api.js';
  const additions = native.outputs[outdir + api].exports;
  const names = new Set([...Object.keys(await import('node:' + id)), ...extra]);
  await writeFile(
    outdir + stem + '.js',
    [
      "import host from 'node:" + id + "';",
      id === 'fs'
        ? "function binding(key) { return key.endsWith('_OK') ? host.constants[key] : host[key]; }"
        : 'function binding(key) { return host[key]; }',
      ...[...names]
        .filter((key) => !additions.includes(key) && key !== 'module.exports')
        .map((key) => 'export const ' + key + " = /* @__PURE__ */ binding('" + key + "');"),
      'export { ' + additions.join(', ') + " } from './" + api + "';",
      '',
    ].join('\n'),
  );
}

// The Worker exposes the Web Streams constructors as globals even without
// nodejs_compat. Export only the Node module's names from that global scope.
const webNames = Object.keys(await import('node:stream/web')).filter(
  (name) => !['default', 'module.exports', 'ReadableStreamTee'].includes(name),
);
for (const prefix of ['', 'native-']) {
  // A named Blob/File import needs only Web APIs. Keep the portable Buffer
  // package out of that path even when the Worker target is unknown.
  await writeFile(
    outdir + prefix + 'buffer.js',
    [
      "export { Blob, File } from './blob.js';",
      "export { default } from './" + prefix + "buffer-api.js';",
      "export * from './" + prefix + "buffer-api.js';",
      '',
    ].join('\n'),
  );
  await writeFile(
    outdir + prefix + 'stream-web.js',
    [
      prefix
        ? "import host from 'node:stream/web';"
        : "import { builtin } from './builtin.js';\nconst host = /* @__PURE__ */ builtin('node:stream/web') ?? globalThis;",
      "import { ReadableStreamTee as tee } from './tee.js';",
      'function binding(key) { return host[key]; }',
      ...webNames.map(
        (key) => 'export const ' + key + " = /* @__PURE__ */ binding('" + key + "');",
      ),
      'function selectTee() { return host.ReadableStreamTee ?? tee; }',
      'export const ReadableStreamTee = /* @__PURE__ */ selectTee();',
      'function extend() { return host !== globalThis && host.ReadableStreamTee ? host : { ' +
        webNames.join(', ') +
        ', ReadableStreamTee }; }',
      'export default /* @__PURE__ */ extend();',
      '',
    ].join('\n'),
  );
  await writeFile(
    outdir + prefix + 'readline-promises.js',
    "import { promises } from './" +
      prefix +
      "readline.js';\n" +
      'export default promises;\nexport const { createInterface, Interface, Readline } = promises;\n',
  );
}
// require('module') must return the constructor itself. All CommonJS
// entry points share state and function identities with their ESM peers.
for (const rule of (await import('../dist/rules.js')).runtimeRules) {
  if (!rule.commonjs) continue;
  for (const file of [rule.native, rule.portable, rule.tracked]) {
    if (!file) continue;
    await writeFile(
      'dist/' + file.replace(/\.js$/, '.cjs'),
      "module.exports = require('./" + file.split('/').at(-1) + "').default;\n",
    );
  }
}
await writeNotices(outdir, native, portable, ...parsers);
