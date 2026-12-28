import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createResolver, rules, validateOptions } from 'phinbel/core';

const require = createRequire(import.meta.url);
const importer = import.meta.filename;
const crc = 'fast-crc32c';

test('registry entries refer to files inside the selected package', () => {
  const resolver = createResolver();
  for (const rule of rules) {
    const dir = dirname(findPackageJSON(rule.name, import.meta.url));
    const entry = join(dir, rule.entry);
    const target = join(dir, rule.replacement);
    const roots = [require.resolve(rule.name), fileURLToPath(import.meta.resolve(rule.name))];
    assert.ok(roots.includes(entry), entry);
    assert.equal(resolver.resolve(rule.name, importer, entry), target);
    assert.equal(resolver.resolveEntry(entry), target);
    assert.equal(resolver.resolve(rule.name, importer, target), undefined);
    assert.equal(resolver.resolveEntry(target), undefined);
    assert.equal(resolver.resolve(rule.name + '/' + rule.entry, importer, entry), undefined);
    assert.equal(resolver.resolve(rule.name, importer, entry + '?raw'), undefined);
    const excluded = createResolver({ exclude: [rule.name] });
    assert.equal(excluded.resolve(rule.name, importer, entry), undefined);
    assert.equal(excluded.resolveEntry(entry), undefined);
  }
  assert.equal(resolver.resolve(crc, importer, require.resolve('bufferutil')), undefined);
  assert.equal(resolver.resolve(crc, importer, '\0virtual'), undefined);
});

test('a nested, unverified release is skipped even if its entry and fallback exist', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consumer = join(root, 'node_modules', 'consumer');
  const events = [];
  const resolver = createResolver({ mode: 'strict', onFinding: (event) => events.push(event) });
  for (const { name, entry, replacement } of rules) {
    const dir = join(consumer, 'node_modules', name);
    for (const path of [entry, replacement]) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), '');
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '99.0.0' }));
    const file = join(dir, entry);
    assert.equal(resolver.resolve(name, join(consumer, 'index.js'), file), undefined);
    assert.equal(events.pop()?.action, 'skip', name);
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

test('only explicit overrides can handle unresolved Worker imports', () => {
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
