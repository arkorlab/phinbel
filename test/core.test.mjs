import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import enhancedResolve from 'enhanced-resolve';
import { createResolver, resolveWorker, rules, validateOptions } from 'phinbel/core';

import { rendering } from './fixtures/rendering/resolve.mjs';

const require = createRequire(import.meta.url);
const importer = import.meta.filename;
const crc = 'fast-crc32c';

test('a missing XZ root is recovered only for the original manifest and importer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-xz-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'node-liblzma';
  const dir = join(root, 'node_modules', name);
  const caller = join(root, 'caller.js');
  const file = join(dir, 'package.json');
  const entry = join(dir, 'lib/XzStream.js');
  const manifest = { name, version: '0.4.1-rc7', main: './lib/XzStream.js' };
  await mkdir(dirname(entry), { recursive: true });
  const install = (changes) => writeFile(file, JSON.stringify({ ...manifest, ...changes }));
  const onFinding = () => assert.fail('unrelated import');
  const adapter = require.resolve('../dist/adapters/xz/legacy.cjs');
  const resolve = (options, kind = 'import', deps) =>
    createResolver(options).resolve(name, caller, null, kind, deps);
  await install({});
  for (const kind of ['import', 'require']) {
    const deps = { fileDependencies: new Set(), missingDependencies: new Set() };
    assert.equal(resolve({ nodeCompat: false, mode: 'strict' }, kind, deps), adapter);
    assert.ok(deps.fileDependencies.has(file));
    assert.ok(deps.fileDependencies.has(adapter));
    assert.ok(deps.missingDependencies.has(entry));
    assert.equal(resolve({ registry: { builtins: [name] } }, kind), adapter);
  }
  for (const settings of [{ registry: false }, { mode: 'audit' }, { exclude: [name] }])
    assert.equal(resolve({ ...settings, onFinding }), undefined);
  const other = join(root, 'other.js');
  await writeFile(other, 'module.exports = {}');
  assert.equal(resolve({ root, overrides: { [name]: './other.js' } }), other);
  assert.equal(createResolver().resolve(name, caller, other), undefined);
  assert.equal(createResolver().resolve(name + '/lib/XzStream.js', caller, null), undefined);
  for (const altered of [
    { name: 'another-package' },
    { version: '0.4.1-rc10' },
    { main: './lib/lzma.js' },
    { main: './wrong.js' },
    { module: './other.mjs' },
    { type: 'module' },
    { browser: false },
    { exports: { '.': './worker.js' } },
  ]) {
    await install(altered);
    assert.equal(resolve({ onFinding }), undefined, JSON.stringify(altered));
  }
  await install({});
  await writeFile(entry, "module.exports = 'repaired'");
  assert.equal(resolve({ onFinding }), undefined);
  const plain = createResolver({ nodeCompat: false, mode: 'strict' });
  assert.equal(plain.transform(entry, "module.exports = 'repaired'"), undefined);
  assert.equal(plain.transform(entry, "// require('../build/Release/node_libxz.node')"), undefined);
  assert.equal(
    createResolver().resolve(name, caller, entry, 'import', {
      importCommonJS: () => assert.fail('Use the custom entry unchanged'),
    }),
    undefined,
  );
  const generated =
    "var liblzma;\nliblzma = require('../build/Release/node_libxz.node');\nexports.xz = liblzma;";
  await writeFile(entry, generated);
  assert.throws(() => plain.transform(entry, generated), /nodejs_compat/);
  const resolver = createResolver({ nodeCompat: true });
  const result = resolver.transform(entry, generated);
  assert.match(result, /xz\/binding\.js/);
  assert.doesNotMatch(result, /node_libxz\.node/);
  assert.equal(resolver.transform(entry, result), undefined);
  assert.equal(
    resolver.resolve(name, caller, entry, 'import', {
      importCommonJS(file, names) {
        assert.ok(names.includes('xzSync'));
        return file;
      },
    }),
    entry,
  );
});

function replacement(dir, rule) {
  if (rule.strategy === 'package') return require.resolve(rule.replacement);
  if (rule.strategy === 'adapter') return require.resolve('../dist/' + rule.replacement);
  return join(dir, rule.replacement);
}

