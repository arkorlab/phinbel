import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { build } from 'esbuild';
import phinbel from 'phinbel';

async function fixture(t, source, overrides) {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-esbuild-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consumer = join(root, 'node_modules/consumer');
  const pkg = join(root, 'node_modules', source);
  await mkdir(consumer, { recursive: true });
  await mkdir(pkg);
  await writeFile(join(consumer, 'index.js'), `module.exports = require('${source}')`);
  await writeFile(join(root, 'worker.js'), "globalThis.result = typeof require('consumer').mask");

  async function bundle(browser, options = {}) {
    await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', browser }));
    const findings = [];
    const result = await build({
      absWorkingDir: root,
      entryPoints: ['worker.js'],
      platform: 'browser',
      conditions: ['workerd'],
      bundle: true,
      write: false,
      plugins: [phinbel.esbuild({ root, overrides, onFinding: (f) => findings.push(f) })],
      ...options,
    });
    const context = {};
    assert.deepEqual(result.warnings, []);
    runInNewContext(result.outputFiles[0].text, context);
    return { mask: context.result, findings };
  }
  return { root, pkg, bundle };
}

test('esbuild respects a disabled transitive bufferutil until the browser mapping is removed', async (t) => {
  const { pkg, bundle } = await fixture(t, 'bufferutil');
  const original = new URL('.', import.meta.resolve('bufferutil'));
  for (const file of ['package.json', 'index.js', 'fallback.js']) {
    await copyFile(new URL(file, original), join(pkg, file));
  }
  const disabled = await bundle({ bufferutil: false });
  const enabled = await bundle();
  assert.equal(enabled.mask, 'function');
  assert.deepEqual(
    enabled.findings.map((f) => f.replacement),
    [join(pkg, 'fallback.js')],
  );
  assert.deepEqual(disabled, { mask: 'undefined', findings: [] });
});

test('esbuild honors disabled imports with explicit overrides but still replaces side-effect-free packages', async (t) => {
  const { root, pkg, bundle } = await fixture(t, 'legacy', { legacy: './adapter.cjs' });
  const manifest = { name: 'legacy', main: 'index.js', sideEffects: false };
  await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(pkg, 'index.js'), "exports.mask = 'original'");
  await writeFile(join(root, 'adapter.cjs'), 'exports.mask = () => 0');
  const disabled = await bundle({ legacy: false });
  const enabled = await bundle();
  assert.equal((await bundle({ legacy: false }, { platform: 'node' })).mask, 'function');
  assert.equal(
    (await bundle({ legacy: false }, { alias: { legacy: join(pkg, 'index.js') } })).mask,
    'function',
  );
  assert.equal((await bundle({ './legacy.js': false })).mask, 'function');
  assert.equal((await bundle({ 'legacy.js': false })).mask, 'undefined');
  assert.equal(enabled.mask, 'function');
  assert.deepEqual(
    enabled.findings.map((f) => f.replacement),
    [join(root, 'adapter.cjs')],
  );
  assert.deepEqual(disabled, { mask: 'undefined', findings: [] });
});

test('esbuild respects a disabled package entry while explicit exports bypass that mapping', async (t) => {
  const { root, pkg, bundle } = await fixture(t, 'legacy', { legacy: './adapter.cjs' });
  const manifest = { name: 'legacy', main: 'index.js', browser: { './index.js': false } };
  await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(pkg, 'index.js'), "exports.mask = 'original'");
  await writeFile(join(root, 'adapter.cjs'), 'exports.mask = () => 0');
  assert.deepEqual(await bundle(), { mask: 'undefined', findings: [] });
  await writeFile(
    join(pkg, 'package.json'),
    JSON.stringify({ ...manifest, exports: './index.js' }),
  );
  assert.equal((await bundle()).mask, 'function');
});
