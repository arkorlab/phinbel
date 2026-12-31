import { writeFile } from 'node:fs/promises';

import { build } from 'esbuild';

import { writeNotices } from './notices.mjs';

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
    'native-buffer': src + 'buffer.ts',
    'native-util-api': src + 'util.ts',
    'native-module-api': src + 'module.ts',
    'native-readline': src + 'readline/index.ts',
  },
  external: ['node:*', './parseargs.js', './parser.js', './registration.js'],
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
const { metafile: portable } = await build({
  ...options,
  entryPoints: { buffer: src + 'buffer.ts', readline: src + 'readline/index.ts' },
  alias: { 'node:buffer': './' + src + 'portable-buffer.ts', 'node:events': 'phinbel-events' },
});
await writeFile(outdir + 'package.json', '{"type":"module","sideEffects":false}\n');

// Import only the default host object. Workerd can expose a different set
// of named bindings than the Node release that builds the package. Separate
// re-exports keep the supplements out of bundles using only existing APIs.
for (const [id, extra] of Object.entries({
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
  const api = 'native-' + id + '-api.js';
  const additions = native.outputs[outdir + api].exports;
  const names = new Set([...Object.keys(await import('node:' + id)), ...extra]);
  await writeFile(
    outdir + 'native-' + id + '.js',
    [
      "import host from 'node:" + id + "';",
      'function binding(key) { return host[key]; }',
      ...[...names]
        .filter((key) => !additions.includes(key) && key !== 'module.exports')
        .map((key) => 'export const ' + key + " = /* @__PURE__ */ binding('" + key + "');"),
      'export { ' + additions.join(', ') + " } from './" + api + "';",
      '',
    ].join('\n'),
  );
}

for (const prefix of ['', 'native-']) {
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
  for (const file of [rule.native, rule.portable]) {
    if (!file) continue;
    await writeFile(
      'dist/' + file.replace(/\.js$/, '.cjs'),
      "module.exports = require('./" + file.split('/').at(-1) + "').default;\n",
    );
  }
}
await writeNotices(outdir, native, portable, ...parsers);