test('pinned package roots resolve to the registered implementations', () => {
  const resolver = createResolver();
  const { dependencies, devDependencies } = require('../package.json');
  // Some browser mappings distinguish bundlers that set the module
  // condition from hosts requesting the browser's default CommonJS entry.
  const browserDefault = enhancedResolve.create.sync({
    conditionNames: ['browser', 'require'],
    mainFields: ['browser', 'main'],
  });
  for (const name of new Set(rules.map((rule) => rule.name))) {
    const context = name === 'sass' ? rendering : import.meta;
    const version =
      dependencies[name] ??
      devDependencies[name] ??
      require('./fixtures/rendering/package.json').devDependencies[name];
    // Keep the legacy native bigint-buffer addon out of the development install.
    if (name === 'bigint-buffer') continue;
    // Node resolves pnpm links for a module, but findPackageJSON keeps the link.
    const dir = dirname(realpathSync(findPackageJSON(name, context.url)));
    const roots = new Set([
      createRequire(context.url).resolve(name),
      fileURLToPath(context.resolve(name)),
      resolveWorker(context.dirname, name, 'import'),
      resolveWorker(context.dirname, name, 'require'),
    ]);
    const matches = rules.filter((rule) => rule.name === name && rule.version === version);
    assert.ok(matches.length, name);
    if (matches.some((rule) => rule.preferNode)) {
      roots.add(browserDefault(context.dirname, name));
    }
    for (const rule of matches) {
      const entry = join(dir, rule.entry);
      const target = replacement(dir, rule);
      assert.ok(roots.has(entry), entry);
      assert.equal(resolver.resolve(name, importer, entry), target);
      assert.equal(resolver.resolveEntry(entry), target);
      assert.equal(resolver.resolve(name, importer, target), undefined);
      assert.equal(resolver.resolveEntry(target), undefined);
      assert.equal(resolver.resolve(name + '/' + rule.entry, importer, entry), undefined);
      assert.equal(resolver.resolve(name, importer, entry + '?raw'), undefined);
      const excluded = createResolver({ exclude: [name] });
      assert.equal(excluded.resolve(name, importer, entry), undefined);
      assert.equal(excluded.resolveEntry(entry), undefined);
    }
  }
  assert.equal(resolver.resolve(crc, importer, require.resolve('bufferutil')), undefined);
  assert.equal(resolver.resolve(crc, importer, '\0virtual'), undefined);
});

test('each nested version selects only its own entries and respects runtime requirements', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consumer = join(root, 'node_modules', 'consumer');
  const entrypoint = join(consumer, 'index.js');
  const events = [];
  const resolver = createResolver({ mode: 'strict', onFinding: (event) => events.push(event) });
  const web = createResolver({ mode: 'strict', nodeCompat: false });
  const keys = new Set();
  for (const rule of rules) {
    const { name, version, entry, strategy } = rule;
    const key = name + '@' + version + '/' + entry;
    assert.ok(!keys.has(key), key);
    keys.add(key);
    const dir = join(consumer, 'node_modules', name);
    const file = join(dir, entry);
    const target = replacement(dir, rule);
    const manifest = join(dir, 'package.json');
    for (const path of strategy === 'bundled' ? [file, target] : [file]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '');
    }
    await writeFile(manifest, JSON.stringify({ name, version, main: entry }));
    assert.equal(resolver.resolve(name, entrypoint, file), target, key);
    assert.equal(events.pop()?.version, version);
    assert.equal(resolver.resolveEntry(file), target, key);
    assert.equal(resolver.resolve(name, entrypoint, join(dir, 'other.js')), undefined, key);
    if (rule.needsBuffer || rule.needsStream) {
      assert.throws(() => web.resolve(name, entrypoint, file), /nodejs_compat/, key);
    } else {
      assert.equal(web.resolve(name, entrypoint, file), rule.preferNode ? undefined : target, key);
    }
    await writeFile(manifest, JSON.stringify({ name, version: version + '-untested' }));
    if (rule.unverifiedReason) {
      assert.throws(
        () => resolver.resolve(name, entrypoint, file),
        { message: new RegExp('untested') },
        key,
      );
      assert.equal(events.pop()?.action, 'unsupported', key);
    } else {
      assert.equal(resolver.resolve(name, entrypoint, file), undefined, key);
      assert.equal(events.pop()?.action, 'skip', key);
    }
  }
});

