import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createResolver, defaultRegistry, defineRegistry, validateOptions } from 'phinbel';
import { rules, unsupported } from 'phinbel/core';
import { defaultRegistry as builtins, getRegistry } from 'phinbel/registry';

const name = '@fixture/lib';
const rule = {
  name,
  version: '1.2.3-rc.1+build.01',
  entry: 'dist/index.mjs',
  replacement: 'js/worker.mjs',
  reason: 'Use the portable implementation.',
};
const cjs = { ...rule, entry: 'dist/index.cjs', replacement: 'js/worker.cjs' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'phinbel-registry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const consumer = join(root, 'node_modules/consumer');
  const pkg = join(consumer, 'node_modules', name);
  const importer = join(consumer, 'index.js');
  const entry = join(pkg, rule.entry);
  const target = join(pkg, rule.replacement);
  const override = join(root, 'override.js');
  for (const dir of ['dist', 'js']) mkdirSync(join(pkg, dir), { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({
      name,
      version: rule.version,
      exports: { import: './' + rule.entry, require: './' + cjs.entry },
    }),
  );
  for (const file of [
    importer,
    entry,
    target,
    join(pkg, cjs.entry),
    join(pkg, cjs.replacement),
    override,
  ])
    writeFileSync(file, '');
  return { root, importer, pkg, entry, target, override };
}

test('the default registry is serializable and keeps the legacy exports', () => {
  assert.equal(builtins, defaultRegistry);
  assert.equal(getRegistry(), defaultRegistry);
  assert.equal(defaultRegistry.rules, rules);
  assert.deepEqual(defaultRegistry.unsupported, Object.fromEntries(unsupported));
  assert.deepEqual(defineRegistry(JSON.parse(JSON.stringify(defaultRegistry))), defaultRegistry);
  assert.deepEqual(getRegistry(false), { rules: [], unsupported: {} });
});

test('built-in integrations survive JSON round trips without allowing arbitrary adapter paths', () => {
  const copy = JSON.parse(JSON.stringify(defaultRegistry));
  const resolver = createResolver({ registry: copy });
  assert.ok(resolver.has('ssh2'));
  assert.ok(resolver.has('node-liblzma'));
  assert.ok(resolver.has('@upstash/qstash'));
  assert.equal(createResolver({ registry: false }).has('ssh2'), false);
  assert.equal(createResolver({ registry: {} }).has('@upstash/qstash'), false);
  const adapter = copy.rules.find((rule) => rule.strategy === 'adapter');
  assert.throws(
    () => defineRegistry({ rules: [{ ...adapter, replacement: 'other.js' }] }),
    TypeError,
  );
  assert.throws(() => defineRegistry({ builtins: ['other'] }), TypeError);
  assert.throws(
    () => defineRegistry({ builtins: ['ssh2'], unsupported: { ssh2: 'disabled' } }),
    TypeError,
  );
});

test('a custom registry selects the actual nested entry and replaces all defaults', (t) => {
  const { importer, pkg, entry, target } = fixture(t);
  const registry = defineRegistry({ rules: [cjs, rule] });
  assert.equal(registry.rules[0].needsBuffer, false);
  const resolver = createResolver({ registry, nodeCompat: false });
  assert.equal(resolver.has('bufferutil'), false);
  assert.equal(resolver.has('sharp'), false);
  assert.equal(resolver.resolve(name, importer), join(pkg, cjs.replacement));
  assert.equal(resolver.resolve(name, importer, entry), target);
  assert.equal(resolver.resolveEntry(entry), target);
  assert.equal(resolver.resolveEntry(join(pkg, cjs.entry)), join(pkg, cjs.replacement));
  assert.equal(resolver.resolveEntry(target), undefined);
  assert.equal(resolver.resolve(name + '/dist/index.mjs', importer, entry), undefined);
  assert.equal(resolver.resolve(name, importer, null), undefined);
  assert.equal(resolver.resolve(name, importer, entry + '?raw'), undefined);
});

test('registry findings respect version, audit, strict and Buffer checks', (t) => {
  const { importer, entry, target } = fixture(t);
  const findings = [];
  const onFinding = (finding) => findings.push(finding);
  const registry = { rules: [{ ...rule }] };
  const resolver = createResolver({ registry, mode: 'audit', onFinding });
  registry.rules[0].version = '1.2.3';
  assert.equal(resolver.resolve(name, importer, entry), undefined);
  assert.equal(findings[0].replacement, target);
  assert.equal(findings[0].reason, rule.reason);
  const other = createResolver({ registry, onFinding });
  assert.equal(other.resolveEntry(entry), undefined);
  assert.equal(findings[1].action, 'skip');
  for (const [registry, message] of [
    [{ rules: [{ ...rule, needsBuffer: true }] }, /Buffer/],
    [{ rules: [{ ...rule, replacement: 'absent.js' }] }, /absent\.js/],
    [{ unsupported: { [name]: 'No Worker implementation' } }, /No Worker implementation/],
  ]) {
    const strict = createResolver({ registry, mode: 'strict', nodeCompat: false });
    assert.throws(() => strict.resolve(name, importer, entry), message);
    assert.throws(() => strict.resolveEntry(entry), message);
  }
});

test('explicit overrides and exclusions take precedence even when automatic checks are off', (t) => {
  const { root, importer, entry, override } = fixture(t);
  for (const registry of [
    false,
    {},
    { rules: [rule] },
    { unsupported: { [name]: 'unsupported' } },
  ]) {
    const options = { root, registry, overrides: { [name]: './override.js' }, mode: 'strict' };
    assert.equal(createResolver({ registry }).has('fast-crc32c'), false);
    const resolver = createResolver(options);
    assert.equal(resolver.resolve(name, importer, entry), override);
    assert.equal(resolver.resolveEntry(entry), override);
    const excluded = createResolver({ ...options, exclude: [name] });
    assert.equal(excluded.resolve(name, importer, entry), undefined);
    assert.equal(excluded.resolveEntry(entry), undefined);
  }
});

test('a replacement cannot trigger another rule in the same package version', () => {
  const next = { ...rule, entry: rule.replacement, replacement: 'other.js' };
  assert.throws(() => defineRegistry({ rules: [next, rule] }), /also an entry/);
  assert.throws(
    () => defineRegistry({ rules: [rule, { ...next, replacement: rule.entry }] }),
    /also an entry/,
  );
  assert.doesNotThrow(() => defineRegistry({ rules: [rule, { ...next, version: '2.0.0' }] }));
});

test('invalid registry shapes and conflicting decisions fail before traversal', () => {
  assert.throws(() => defineRegistry(false), TypeError);
  for (const registry of [
    true,
    null,
    'https://example.com/rules.json',
    () => ({}),
    [],
    new Map(),
    { rule: [] },
    { rules: {} },
    { rules: [null] },
    { rules: [{}] },
    { rules: [{ ...rule, typo: true }] },
    { rules: [{ ...rule, needsBuffer: 'true' }] },
    { rules: [{ ...rule, reason: '' }] },
    { rules: [rule, { ...rule, replacement: 'another.js' }] },
    { rules: [rule], unsupported: { [name]: 'conflict' } },
    { unsupported: [] },
    { unsupported: { [name]: false } },
    { unsupported: { [name]: ' ' } },
    { unsupported: { 'pkg/subpath': 'invalid' } },
  ]) {
    assert.throws(() => defineRegistry(registry), TypeError);
    assert.throws(() => validateOptions({ registry }), TypeError);
  }
});

test('registry rules require exact package names, versions and portable literal paths', () => {
  const bad = (fields) =>
    assert.throws(
      () => createResolver({ registry: { rules: [{ ...rule, ...fields }] } }),
      TypeError,
    );
  for (const name of ['fs', 'node:fs', '@scope', 'pkg/sub', '@a/b/c', 'pkg@2', '*', 'a?', 1])
    bad({ name });
  for (const version of [
    '1',
    '1.0',
    'latest',
    '^1.2.3',
    '*',
    '01.2.3',
    '1.2.3-01',
    '1.2.3+a..b',
    1,
  ])
    bad({ version });
  bad({ replacement: rule.entry });
  for (const path of [
    '',
    null,
    '.',
    './file.js',
    '../file.js',
    'a/../file.js',
    'a//b',
    '/absolute',
    'C:/file.js',
    'dist\\entry.js',
    'entry.js?raw',
    'entry.js#frag',
    'dist/*.js',
    'a[0].js',
    '{a,b}.js',
    'a/CON.js',
    'a./b',
    'https://example.com/worker.js',
  ]) {
    bad({ entry: path });
    bad({ replacement: path });
  }
});
