import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join, matchesGlob, relative, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createAdapter } from '@stayingupwind/adapter';
import { defaultRegistry } from 'phinbel/registry';
import phinbel, { phinbel as namedPlugin } from 'phinbel/upwind';

import { legacyXz } from './legacy-xz.mjs';

const require = createRequire(import.meta.url);
// pnpm sets npm_lifecycle_event on every OS. CI enables the same builds in the full suite.
const runBuilds =
  process.env.npm_lifecycle_event === 'test:upwind' || process.env.PHINBEL_UPWIND_E2E === '1';
const context = {
  phase: 'phase-production-build',
  projectDir: process.cwd(),
  nextVersion: '16.5.3',
  target: 'cloudflare',
};
const glob = '**/node_modules/fast-crc32c/loader.js';

function entryRule(rules, glob) {
  const path = glob.replace('**/', 'app/node_modules/consumer/');
  // Importer rules also test the file's contents and do not select package entries.
  return Object.entries(rules).find(
    ([pattern]) => pattern.startsWith('**/node_modules/') && matchesGlob(path, pattern),
  )?.[1];
}

// Keep apps in the project so their adapters resolve the published Upwind
// package and the local phinbel/upwind export with normal Node resolution.
async function appFixture(t, suffix = '') {
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-' + suffix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function configure(options = {}, config = {}, ctx = context) {
  assert.equal(phinbel(options).modifyConfig(config, ctx), undefined);
  return config;
}

function importRule(config, name) {
  return Object.values(config.turbopack?.rules ?? {}).find((rule) => {
    const options = rule.loaders?.[0].options;
    if (!options?.builtinImports) return false;
    const names = JSON.parse(options.phinbel).registry.builtins;
    return name ? names.includes(name) : names.some((id) => id.startsWith('node:'));
  });
}

test('the Upwind plugin can be created without importing the adapter', async () => {
  assert.equal(phinbel, namedPlugin);
  assert.equal(phinbel().name, 'phinbel');
  await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '--eval',
    `
      import { registerHooks } from 'node:module'
      registerHooks({
        resolve(name, context, next) {
          if (name === '@stayingupwind/adapter') throw new Error('Unexpected Upwind dependency')
          return next(name, context)
        }
      })
      const { default: phinbel } = await import('phinbel/upwind')
      phinbel()
    `,
  ]);
});

test('the plugin loads app configuration and passes only Next.js options to Turbopack', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const projectDir = await appFixture(t);
  await writeFile(
    join(projectDir, 'phinbel.config.ts'),
    `
      const overrides: Record<string, string> = { redis: './worker.mjs' }
      export default {
        overrides, mode: 'audit', nodeCompat: false, environments: ['ssr'], onFinding() {}
      }
    `,
  );
  const root = join(projectDir, 'compat');
  const config = configure({ root, mode: 'strict' }, {}, { ...context, projectDir });
  const [entry] = config.turbopack.rules[turboGlob('redis')].loaders;
  assert.deepEqual(JSON.parse(entry.options.phinbel), {
    root,
    mode: 'strict',
    nodeCompat: false,
    overrides: { redis: './worker.mjs' },
  });
});

test('Phinbel uses the project directory supplied by Upwind unless root is explicit', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const app = join(process.cwd(), 'apps/web');
  const legacy = { ...context, nextVersion: '16.2.0', projectDir: app };
  function configuredRoot(ctx, root) {
    const config = configure({ root }, {}, ctx);
    const [entry] = entryRule(config.turbopack.rules, glob).loaders;
    return JSON.parse(entry.options.phinbel).root;
  }
  assert.equal(configuredRoot(legacy), app);
  assert.equal(configuredRoot(context), context.projectDir);
  const explicit = join(process.cwd(), 'packages/compat');
  assert.equal(configuredRoot(legacy, explicit), explicit);
  assert.equal(configuredRoot(context, explicit), explicit);
});

test('Turbopack checks the resolved package entry only on production server builds', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const config = configure({}, { turbopack: { rules: { '*.svg': { loaders: ['svg-loader'] } } } });
  const rules = config.turbopack.rules;
  assert.deepEqual(rules['*.svg'], { loaders: ['svg-loader'] });
  assert.deepEqual(entryRule(rules, glob).condition, { all: ['production', { not: 'browser' }] });
  const [entry] = entryRule(rules, glob).loaders;
  const loader = require(entry.loader);
  const call = (resourcePath, opts = entry.options) =>
    loader.call({ resourcePath, getOptions: () => opts }, 'original');
  const resolved = require.resolve('fast-crc32c');
  assert.match(call(resolved), /require\("\.\/impls\/js_crc32c\.js"\)/);
  assert.equal(call(resolved, { phinbel: '{"exclude":["fast-crc32c"]}' }), 'original');
  assert.equal(call(resolved, { phinbel: '{"mode":"audit"}' }), 'original');
  assert.equal(call(require.resolve('fast-crc32c/impls/js_crc32c.js')), 'original');
});

test('Turbopack groups exact entries without covering user rules or unrelated subpaths', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const project = { loaders: ['custom-loader'] };
  const { rules } = configure({}, { turbopack: { rules: { [glob]: project } } }).turbopack;
  assert.equal(rules[glob], project);
  const { [glob]: existing, ...added } = rules;
  assert.equal(entryRule(added, glob), undefined);
  const grouped = entryRule(added, '**/node_modules/fast-crc32c/index.js');
  assert.ok(grouped);
  assert.equal(entryRule(added, '**/node_modules/@smithy/util-base64/dist-es/index.js'), grouped);
  assert.equal(entryRule(added, '**/node_modules/ssh2/lib/agent.js'), grouped);
  assert.equal(entryRule(added, '**/node_modules/fast-crc32c/custom.js'), undefined);
  assert.equal(entryRule(added, '**/node_modules/other/index.js'), undefined);
});