test('Smithy uses the serde version installed beside each copy of util-utf8', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resolver = createResolver({ root });
  const name = '@smithy/util-utf8';
  const rows = rules.filter((r) => r.name === name && r.version === '4.3.0');
  assert.equal(rows.length, 2);
  for (const version of ['3.24.0', '3.26.0', '3.27.0', '3.44.0']) {
    const modules = join(root, version, 'node_modules');
    const pkg = join(modules, name);
    const core = join(modules, '@smithy/core');
    await mkdir(pkg, { recursive: true });
    await mkdir(core);
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version: '4.3.0' }));
    const manifest = join(core, 'package.json');
    await writeFile(manifest, JSON.stringify({ name: '@smithy/core', version }));
    for (const row of rows) {
      const file = join(pkg, row.entry);
      const dependencies = { fileDependencies: new Set() };
      const target = resolver.resolve(name, importer, file, undefined, dependencies);
      assert.ok(dependencies.fileDependencies.has(manifest));
      assert.equal(resolver.resolveEntry(file), target);
      const { toUint8Array } = require(target);
      const preserves = version === '3.27.0' || version === '3.44.0';
      for (const input of [Uint8Array.of(1, 2, 3, 4), Buffer.of(1, 2, 3, 4)]) {
        const bytes = input.subarray(1, 3);
        const view = toUint8Array(bytes);
        assert.equal(view === bytes, preserves);
        assert.equal(Buffer.isBuffer(view), preserves && Buffer.isBuffer(bytes));
        assert.equal(view.buffer, bytes.buffer);
        assert.equal(view.byteOffset, bytes.byteOffset);
        assert.deepEqual([...view], [2, 3]);
      }
    }
  }
});

test('built-in dependencies and adapters are independent of the application root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shadow = join(root, 'node_modules', 'crc-universal');
  await mkdir(shadow, { recursive: true });
  await writeFile(join(shadow, 'fallback.js'), 'throw new Error("wrong package")');
  await writeFile(join(root, 'override.cjs'), '');
  const events = [];
  for (const [name, target] of [
    ['crc-native', require.resolve('crc-universal/fallback.js')],
    ['@node-rs/crc32', require.resolve('../dist/adapters/crc.cjs')],
  ]) {
    const audit = createResolver({ root, mode: 'audit', onFinding: (event) => events.push(event) });
    assert.equal(audit.resolve(name, importer), undefined);
    assert.equal(events.pop()?.replacement, target);
    const overrides = { [name]: './override.cjs' };
    assert.equal(
      createResolver({ root, overrides }).resolve(name, importer),
      join(root, 'override.cjs'),
    );
    assert.equal(
      createResolver({ root, overrides, exclude: [name] }).resolve(name, importer),
      undefined,
    );
  }
});

test('strict mode rejects fallback loaders that need a global Buffer', () => {
  const resolver = createResolver({ mode: 'strict', nodeCompat: false });
  for (const name of ['fast-crc32c', '@chainsafe/fast-crc32c', 'keccak']) {
    assert.throws(() => resolver.resolve(name, importer), /Buffer/);
  }
});

test('exclude takes priority, audit reports without redirecting, strict rejects incompatible settings', () => {
  const events = [];
  const onFinding = (event) => events.push(event);
  const disabled = createResolver({
    exclude: [crc],
    overrides: { [crc]: './missing.js' },
    onFinding,
  });
  assert.equal(disabled.resolve(crc, importer), undefined);
  assert.equal(events.length, 0);
  assert.equal(createResolver({ mode: 'audit', onFinding }).resolve(crc, importer), undefined);
  assert.equal(events[0].replacement, require.resolve(crc + '/impls/js_crc32c.js'));
  assert.equal(createResolver({ nodeCompat: false, onFinding }).resolve(crc, importer), undefined);
  assert.equal(events[1].action, 'unsupported');
  assert.throws(
    () => createResolver({ overrides: { [crc]: './missing.js' } }).resolve(crc, importer),
    /missing/,
  );
});

