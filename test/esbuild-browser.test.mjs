import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { build, context } from 'esbuild';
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

test('esbuild retains the SDK UTF-8 decoder selected for each installed copy on rebuild', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-sdk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = '@smithy/util-utf8';
  const esm = `
    import { toUtf8 } from '@smithy/util-utf8'
    export default async bytes => [toUtf8(bytes), (await import('@smithy/util-utf8')).toUtf8(bytes)]
  `;
  for (const dir of [root, join(root, 'sibling')]) {
    const pkg = join(dir, 'node_modules', name);
    await mkdir(join(pkg, 'dist-es'), { recursive: true });
    await mkdir(join(pkg, 'dist-cjs'));
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({
        name,
        version: '4.2.2',
        module: './dist-es/index.js',
        main: './dist-cjs/index.js',
      }),
    );
    await writeFile(
      join(pkg, 'dist-es/index.js'),
      'export const toUtf8 = x => new TextDecoder().decode(x)',
    );
    await writeFile(
      join(pkg, 'dist-cjs/index.js'),
      'exports.toUtf8 = x => new TextDecoder("utf-8", { ignoreBOM: true }).decode(x)',
    );
    await writeFile(join(dir, 'decode.mjs'), esm);
  }
  await writeFile(join(root, 'common.cjs'), "module.exports = require('@smithy/util-utf8').toUtf8");
  const options = {
    absWorkingDir: root,
    entryPoints: ['index.mjs'],
    platform: 'browser',
    bundle: true,
    write: false,
  };
  const ctx = await context({ ...options, plugins: [phinbel.esbuild({ nodeCompat: false })] });
  t.after(() => ctx.dispose());
  const run = async ({ outputFiles }) => {
    const sandbox = { TextDecoder, TextEncoder };
    runInNewContext(outputFiles[0].text, sandbox);
    return await sandbox.result;
  };
  for (const mixed of [false, true, false]) {
    await writeFile(
      join(root, 'index.mjs'),
      `
      import first from './decode.mjs'
      import sibling from './sibling/decode.mjs'
      ${mixed ? "import common from './common.cjs'" : ''}
      const bytes = Uint8Array.of(239,187,191,65)
      globalThis.result = Promise.all([first(bytes), sibling(bytes), ${mixed ? 'common(bytes)' : 'null'}]).then(JSON.stringify)
    `,
    );
    const expected = await run(await build(options));
    assert.equal(
      expected,
      JSON.stringify([
        mixed ? ['\ufeffA', '\ufeffA'] : ['A', 'A'],
        ['A', 'A'],
        mixed ? '\ufeffA' : null,
      ]),
    );
    const result = await ctx.rebuild();
    assert.match(result.outputFiles[0].text, /adapters\/encoding\/utf8-/);
    assert.equal(await run(result), expected);
  }
});