test('Turbopack redirects runtime imports in eligible graphs and preserves project aliases', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const rule = (options = {}, aliases = {}, serverExternalPackages = []) => {
    const config = configure(options, {
      serverExternalPackages,
      turbopack: { resolveAlias: aliases },
    });
    return importRule(config);
  };
  const runtime = [
    'node:buffer',
    'buffer',
    'node:fs',
    'fs',
    'node:fs/promises',
    'fs/promises',
    'node:util',
    'util',
    'node:module',
    'module',
    'node:readline',
    'readline',
    'node:readline/promises',
    'readline/promises',
    'node:zlib',
    'zlib',
    'node:zlib/iter',
    'zlib/iter',
    'node:stream/iter',
    'stream/iter',
    'node:stream/web',
    'stream/web',
  ];
  assert.ok(rule({ nodeCompat: true }).condition.all.some((item) => item.not === 'browser'));
  assert.equal(rule({ registry: { rules: [] } }), undefined);
  assert.equal(rule({ exclude: runtime }), undefined);
  assert.equal(rule({}, {}, runtime), undefined);
  assert.ok(rule().condition.all.includes('edge-light'));
  assert.ok(rule({ nodeCompat: false }).condition.all.some((item) => item.not === 'browser'));
  const source = `
    import zlib from 'node:zlib'
    export { gzip } from 'zlib'
    const a = require('node:zlib')
    const b = import('zlib')
    function local(require) { return require('node:zlib') }
    const ignored = "node:zlib"
    import type { Inflate } from 'node:zlib'
  `;
  const apply = (settings, input = source, resolve) => {
    const { loader, options } = settings.loaders[0];
    return require(loader).call(
      {
        resourcePath: join(import.meta.dirname, 'route.ts'),
        rootContext: process.cwd(),
        getOptions: () => options,
        getResolve: resolve && (() => resolve),
      },
      input,
    );
  };
  const iter = "import {pull} from 'node:stream/iter'; import('zlib/iter'); require('stream/iter')";
  const nodes =
    "import {isLatin1} from 'node:buffer'; export {debounce} from 'util'; require('node:module'); import('readline/promises'); import {mkstemp} from 'fs/promises'; require('node:fs')";
  const native = await apply(rule({ nodeCompat: true }), nodes);
  for (const file of [
    'native-buffer.js',
    'native-fs-promises.js',
    'native-fs.cjs',
    'native-util.js',
    'native-module.cjs',
    'native-readline-promises.js',
  ])
    assert.ok(native.includes('adapters/node/' + file), native);
  for (const settings of [rule(), rule({ nodeCompat: false })]) {
    const plain = await apply(settings, nodes);
    assert.ok(plain.includes('adapters/node/buffer.js'));
    assert.ok(plain.includes('adapters/node/readline-promises.js'));
    assert.ok(plain.includes("require('node:fs')"));
    assert.ok(plain.includes("import {mkstemp} from 'fs/promises'"));
    assert.ok(plain.includes("require('node:module')"));
    assert.ok(plain.includes("export {debounce} from 'util'"));
    const imports = "import 'node:util'; import('module'); require('util'); import 'node:module'";
    assert.equal(await apply(settings, imports), imports);
    assert.equal(settings.condition.all.find((x) => x.content).content.test(imports), false);
  }
  assert.equal(rule({ registry: { builtins: ['node:util', 'node:module'] } }), undefined);
  assert.ok(rule({ nodeCompat: true, registry: { builtins: ['node:util'] } }));
  const compat = await apply(rule({ nodeCompat: true }), iter + source);
  assert.equal(compat.match(/adapters\/zlib\/native-streams\.js/g).length, 2);
  assert.equal(compat.match(/adapters\/zlib\/native-iter\.js/g).length, 1);
  assert.equal(compat.match(/adapters\/zlib\/native\.js/g).length, 4);
  const result = await apply(rule());
  assert.equal(result.match(/adapters\/zlib\/index\.js/g).length, 4);
  assert.ok(result.includes("return require('node:zlib')"));
  assert.ok(result.includes('const ignored = "node:zlib"'));
  assert.ok(result.includes("import type { Inflate } from 'node:zlib'"));
  for (const directive of ["'use client';", "'use\\x20client';"]) {
    assert.equal(await apply(rule(), directive + source), directive + source);
  }
  const mixed = await apply(
    rule(),
    "import def = require('zlib'); import(`node:zlib`); import type types = require('zlib')",
  );
  assert.equal(mixed.match(/adapters\/zlib\/index\.js/g).length, 2);
  assert.ok(mixed.includes("import type types = require('zlib')"));
  const alias = await apply(rule({}, { 'node:zlib': './shim.js' }));
  assert.ok(alias.includes("from 'node:zlib'"));
  assert.ok(!alias.includes("from 'zlib'"));
  const client = async () => '/node_modules/server-only/index.js';
  assert.equal(await apply(rule(), source, client), source);
  const installed = async (_dir, name) =>
    name === 'zlib' ? import.meta.filename : '/node_modules/server-only/empty.js';
  const preserved = await apply(rule(), source, installed);
  assert.ok(preserved.includes("from 'zlib'"));
  assert.ok(!preserved.includes("import zlib from 'node:zlib'"));
});

test('Turbopack tracks descriptors only when it also handles the fs-ext entry', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const file = join(await appFixture(t), 'server.ts');
  const source = "import fs from 'node:fs'; const ext = require('fs-ext')";
  await writeFile(file, source);
  const transform = (options = {}, config = {}, code = source) => {
    const result = configure({ nodeCompat: true, ...options }, config);
    const [entry] = importRule(result, 'node:fs').loaders;
    return require(entry.loader).call(
      { resourcePath: file, getOptions: () => entry.options },
      code,
    );
  };
  const tracked = await transform();
  assert.match(tracked, /native-locked-fs\.js/);
  assert.ok(tracked.includes("require('fs-ext')"));
  const client = "'use client';" + source;
  assert.equal(await transform({}, {}, client), client);
  for (const options of [
    { registry: { builtins: ['node:fs'] } },
    { exclude: ['fs-ext'] },
    { overrides: { 'fs-ext': './shim.js' } },
  ]) {
    assert.match(await transform(options), /native-fs\.js/);
  }
  for (const config of [
    { serverExternalPackages: ['fs-ext'] },
    { turbopack: { resolveAlias: { 'fs-ext': './shim.js' } } },
    { turbopack: { rules: { '**/node_modules/fs-ext/fs-ext.js': { loaders: ['custom'] } } } },
  ]) {
    assert.match(await transform({}, config), /native-fs\.js/);
  }
});

test('Turbopack only redirects literal server requires of import-only XZ roots', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t);
  const resourcePath = await legacyXz(root);
  const name = 'node-liblzma';
  const rule = (options = {}, config = {}) => importRule(configure(options, config), name);
  assert.equal(rule({ mode: 'audit' }), undefined);
  assert.equal(rule({ registry: false }), undefined);
  assert.equal(rule({ exclude: [name] }), undefined);
  assert.equal(rule({ overrides: { [name]: './shim.js' } }), undefined);
  assert.equal(rule({}, { serverExternalPackages: [name] }), undefined);
  assert.equal(rule({}, { turbopack: { resolveAlias: { [name]: './shim.js' } } }), undefined);
  const { loader, options } = rule().loaders[0];
  const watched = [];
  const apply = (code, file = resourcePath) =>
    require(loader).call(
      {
        resourcePath: file,
        getOptions: () => options,
        addDependency: (file) => watched.push(file),
      },
      code,
    );
  const source = "module.exports = require('node-liblzma')";
  assert.equal(
    await apply(source),
    'module.exports = require("./node_modules/node-liblzma/lib/lzma.js")',
  );
  assert.ok(watched.includes(join(root, 'legacy/node_modules/node-liblzma/package.json')));
  const commented = "require(/* legacy */ 'node-liblzma')";
  assert.ok(rule().condition.all.some((item) => item.content?.test(commented)));
  assert.equal(
    await apply(commented),
    'require(/* legacy */ "./node_modules/node-liblzma/lib/lzma.js")',
  );
  assert.equal(await apply(source, join(root, 'recent.cjs')), source);
  for (const unchanged of [
    "'use client'; " + source,
    "function local(require) { return require('node-liblzma') }",
    "import('node-liblzma'); require('node-liblzma/wasm')",
  ])
    assert.equal(await apply(unchanged), unchanged);
});