test('invalid configuration fails before traversing any input', () => {
  for (const bad of [
    null,
    [],
    'wrong',
    { mode: 'permissive' },
    { exclude: [123] },
    { environments: 1 },
    { nodeCompat: 'off' },
    { overides: {} },
    { overrides: { 'node:fs': './other.js' } },
    { overrides: { a: 'a' } },
    { overrides: { a: null } },
    { onFinding: 'log' },
  ]) {
    assert.throws(() => validateOptions(bad), TypeError);
  }
});

test('overrides reject resource queries and fragments on the replacement', () => {
  for (const target of ['./src/index.ts?raw', './src/index.ts#fragment']) {
    const resolver = createResolver({ overrides: { legacy: target } });
    assert.throws(() => resolver.resolve('legacy', importer, null), /Cannot replace legacy/);
  }
});

test('unrelated unresolved Worker imports still need explicit overrides', () => {
  const events = [];
  const options = {
    overrides: { legacy: './src/index.ts' },
    onFinding: (event) => events.push(event),
  };
  const resolver = createResolver(options);
  assert.equal(resolver.resolve(crc, importer, null), undefined);
  assert.equal(resolver.resolve('legacy', importer, null), require.resolve('../src/index.ts'));
  assert.equal(events.length, 1);
  assert.equal(events[0].version, 'unknown');
  assert.equal(events[0].resolved, undefined);
  assert.equal(
    createResolver({ ...options, mode: 'audit' }).resolve('legacy', importer, null),
    undefined,
  );
  assert.equal(events.length, 2);
  assert.equal(
    createResolver({ ...options, exclude: ['legacy'] }).resolve('legacy', importer, null),
    undefined,
  );
  assert.equal(events.length, 2);
});

test('only verified broken roots can recover after a failed host lookup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-roots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const caller = join(root, 'worker.js');
  const resolve = createResolver().resolve;
  for (const manifest of [
    {
      name: 'bigint-buffer',
      version: '0.1.2',
      main: 'dist/node.js',
      browser: { 'dist/node.js': 'dist/browser.js' },
    },
    ...['@aws-sdk/util-base64-node', '@aws-sdk/util-buffer-from', '@aws-sdk/util-utf8-node'].map(
      (name) => ({
        name,
        version: '1.0.0-gamma.3',
        main: './dist/cjs/index.js',
        module: './dist/es/index.js',
      }),
    ),
    {
      name: 'node-liblzma',
      version: '2.0.3',
      main: './lib/lzma.js',
      type: 'module',
      exports: { '.': { import: './lib/lzma.js' } },
    },
  ]) {
    const { name, main } = manifest;
    const dir = join(root, 'node_modules', name);
    const file = join(dir, main);
    const save = (patch) =>
      writeFile(join(dir, 'package.json'), JSON.stringify({ ...manifest, ...patch }));
    const probe = (options) => createResolver(options).resolve(name, caller, null, 'require');
    assert.equal(probe(), undefined);
    await mkdir(dirname(file), { recursive: true });
    await save();
    assert.equal(probe(), undefined);
    await writeFile(file, '');
    const expected = name === 'node-liblzma' ? realpathSync(file) : resolve(name, caller, file);
    assert.ok(expected);
    assert.equal(probe(), expected);
    // Optional recovery must leave malformed manifests to the host, and
    // pick up a repaired package on the next lookup.
    await writeFile(join(dir, 'package.json'), '{');
    assert.equal(probe(), undefined);
    await save();
    assert.equal(probe(), expected);
    // A nested package scope can fail when the real entry is verified.
    const nested = join(dirname(file), 'package.json');
    await writeFile(nested, '{');
    assert.equal(probe(), undefined);
    await rm(nested);
    assert.equal(probe(), expected);
    assert.equal(resolve(name + '/other', caller, null, 'require'), undefined);
    assert.equal(resolve(name, caller, '\0virtual', 'require'), undefined);
    assert.equal(probe({ mode: 'audit' }), undefined);
    assert.equal(probe({ exclude: [name] }), undefined);
    assert.equal(probe({ registry: false }), undefined);
    assert.equal(
      probe({ overrides: { [name]: './src/index.ts' } }),
      require.resolve('../src/index.ts'),
    );
    await save({ version: '99.0.0' });
    assert.equal(probe(), undefined);
    await save({ name: 'another' });
    assert.equal(probe(), undefined);
    await save({ exports: { '.': { import: main, require: null } } });
    assert.equal(probe(), undefined);
    await save();
    if (manifest.module) {
      const esm = join(dir, manifest.module);
      await mkdir(dirname(esm));
      await writeFile(esm, '');
    } else if (manifest.browser) {
      await save({ browser: { './dist/node.js': './dist/browser.js' } });
    } else {
      assert.equal(resolve(name, caller, null, 'import'), undefined);
      await save({ type: 'commonjs' });
    }
    assert.equal(probe(), undefined);
  }
});