test('Turbopack watches missing XZ wrappers and preserves repaired and client imports', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t);
  const name = 'node-liblzma';
  const dir = join(root, 'node_modules', name);
  const main = './lib/lzma.js';
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '1.1.5', main }));
  const rule = importRule(configure({ mode: 'strict', nodeCompat: false }), name);
  const { loader, options } = rule.loaders[0];
  const files = new Set();
  const missing = new Set();
  const apply = (source) =>
    require(loader).call(
      {
        resourcePath: join(root, 'caller.ts'),
        getOptions: () => options,
        addDependency: (file) => files.add(file),
        addMissingDependency: (file) => missing.add(file),
      },
      source,
    );
  const adapter = require.resolve('../dist/adapters/xz/legacy.cjs');
  const target = JSON.stringify('./' + relative(root, adapter).split(sep).join('/'));
  const source = [
    "import { xzSync } from 'node-liblzma'",
    "export { unxzSync } from 'node-liblzma'",
    "const api = require('node-liblzma')",
    'const lazy = () => import(`node-liblzma`)',
  ].join('\n');
  assert.equal(await apply(source), source.replace(/['`]node-liblzma['`]/g, target));
  assert.ok(files.has(join(dir, 'package.json')));
  assert.ok(files.has(adapter));
  assert.ok(missing.has(join(dir, main)));
  for (const unchanged of [
    "'use client';\n" + source,
    "import type { Xz } from 'node-liblzma'",
    "function custom(require) { return require('node-liblzma') }",
    "require('node-liblzma/lib/lzma.js')",
  ])
    assert.equal(await apply(unchanged), unchanged);
  await writeFile(join(dir, main), 'module.exports = {}');
  assert.equal(await apply(source), source);
});

test('Turbopack checks runtime requirements on browser-selected entries in Edge builds', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const mapped = '**/node_modules/keccak/js.js';
  const options = { mode: 'strict', nodeCompat: false };
  function rulesFor(extra = {}) {
    return configure({ ...options, ...extra }).turbopack.rules;
  }
  const rules = rulesFor();
  assert.deepEqual(entryRule(rules, mapped).condition, { all: ['production', { not: 'browser' }] });
  const [entry] = entryRule(rules, mapped).loaders;
  const loader = require(entry.loader);
  const resourcePath = require.resolve('keccak/js.js');
  const source = await readFile(resourcePath, 'utf8');
  const load = (options) => loader.call({ resourcePath, getOptions: () => options }, source);
  assert.throws(() => load(entry.options), /keccak.*global Buffer/);
  assert.equal(load({ phinbel: '{}' }), source);
  assert.equal(entryRule(rulesFor({ exclude: ['keccak'] }), mapped), undefined);
  const overridden = rulesFor({ overrides: { keccak: './replacement.cjs' } });
  assert.equal(overridden[mapped], undefined);
  assert.ok(overridden[turboGlob('keccak')]);
});

test('Turbopack loads BigInt entries without opting into their broken tsconfigs', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const names = ['bigint-buffer', '@trufflesuite/bigint-buffer'];
  const config = configure();
  for (const name of names) {
    assert.ok(!config.transpilePackages.includes(name));
    assert.ok(entryRule(config.turbopack.rules, '**/node_modules/' + name + '/dist/node.js'));
  }
  assert.ok(config.transpilePackages.includes('@vekexasia/bigint-buffer2'));
  const explicit = configure({}, { transpilePackages: names });
  for (const name of names) assert.ok(explicit.transpilePackages.includes(name));
  delete process.env.TURBOPACK;
  const webpack = configure();
  for (const name of names) assert.ok(webpack.transpilePackages.includes(name));
});

test('Turbopack skips excluded subpaths before validating active overrides', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const overrides = { '@scope/lib/sub': './adapter.cjs' };
  const config = configure({ overrides, exclude: ['@scope/lib/sub'] });
  assert.ok(!config.transpilePackages.includes('@scope/lib'));
  assert.ok(!Object.keys(config.turbopack.rules).some((glob) => glob.includes('@scope/lib')));
  assert.throws(() => configure({ overrides }), /package root/);
});

const esmOverrides = {
  'server-dep': './server.cjs',
  'named-dep': './named.mjs',
  'typed-cjs': './invoke.cjs',
  redis: './worker.mjs',
};
const turboGlob = (source) => `**/node_modules/${source}/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}`;

const driverRule = {
  name: 'custom-driver',
  version: '1.0.0',
  entry: 'native.cjs',
  replacement: 'worker.cjs',
  reason: 'Use the portable driver.',
};

test('Turbopack sends each loader only the entry rules for its package', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const registry = { ...defaultRegistry, rules: [...defaultRegistry.rules, driverRule] };
  const config = configure({ registry, nodeCompat: false });
  const selected = (entry) => {
    const [loader] = entryRule(config.turbopack.rules, '**/node_modules/' + entry).loaders;
    return JSON.parse(loader.options.phinbel).registry;
  };
  // A single package can have both source edits and conditional redirects.
  const ulid = selected('ulid/dist/node/index.js');
  assert.deepEqual(
    ulid.rules,
    defaultRegistry.rules.filter((rule) => rule.name === 'ulid'),
  );
  assert.ok(ulid.builtins.includes('ulid'));
  assert.deepEqual(selected('ulid/lib/index.js'), ulid);
  const driver = selected('custom-driver/native.cjs');
  assert.deepEqual(driver.rules, [{ ...driverRule, needsBuffer: false }]);
  const safer = selected('safer-buffer/safer.js');
  assert.deepEqual(safer.rules, []);
  assert.ok(safer.builtins.includes('safer-buffer'));
  const crc = selected('fast-crc32c/impls/js_crc32c.js');
  assert.deepEqual(
    crc.rules,
    defaultRegistry.rules.filter((rule) => rule.name === 'fast-crc32c'),
  );
});

async function driverFixture(root) {
  const driver = join(root, 'node_modules/custom-driver');
  await mkdir(driver, { recursive: true });
  await writeFile(
    join(driver, 'package.json'),
    JSON.stringify({ name: 'custom-driver', version: '1.0.0', main: 'native.cjs' }),
  );
  await writeFile(join(driver, 'native.cjs'), "throw new Error('Native driver loaded')");
  await writeFile(join(driver, 'worker.cjs'), "module.exports = 'portable'");
  return join(driver, 'native.cjs');
}

test('Upwind uses the selected registry for transpilation, Turbopack rules and resolution', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1', UPWIND_BUILD_TARGET: '' });
  const projectDir = await appFixture(t);
  const resourcePath = await driverFixture(projectDir);
  const registry = { rules: [driverRule], unsupported: { 'custom-addon': 'Needs a shim.' } };
  await writeFile(
    join(projectDir, 'phinbel.config.ts'),
    `export default ${JSON.stringify({ registry })}`,
  );
  const run = (options) =>
    createAdapter({ plugins: [phinbel(options)] }).modifyConfig(
      { experimental: {}, transpilePackages: ['project-dep'] },
      { ...context, projectDir },
    );
  const selected = await run();
  assert.deepEqual(selected.transpilePackages, ['project-dep', 'custom-driver']);
  const entry = '**/node_modules/custom-driver/native.cjs';
  const rules = selected.turbopack.rules;
  assert.deepEqual(Object.keys(rules).sort(), [turboGlob('custom-addon'), entry]);
  const transform = (rule) => {
    const [loader] = rule.loaders;
    return require(loader.loader).call(
      { resourcePath, getOptions: () => loader.options },
      'original',
    );
  };
  assert.match(transform(rules[entry]), /require\("\.\/worker\.cjs"\)/);

  const strict = await run({
    mode: 'strict',
    registry: { unsupported: { 'custom-driver': 'Needs a different driver.' } },
  });
  assert.throws(
    () => transform(strict.turbopack.rules[turboGlob('custom-driver')]),
    /Needs a different driver/,
  );

  const disabled = await run({ registry: false });
  assert.deepEqual(disabled.transpilePackages, ['project-dep']);
  assert.equal(disabled.turbopack?.rules, undefined);
  const overrides = { 'custom-driver': './explicit.cjs' };
  await writeFile(join(projectDir, 'explicit.cjs'), "module.exports = 'explicit'");
  for (const options of [{ overrides }, { registry: false, overrides }]) {
    const config = await run(options);
    const rule = config.turbopack.rules[turboGlob('custom-driver')];
    assert.match(transform(rule), /explicit\.cjs/);
    assert.equal(config.turbopack.rules[entry], undefined);
    if (options.registry === false) {
      assert.equal(JSON.parse(rule.loaders[0].options.phinbel).registry, false);
      assert.deepEqual(Object.keys(config.turbopack.rules), [turboGlob('custom-driver')]);
    }
  }
  const excluded = await run({ overrides, exclude: ['custom-driver'] });
  assert.deepEqual(excluded.transpilePackages, ['project-dep']);
  assert.deepEqual(Object.keys(excluded.turbopack.rules), [turboGlob('custom-addon')]);
});

async function esmFixture(root) {
  const typed = join(root, 'node_modules/redis');
  await mkdir(join(typed, 'src'), { recursive: true });
  await writeFile(
    join(typed, 'package.json'),
    JSON.stringify({
      name: 'redis',
      type: 'module',
      exports: { '.': './src/index.ts', './helper': './src/helper.ts' },
    }),
  );
  await writeFile(
    join(typed, 'src/index.ts'),
    `
    export type Client = string
    export type { Options } from './helper'
    export interface Backend { client: Client }
    export const client: Client = 'missed'
  `,
  );
  await writeFile(
    join(typed, 'src/helper.ts'),
    "export type Options = {}; export const helper: string = 'helper'",
  );
  await writeFile(join(root, 'worker.mjs'), "export const client = 'worker'");
  const server = join(root, 'node_modules/server-dep');
  const named = join(root, 'node_modules/named-dep');
  await mkdir(server, { recursive: true });
  await mkdir(named, { recursive: true });
  await writeFile(
    join(server, 'package.json'),
    JSON.stringify({
      name: 'server-dep',
      exports: {
        '.': { 'react-server': './server.mjs', default: './index.mjs' },
        './extra': './extra.mjs',
      },
    }),
  );
  await writeFile(join(server, 'server.mjs'), "const v = 'missed'; export { v as default }");
  await writeFile(join(server, 'index.mjs'), "export default 'missed'");
  await writeFile(join(server, 'extra.mjs'), "export default 'extra'");
  await writeFile(join(root, 'server.cjs'), "module.exports = 'server'");
  await writeFile(
    join(named, 'package.json'),
    JSON.stringify({
      name: 'named-dep',
      type: 'module',
      browser: 'browser.js',
      module: 'index.js',
      main: 'main.cjs',
    }),
  );
  await writeFile(join(named, 'browser.js'), "export const value = 'browser'");
  await writeFile(join(named, 'main.cjs'), "exports.value = 'main'");
  await writeFile(join(named, 'index.js'), 'export function value() { return <div>missed</div> }');
  await writeFile(
    join(named, 'child.js'),
    "export const child = 'child'; export function View() { return <div>child</div> }",
  );
  const cjs = join(root, 'node_modules/typed-cjs');
  await mkdir(cjs, { recursive: true });
  await writeFile(
    join(cjs, 'package.json'),
    JSON.stringify({ name: 'typed-cjs', main: 'index.ts' }),
  );
  await writeFile(join(cjs, 'index.ts'), "module.exports = (): string => 'missed'");
  await writeFile(join(root, 'invoke.cjs'), "module.exports = () => 'invoked'");
  await writeFile(join(root, 'named.mjs'), "export const value = 'named'");
}

test('Turbopack emits a relative override under a workspace path containing #', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t, 'ticket#42-');
  await esmFixture(root);
  const config = configure(
    { overrides: { 'named-dep': './named.mjs' } },
    {},
    { ...context, projectDir: root },
  );
  const [entry] = config.turbopack.rules[turboGlob('named-dep')].loaders;
  const resourcePath = join(root, 'node_modules/named-dep/index.js');
  const output = require(entry.loader).call(
    { resourcePath, getOptions: () => entry.options },
    await readFile(resourcePath, 'utf8'),
  );
  assert.doesNotMatch(output, /\\u0000|\0/);
  assert.match(output, /\.\.\/\.\.\/named\.mjs/);
  await writeFile(resourcePath, output);
  assert.equal((await import(pathToFileURL(resourcePath).href)).value, 'named');
});

test('Turbopack forwards default and named-only ES module exports without touching subpaths', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t);
  await esmFixture(root);
  const config = configure({ root, overrides: esmOverrides });
  for (const [source, file, expected] of [
    ['server-dep', 'server.mjs', { default: 'server' }],
    ['server-dep', 'index.mjs', { default: 'server' }],
    ['server-dep', 'extra.mjs', { default: 'extra' }],
    ['named-dep', 'index.js', { value: 'named' }],
  ]) {
    const glob = turboGlob(source);
    const [entry] = config.turbopack.rules[glob].loaders;
    const resourcePath = join(root, 'node_modules', source, file);
    const forwarder = require(entry.loader).call(
      { resourcePath, getOptions: () => entry.options },
      await readFile(resourcePath, 'utf8'),
    );
    await writeFile(resourcePath, forwarder);
    assert.deepEqual({ ...(await import(pathToFileURL(resourcePath).href)) }, expected);
  }
});

for (const [source, manifest, entry, contents] of [
  [
    'legacy-client',
    { name: 'redis', type: 'module', main: './src/index.js' },
    'index.js',
    "export default 'original'",
  ],
  [
    'edge-dep',
    {
      name: 'edge-dep',
      exports: { 'edge-light': './src/edge.mjs', default: './src/index.mjs' },
    },
    'edge.mjs',
    "export default 'edge'",
  ],
  [
    'unnamed-ui',
    { main: './src/index' },
    'index.tsx',
    'export default function View() { return <div>original</div> }',
  ],
]) {
  test(`Turbopack overrides the installed ${source} root and preserves its subpaths`, async (t) => {
    t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
    const root = await appFixture(t);
    const pkg = join(root, 'node_modules', source);
    const dir = join(pkg, 'src');
    await mkdir(dir, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(dir, entry), contents);
    if (manifest.exports)
      await writeFile(join(pkg, manifest.exports.default), "export default 'node'");
    await writeFile(join(root, 'adapter.mjs'), "export default 'adapted'");
    const config = configure({ root, overrides: { [source]: './adapter.mjs' } });
    const [rule] = config.turbopack.rules[turboGlob(source)].loaders;
    function transform(file, input) {
      return require(rule.loader).call(
        { resourcePath: join(dir, file), getOptions: () => rule.options },
        input,
      );
    }
    const subpath = 'child' + extname(entry);
    await writeFile(join(dir, subpath), contents);
    assert.equal(transform(subpath, contents), contents);
    const forwarder = transform(entry, contents);
    assert.notEqual(forwarder, contents);
    const output = join(dir, 'forwarder.mjs');
    await writeFile(output, forwarder);
    assert.equal((await import(pathToFileURL(output).href)).default, 'adapted');
  });
}

test('Turbopack normalizes JSX roots, skips subpaths and preserves TS CommonJS calls', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t);
  await esmFixture(root);
  const config = configure({ root, overrides: esmOverrides });
  function transform(source, file, contents) {
    const [entry] = config.turbopack.rules[turboGlob(source)].loaders;
    const resourcePath = join(root, 'node_modules', source, file);
    return require(entry.loader).call({ resourcePath, getOptions: () => entry.options }, contents);
  }
  const jsx = await readFile(join(root, 'node_modules/named-dep/child.js'), 'utf8');
  assert.equal(transform('named-dep', 'child.js', jsx), jsx);
  // A subpath can contain syntax that a different project loader handles.
  assert.equal(transform('named-dep', 'child.js', '@unparsed'), '@unparsed');
  const dir = join(root, 'node_modules/typed-cjs');
  for (const [name, source] of [
    ['assignment', "module.exports = (): string => 'missed'"],
    ['export-equals', "const fn = (): string => 'missed'; export = fn"],
  ]) {
    const output = transform('typed-cjs', 'index.ts', source);
    const js = join(dir, name + '.cjs');
    await writeFile(js, output);
    assert.equal(require(js)(), 'invoked');
  }
});

test('Upwind runs Phinbel in order on the same config before adding driver defaults', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1', UPWIND_BUILD_TARGET: '' });
  const projectDir = await appFixture(t);
  const config = { experimental: {}, transpilePackages: ['project-transpiled'] };
  const calls = [];
  const adapter = createAdapter({
    plugins: [
      {
        name: 'before',
        async modifyConfig(next) {
          assert.equal(next, config);
          await Promise.resolve();
          next.serverExternalPackages = ['project-dep'];
          next.transpilePackages.push('earlier-plugin');
          calls.push('before');
        },
      },
      phinbel({ overrides: { redis: './worker.mjs' } }),
      {
        name: 'after',
        modifyConfig(next, ctx) {
          assert.equal(next, config);
          assert.equal(ctx.target, 'cloudflare');
          assert.equal(ctx.projectDir, projectDir);
          assert.ok(next.transpilePackages.includes('redis'));
          assert.deepEqual(next.serverExternalPackages, ['project-dep']);
          assert.ok(next.turbopack.rules[turboGlob('redis')]);
          calls.push('after');
        },
      },
    ],
  });
  const result = await adapter.modifyConfig(config, { ...context, projectDir });
  assert.equal(result, config);
  assert.deepEqual(calls, ['before', 'after']);
  assert.ok(config.transpilePackages.includes('project-transpiled'));
  assert.ok(config.transpilePackages.includes('earlier-plugin'));
  assert.ok(!config.serverExternalPackages.includes('redis'));
  assert.ok(config.serverExternalPackages.includes('ioredis'));
  assert.ok(config.serverExternalPackages.includes('project-dep'));
});

test('Upwind preserves driver defaults in audit and exclusion modes and wraps conflicts', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1', UPWIND_BUILD_TARGET: '' });
  const projectDir = await appFixture(t);
  const run = (options, external = [], target = 'cloudflare') =>
    createAdapter({
      target,
      plugins: [phinbel({ overrides: { redis: './worker.mjs' }, ...options })],
    }).modifyConfig(
      { experimental: {}, serverExternalPackages: external },
      { ...context, projectDir },
    );
  await assert.rejects(run({}, ['redis']), (error) => {
    assert.match(error.message, /plugin "phinbel" failed in modifyConfig/);
    assert.match(error.cause.message, /Remove redis from serverExternalPackages/);
    return true;
  });
  for (const options of [{ mode: 'audit' }, { exclude: ['redis'] }]) {
    const unchanged = await run(options);
    assert.ok(unchanged.serverExternalPackages.includes('redis'));
    assert.ok(!unchanged.transpilePackages?.includes('redis'));
  }
  const node = await run({}, ['redis'], 'node');
  assert.deepEqual(node.serverExternalPackages, ['redis']);
  assert.equal(node.transpilePackages, undefined);
});

test('Turbopack forwards only runtime exports of TypeScript roots and preserves subpaths', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await appFixture(t);
  await esmFixture(root);
  const config = configure({ root, overrides: esmOverrides });
  const [entry] = config.turbopack.rules[turboGlob('redis')].loaders;
  const dir = join(root, 'node_modules/redis/src');
  for (const file of ['index.ts', 'helper.ts']) {
    const resourcePath = join(dir, file);
    const contents = await readFile(resourcePath, 'utf8');
    const output = require(entry.loader).call(
      { resourcePath, getOptions: () => entry.options },
      contents,
    );
    if (file === 'helper.ts') {
      assert.equal(output, contents);
    } else {
      // Node.js disallows type stripping within node_modules. Execute the
      // generated JS in the same directory to exercise its relative import.
      const js = join(dir, 'output.mjs');
      await writeFile(js, output);
      assert.deepEqual({ ...(await import(pathToFileURL(js).href)) }, { client: 'worker' });
    }
  }
});

test('overrides undo default externalization and reject explicit conflicts', (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const options = { overrides: { bcrypt: './fallback.cjs' } };
  const config = configure(options, { transpilePackages: ['consumer'] });
  assert.ok(config.transpilePackages.includes('consumer'));
  assert.ok(config.transpilePackages.includes('bcrypt'));
  assert.throws(
    () => configure(options, { serverExternalPackages: ['bcrypt'] }),
    /Remove bcrypt from serverExternalPackages/,
  );
});

test('Upwind and Phinbel preserve the project webpack hook and compose on the server', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '', UPWIND_BUILD_TARGET: '' });
  assert.deepEqual(configure({ registry: false }), {});
  const projectDir = await appFixture(t);
  const first = {};
  const config = {
    experimental: {},
    webpack() {
      assert.equal(this, config);
      return { plugins: [first] };
    },
  };
  const host = createAdapter({ plugins: [phinbel()] });
  await host.modifyConfig(config, { ...context, projectDir });
  assert.deepEqual(config.webpack({}, { isServer: false }).plugins, [first]);
  assert.deepEqual(config.webpack({}, { isServer: true, dev: true }).plugins, [first]);
  const base = { output: { path: join(projectDir, '.next/server/chunks') } };
  const { plugins } = config.webpack(base, { isServer: true, nextRuntime: 'nodejs' });
  assert.equal(plugins[0], first);
  assert.equal(plugins.length, 3);
  assert.equal(typeof plugins[1].apply, 'function');
  const hooks = [];
  plugins[2].apply({ hooks: { emit: { tap: (name) => hooks.push(name) } } });
  assert.deepEqual(hooks, ['UpwindServerChunks']);
});

test('the plugin obeys the Upwind target and phase even when the environment disagrees', async (t) => {
  t.mock.property(process, 'env', {
    ...process.env,
    TURBOPACK: '1',
    UPWIND_BUILD_TARGET: 'cloudflare',
  });
  const projectDir = await appFixture(t);
  await writeFile(
    join(projectDir, 'phinbel.config.ts'),
    "throw new Error('Unexpected config load')",
  );
  const dev = { ...context, projectDir, phase: 'phase-development-server' };
  assert.deepEqual(configure({}, {}, dev), {});
  assert.deepEqual(configure({}, {}, { ...context, projectDir, target: 'node' }), {});
  process.env.UPWIND_BUILD_TARGET = 'node';
  assert.ok(entryRule(configure().turbopack.rules, glob));
});

async function buildNext(t, root, bundler, options, config = {}) {
  const useConfig = bundler === 'turbopack';
  if (useConfig) {
    await writeFile(
      join(root, 'phinbel.config.ts'),
      `
        const options: Record<string, unknown> = ${JSON.stringify(options)}
        export default options
      `,
    );
  }
  await writeFile(
    join(root, 'adapter.mjs'),
    `
      import { createAdapter } from '@stayingupwind/adapter'
      import phinbel from 'phinbel/upwind'
      export default createAdapter({ plugins: [phinbel(${useConfig ? '' : JSON.stringify(options)})] })
    `,
  );
  await writeFile(
    join(root, 'next.config.mjs'),
    `
      import { createRequire } from 'node:module'
      export default {
        adapterPath: createRequire(import.meta.url).resolve('./adapter.mjs'),
        ...${JSON.stringify({ ...config, experimental: { cpus: 1, ...config.experimental } })}
      }
    `,
  );
  await runNextBuild(t, root, bundler);
}

async function runNextBuild(t, root, bundler) {
  await promisify(execFile)(
    process.execPath,
    [require.resolve('next/dist/bin/next'), 'build', root, '--' + bundler],
    {
      // Run from the workspace, as with next build apps/web.
      cwd: process.cwd(),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', UPWIND_TELEMETRY_DISABLED: '1' },
      maxBuffer: 2 ** 22,
      signal: t.signal,
    },
  );
}

const clientOverrides = {
  'client-widget': './widget.js',
  'widget-label': './worker-label.mjs',
};

async function clientFixture(root, page) {
  await mkdir(join(root, 'app'));
  await writeFile(
    join(root, 'app/layout.js'),
    `
      import label from 'widget-label'
      export default function Layout({ children }) {
        return <html><body><strong>{label()}</strong>{children}</body></html>
      }
    `,
  );
  await writeFile(join(root, 'app/page.js'), page);
  // The same plain helper belongs to the server layout and the widget's
  // client graph. Only the widget declares the client boundary.
  const helper = join(root, 'node_modules/widget-label');
  await mkdir(helper, { recursive: true });
  await writeFile(join(helper, 'package.json'), '{"name":"widget-label","main":"index.mjs"}');
  await writeFile(join(helper, 'index.mjs'), "export default () => 'original-helper'");
  await writeFile(join(root, 'worker-label.mjs'), "export default () => 'worker-helper'");
  const widget = join(root, 'node_modules/client-widget');
  await mkdir(widget, { recursive: true });
  await writeFile(join(widget, 'package.json'), '{"name":"client-widget","main":"index.js"}');
  const component = (marker) => `
    import { createElement, useState } from 'react'
    import helper from 'widget-label'
    export default function Widget() {
      const [label] = useState('${marker}')
      return createElement('div', null,
        createElement('span', null, label),
        createElement('em', null, helper()),
      )
    }
  `;
  await writeFile(join(widget, 'index.js'), `'use client';${component('original-widget')}`);
  await writeFile(join(root, 'widget.js'), component('replacement-widget'));
}

async function checkClientPage(root) {
  const server = join(root, '.next/server');
  const page = (await readdir(server, { recursive: true })).find((file) =>
    file.endsWith('index.html'),
  );
  assert.ok(page, 'Next.js prerendered the App Router page');
  const html = await readFile(join(server, page), 'utf8');
  assert.match(html, /<span>original-widget<\/span>/);
  assert.doesNotMatch(html, /replacement-widget/);
  assert.match(html, /<em>original-helper<\/em>/);
  assert.match(html, /<strong>worker-helper<\/strong>/);

  const chunks = join(root, '.next/static');
  const scripts = (await readdir(chunks, { recursive: true })).filter((file) =>
    file.endsWith('.js'),
  );
  const client = await Promise.all(scripts.map((file) => readFile(join(chunks, file), 'utf8')));
  assert.ok(client.some((code) => code.includes('original-widget')));
  assert.ok(client.every((code) => !code.includes('replacement-widget')));
  assert.ok(client.some((code) => code.includes('original-helper')));
  assert.ok(client.every((code) => !code.includes('worker-helper')));
  return html;
}

// Cache Components is incompatible with the Edge runtime in the route fixture.
test(
  'next build --turbopack preserves client boundaries and refreshes cached conditional overrides',
  {
    skip: !runBuilds,
    timeout: 480_000,
  },
  async (t) => {
    const root = await appFixture(t);
    await clientFixture(
      root,
      `
        import Widget from 'client-widget'
        import condition from 'condition-probe'
        import value from 'conditional-dep'
        import bundled from 'module-probe'
        import selected from 'module-dep'
        import extension from 'extension-probe'
        import entry from 'extension-dep'
        import sibling from 'extension-dep/helper.js'
        export default function Page() {
          return <main>
            <Widget /><p>{condition}</p><p>{value}</p>
            <p>{bundled}</p><p>{selected}</p>
            <p>{extension}</p><p>{entry}</p><p>{sibling}</p>
          </main>
        }
      `,
    );
    // Each control package proves that Next selected the branch in question.
    for (const [name, condition] of [
      ['conditional-dep', 'next-js'],
      ['condition-probe', 'next-js'],
      ['module-dep', 'module'],
      ['module-probe', 'module'],
    ]) {
      const dir = join(root, 'node_modules', name);
      await mkdir(dir);
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ name, exports: { [condition]: './next.mjs', default: './default.mjs' } }),
      );
      await writeFile(join(dir, 'next.mjs'), `export default '${name}-${condition}'`);
      await writeFile(join(dir, 'default.mjs'), `export default '${name}-default'`);
    }
    // Next transpiles both packages, but Phinbel only overrides extension-dep.
    for (const name of ['extension-dep', 'extension-probe']) {
      const dir = join(root, 'node_modules', name);
      await mkdir(dir);
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name, main: './index' }));
      await writeFile(join(dir, 'index.ts'), `export default '${name}-ts'`);
      await writeFile(join(dir, 'index.js'), `export default '${name}-js'`);
    }
    await writeFile(join(root, 'node_modules/extension-dep/helper.js'), "export default 'helper'");
    const target = join(root, 'node_modules/worker-adapter');
    await mkdir(target);
    for (const version of ['v1', 'v2']) {
      await writeFile(join(target, version + '.js'), `export default 'worker-${version}'`);
    }
    const selectWorker = (version) =>
      writeFile(
        join(target, 'package.json'),
        JSON.stringify({
          name: 'worker-adapter',
          type: 'module',
          exports: { workerd: `./${version}.js`, default: './v1.js' },
        }),
      );
    await selectWorker('v1');
    await writeFile(join(root, 'bundled.mjs'), "export default 'module-override'");
    await writeFile(join(root, 'extension.mjs'), "export default 'extension-override'");
    await buildNext(
      t,
      root,
      'turbopack',
      {
        registry: false,
        overrides: {
          ...clientOverrides,
          'conditional-dep': 'worker-adapter',
          'extension-dep': './extension.mjs',
          'module-dep': './bundled.mjs',
        },
      },
      {
        cacheComponents: true,
        partialPrefetching: true,
        experimental: { turbopackFileSystemCacheForBuild: true },
        transpilePackages: ['extension-probe', 'module-probe'],
      },
    );
    const html = await checkClientPage(root);
    assert.match(html, /<p>condition-probe-next-js<\/p>/);
    assert.match(html, /<p>worker-v1<\/p>/);
    assert.doesNotMatch(html, /conditional-dep-(next-js|default)/);
    assert.match(html, /<p>module-probe-module<\/p><p>module-override<\/p>/);
    assert.match(html, /<p>extension-probe-ts<\/p>/);
    assert.match(html, /<p>extension-override<\/p><p>helper<\/p>/);

    // Reuse the production cache with both files intact. Only package.json changes.
    await selectWorker('v2');
    await runNextBuild(t, root, 'turbopack');
    const rebuilt = await checkClientPage(root);
    assert.match(rebuilt, /<p>worker-v2<\/p>/);
    assert.doesNotMatch(rebuilt, /worker-v1/);
  },
);

// A throwing entry makes a missed rewrite fail during static generation.
// This uses the real JS fallback and the Upwind adapter.
for (const bundler of ['turbopack', 'webpack']) {
  test(
    `next build --${bundler} hands the rewritten server route to Upwind`,
    {
      skip: !runBuilds,
      timeout: 240_000,
    },
    async (t) => {
      const root = await appFixture(t);
      await esmFixture(root);
      await driverFixture(root);
      const consumer = join(root, 'node_modules/consumer');
      const dep = join(consumer, 'node_modules/fast-crc32c');
      await mkdir(join(dep, 'impls'), { recursive: true });
      await writeFile(
        join(consumer, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            'fast-crc32c': '2.0.0',
            bcrypt: '6.0.0',
            'crc-native': '1.1.9',
            '@node-rs/crc32': '1.10.8',
            'custom-driver': '1.0.0',
          },
        }),
      );
      await writeFile(
        join(consumer, 'index.js'),
        "module.exports = [require('fast-crc32c'), require('bcrypt'), require('crc-native'), require('@node-rs/crc32'), require('custom-driver')]",
      );
      const external = join(root, 'node_modules/bcrypt');
      await mkdir(external);
      await writeFile(
        join(external, 'package.json'),
        JSON.stringify({
          name: 'bcrypt',
          version: '6.0.0',
          main: 'index.js',
        }),
      );
      await writeFile(join(external, 'index.js'), "throw new Error('Next externalized bcrypt')");
      await writeFile(join(root, 'fallback.cjs'), "module.exports = 'override'");
      await writeFile(
        join(dep, 'package.json'),
        JSON.stringify({
          name: 'fast-crc32c',
          version: '2.0.0',
          main: 'loader.js',
        }),
      );
      await writeFile(
        join(dep, 'loader.js'),
        "throw new Error('Phinbel missed the transitive dependency')",
      );
      await writeFile(
        join(dep, 'impls/js_crc32c.js'),
        await readFile(require.resolve('fast-crc32c/impls/js_crc32c.js')),
      );
      // Exercise a real Edge compilation. The unresolved imports are only
      // reachable if Next keeps an original entry instead of the override.
      const edge = join(root, 'node_modules/edge-dep');
      await mkdir(edge);
      await writeFile(
        join(edge, 'package.json'),
        JSON.stringify({
          name: 'edge-dep',
          exports: { 'edge-light': './edge.mjs', default: './node.mjs' },
        }),
      );
      for (const file of ['edge.mjs', 'node.mjs']) {
        await writeFile(
          join(edge, file),
          "import './must-be-replaced.js'; export default 'original'",
        );
      }
      await writeFile(join(root, 'edge-worker.mjs'), "export default 'phinbel-edge-replacement'");
      const overrides = {
        bcrypt: './fallback.cjs',
        'edge-dep': './edge-worker.mjs',
        ...esmOverrides,
      };
      // Exercise both the App Router and Pages Router Edge compilers.
      const edgeCompression = `
        import { gzipSync, ZipEntry, ZipBuffer } from 'node:zlib'
        import { isLatin1, Buffer as Bytes } from 'node:buffer'
        import { createInterface, promises } from 'node:readline'
        import { createInterface as question } from 'node:readline/promises'
        import { gunzipSync, createZipArchiveSync } from 'zlib'
        import { fromSync, pullSync, bytesSync, textSync } from 'node:stream/iter'
        import { compressGzipSync, decompressGzipSync } from 'node:zlib/iter'
        const entry = ZipEntry.createSync('edge', gunzipSync(gzipSync('edge')))
        const zip = new ZipBuffer(bytesSync(fromSync(createZipArchiveSync([entry]))))
        const stream = pullSync(zip.get('edge').contentSync(), compressGzipSync(), decompressGzipSync())
        if (textSync(stream) !== 'edge') throw new Error('Edge compression failed')
        if (!isLatin1('é') || Bytes.stringLength(Bytes.from('🍵')) !== 2) throw new Error('Edge Buffer failed')
        if (promises.createInterface !== question || !createInterface) throw new Error('Edge readline failed')
      `;
      if (bundler === 'turbopack') {
        await mkdir(join(root, 'app/edge'), { recursive: true });
        await writeFile(
          join(root, 'app/edge/route.js'),
          `
          import value from 'edge-dep'
          ${edgeCompression}
          export const runtime = 'edge'
          export function GET() { return new Response(value) }
        `,
        );
      } else {
        await clientFixture(
          root,
          "import Widget from 'client-widget'; export default function Page() { return <Widget /> }",
        );
        Object.assign(overrides, clientOverrides);
        await mkdir(join(root, 'pages/api'), { recursive: true });
        await writeFile(
          join(root, 'pages/api/edge.js'),
          `
          import value from 'edge-dep'
          ${edgeCompression}
          export const config = { runtime: 'edge' }
          export default function handler() { return new Response(value) }
        `,
        );
      }
      await legacyXz(root);
      const missing = join(root, 'missing/node_modules/node-liblzma');
      await mkdir(missing, { recursive: true });
      await writeFile(
        join(missing, 'package.json'),
        JSON.stringify({
          name: 'node-liblzma',
          version: '0.4.3',
          main: './lib/XzStream.js',
        }),
      );
      await writeFile(
        join(root, 'missing/use.mjs'),
        `
        import { xzSync, unxzSync } from 'node-liblzma'
        export default () => unxzSync(xzSync('restored')).toString()
      `,
      );
      await mkdir(join(root, 'app/checksum'), { recursive: true });
      await writeFile(
        join(root, 'app/checksum/route.js'),
        `
      import pair from 'consumer'
      import legacy from '../../legacy/use.cjs'
      import restored from '../../missing/use.mjs'
      import bigint, { toBigIntBE } from '@vekexasia/bigint-buffer2'
      import { toBufferBE } from '@trufflesuite/bigint-buffer'
      import { toBase64 } from '@smithy/util-base64'
      import { toUtf8 } from '@smithy/util-utf8'
      import { fromUtf8 } from '@aws-sdk/util-utf8-node'
      import { fromString } from '@smithy/util-buffer-from'
      import { decodeStrict } from 'base64-url'
      import crc from 'buffer-crc32'
      import server from 'server-dep'
      import extra from 'server-dep/extra'
      import { value } from 'named-dep'
      import { child } from 'named-dep/child.js'
      import invoke from 'typed-cjs'
      import { client } from 'redis'
      import { helper } from 'redis/helper'
      import { Client } from '@upstash/qstash'
      import SftpClient from 'ssh2-sftp-client'
      import { xzSync, unxzSync } from 'node-liblzma'
      import { gzipSync, gunzipSync } from 'node:zlib'
      export const dynamic = 'force-static'
      export function GET() {
        const checksum = pair[0].calculate('123456789')
        const bytes = bigint.toBufferBE(BigInt(checksum), 4)
        const direct = pair[2].crc32(Buffer.from('123456789'))
        const adapted = pair[3].crc32c('56789', pair[3].crc32c('1234'))
        // The published JS fallback keeps the high byte. Only the adapter
        // gives us the native result with this width.
        if (toBufferBE(0x1234n, 1)[0] !== 0x34) throw new Error('Missing BigInt adapter')
        if (legacy !== 'legacy-xz') throw new Error('Wrong XZ package')
        if (restored() !== 'restored') throw new Error('Missing historical XZ adapter')
        return new Response([
          toBigIntBE(bytes).toString(16), bigint.getImplementation(), pair[1],pair[4],
          direct.toString(16), adapted.toString(16), toBase64(toUtf8(fromUtf8('☕'))),
          server, value, extra, client, helper, child, invoke(),
          typeof new Client({ token: 'fixture' }).publishJSON, new SftpClient().version,
          gunzipSync(gzipSync(unxzSync(xzSync('worker')))).toString(),
          crc(fromString(decodeStrict('MTIzNDU2Nzg5'))).toString('hex')
        ].join(':'))
      }
    `,
      );
      await buildNext(t, root, bundler, {
        overrides,
        registry: { ...defaultRegistry, rules: [...defaultRegistry.rules, driverRule] },
      });
      if (bundler === 'webpack') await checkClientPage(root);
      const server = join(root, '.next/server');
      const body = (await readdir(server, { recursive: true })).find((file) =>
        file.endsWith('checksum.body'),
      );
      assert.ok(body, 'Next.js generated the checksum route');
      assert.equal(
        await readFile(join(server, body), 'utf8'),
        'e3069283:js:override:portable:cbf43926:e3069283:4piV:server:named:extra:worker:helper:child:invoked:function:13.0.1:worker:cbf43926',
      );
      const bundle = JSON.parse(await readFile(join(root, '.arkor/bundle.json'), 'utf8'));
      assert.ok(Object.keys(bundle.functions).length);
    },
  );
}