test('recovery for broken historical roots requires the published defect and a real JS file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-historical-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const caller = join(root, 'consumer.cjs');
  const browser = { './index.js': './index.browser.js' };
  const entry = {
    browser: './index.browser.js',
    require: './index.cjs',
    import: './index.js',
    types: 'index.d.ts',
  };
  for (const [manifest, fallback, missing] of [
    [
      { name: '@mongodb-js/zstd', version: '2.0.0-alpha.0', main: 'index.js' },
      'lib/index.js',
      ['index.js'],
    ],
    [
      {
        name: 'bigint-buffer',
        version: '0.1.1',
        main: 'build/src/node.js',
        browser: { 'build/src/node.js': 'build/src/browser.js' },
      },
      'build/src/index.js',
      ['build/src/node.js', 'build/src/browser.js'],
    ],
    [
      {
        name: 'nanoid',
        version: '3.1.14',
        type: 'module',
        main: 'index.cjs',
        module: 'index.js',
        browser,
        exports: { '.': entry, 'index.d.ts': 'index.d.ts' },
      },
      'index.browser.js',
      [],
    ],
  ]) {
    const { name, version } = manifest;
    const dir = join(root, 'node_modules', name);
    const file = join(dir, fallback);
    await mkdir(dirname(file), { recursive: true });
    const save = (patch) =>
      writeFile(join(dir, 'package.json'), JSON.stringify({ ...manifest, ...patch }));
    await save();
    const probe = (options, kind = 'require') =>
      createResolver(options).resolve(name, caller, null, kind);
    assert.equal(probe(), undefined);
    await writeFile(file, '');
    const expected = createResolver().resolve(name, caller, file);
    assert.ok(expected, name);
    assert.equal(probe(), expected);
    assert.equal(probe({}, 'import'), expected);
    assert.equal(probe({ mode: 'audit' }), undefined);
    assert.equal(probe({ registry: false }), undefined);
    assert.equal(probe({ exclude: [name] }), undefined);
    assert.equal(createResolver().resolve(name + '/other', caller, null), undefined);
    for (const patch of [
      { version: version + '.9' },
      { name: 'different' },
      { exports: { '.': entry } },
      { main: 'custom.js' },
    ]) {
      await save(patch);
      assert.equal(probe(), undefined);
    }
    await save();
    for (const repaired of missing) {
      const path = join(dir, repaired);
      await writeFile(path, '');
      assert.equal(probe(), undefined);
      await rm(path);
    }
  }
});

test('crypto-random-string recovery requires the exact local browser export and enabled rule', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-string-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'crypto-random-string';
  const caller = join(root, 'consumer', 'index.cjs');
  const dir = join(root, 'consumer', 'node_modules', name);
  await mkdir(dir, { recursive: true });
  const browser = join(dir, 'browser.js');
  const map = { types: './index.d.ts', node: './index.js', browser: './browser.js' };
  const save = (patch = {}) =>
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name, version: '5.0.0', type: 'module', exports: map, ...patch }),
    );
  const probe = (options) => createResolver(options).resolve(name, caller, null, 'import');
  await save();
  assert.equal(probe(), undefined);
  await writeFile(browser, '');
  assert.equal(probe(), realpathSync(browser));
  for (const options of [
    { mode: 'audit' },
    { exclude: [name] },
    { registry: false },
    { registry: { builtins: ['ulid'] } },
  ])
    assert.equal(probe(options), undefined);
  assert.equal(createResolver().resolve(name, caller, join(dir, 'index.js'), 'import'), undefined);
  for (const patch of [
    { version: '5.0.1' },
    { name: 'alias' },
    { exports: { ...map, default: './other.js' } },
    { exports: { ...map, browser: './other.js' } },
    { type: 'commonjs' },
  ]) {
    await save(patch);
    assert.equal(probe(), undefined);
  }
});
