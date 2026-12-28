import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { cloudflare } from '@cloudflare/vite-plugin';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import phinbel from 'phinbel';
import { createBuilder } from 'vite';

const config = {
  name: 'example',
  compatibilityDate: '2025-10-01',
  compatibilityFlags: ['nodejs_compat'],
};
async function request(contents, compatibilityFlags = config.compatibilityFlags) {
  const worker = new Miniflare({
    workers: [
      {
        config: {
          ...config,
          compatibilityFlags,
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents } } },
        },
      },
    ],
  });
  try {
    const response = await worker.dispatchFetch('https://example.test/');
    return { status: response.status, body: await response.text() };
  } finally {
    await worker.dispose();
  }
}

test('Cloudflare Vite and CLI bundles run transitive JS fallbacks in workerd', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', main: 'compute.cjs' }),
  );
  await writeFile(
    join(dir, 'compute.cjs'),
    `
    const {calculate} = require('fast-crc32c')
    const {calculate: update} = require('@chainsafe/fast-crc32c')
    const {crc32} = require('crc-universal')
    const keccak = require('keccak')
    const {mask, unmask} = require('bufferutil')
    const valid = require('utf-8-validate')
    module.exports = () => {
      const bytes = Buffer.from('123456789')
      const buf = Buffer.alloc(9)
      const key = Buffer.from([1,2,3,4])
      mask(bytes, key, buf, 0, bytes.length)
      const masked = buf.toString('hex')
      unmask(buf, key)
      return {
        crc32c: calculate(buf).toString(16),
        incremental: update(buf.subarray(4), update(buf.subarray(0,4))).toString(16),
        crc32: crc32(buf).toString(16),
        digest: keccak('keccak256').update('Hello ').update('world!').digest('hex'),
        masked,
        utf8: [valid(Buffer.from('☕')), valid(Buffer.from([0xc0,0x80]))]
      }
    }
  `,
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import compute from 'consumer'
    export default { fetch() {
      try { return Response.json(compute()) }
      catch (error) { return new Response(error.message, { status: 500 }) }
    } }
  `,
  );
  const expected = {
    status: 200,
    body: JSON.stringify({
      crc32c: 'e3069283',
      incremental: 'e3069283',
      crc32: 'cbf43926',
      digest: 'ecd0e108a98e192af1d2c25055f4e3bed784b5c877204e73219a5203251feaab',
      masked: '303030303434343c38',
      utf8: [true, false],
    }),
  };
  const cli = join(import.meta.dirname, '../dist/cli.js');
  // Exercise a CommonJS dependency of the CLI input using a Workers-only builtin.
  const cliEntry = join(root, 'cli-entry.js');
  await writeFile(
    join(dir, 'runtime.cjs'),
    `const {WorkerEntrypoint} = require('cloudflare:workers')
    if (typeof WorkerEntrypoint !== 'function') throw new Error('Missing WorkerEntrypoint')`,
  );
  await writeFile(
    cliEntry,
    "import './node_modules/consumer/runtime.cjs'; export {default} from './worker.js'",
  );
  async function buildCli(mode) {
    await writeFile(join(root, 'phinbel.json'), JSON.stringify({ mode }));
    await promisify(execFile)(
      process.execPath,
      [cli, 'build', 'cli-entry.js', '-o', 'bundle.mjs'],
      {
        cwd: root,
      },
    );
    return readFile(join(root, 'bundle.mjs'), 'utf8');
  }
  const baseline = await request(await buildCli('audit'));
  assert.equal(baseline.status, 500);
  assert.match(baseline.body, /no CRC-32C implementation/);
  assert.deepEqual(await request(await buildCli('strict')), expected);

  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' +
      JSON.stringify({
        worker: { ...config, entrypoint: 'worker.js' },
      }),
  );
  const found = [];
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [
      phinbel.vite({ environments: ['example'], onFinding: (row) => found.push(row.source) }),
      cloudflare({ types: { generate: false }, viteEnvironment: { name: 'example' } }),
    ],
  });
  await builder.buildApp();
  assert.deepEqual([...new Set(found)].sort(), [
    '@chainsafe/fast-crc32c',
    'bufferutil',
    'crc-universal',
    'fast-crc32c',
    'keccak',
    'utf-8-validate',
  ]);
  const bundle = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  assert.deepEqual(await request(bundle), expected);
});

test('JS fallbacks for Node entries run on typed arrays without nodejs_compat', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'consumer.cjs'),
    `
    const {mask, unmask} = require('@audc/bufferutil')
    const {crc32} = require('crc-universal')
    const checksum = require('crc32-universal')
    const {toBufferLE} = require('@vekexasia/bigint-buffer2')
    module.exports = () => {
      // Both CRC-32 loaders normally delegate this size to a native addon.
      const bytes = Uint8Array.from({length: 300}, (_, i) => i)
      const key = toBufferLE(0x04030201n, 4)
      const out = new Uint8Array(bytes.length + 1)
      mask(bytes, key, out, 1, bytes.length)
      const prefix = Array.from(out.subarray(0, 5))
      const restored = out.subarray(1)
      unmask(restored, key)
      return {prefix, crc: crc32(restored).toString(16), checksum: checksum(restored).toString(16)}
    }
  `,
  );
  const found = [];
  const result = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import {toBigIntBESigned} from '@vekexasia/bigint-buffer2'
        import compute from './consumer.cjs'
        export default { fetch() {
          const signed = toBigIntBESigned(Uint8Array.of(0xff, 0xfe)).toString()
          return Response.json({...compute(), signed})
        } }
      `,
    },
    // Exercise the native loaders even for packages with browser mappings.
    platform: 'neutral',
    mainFields: ['main'],
    conditions: ['workerd', 'node'],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [
      phinbel.esbuild({
        mode: 'strict',
        nodeCompat: false,
        onFinding: ({ source, replacement }) => found.push([source, basename(replacement)]),
      }),
    ],
  });
  assert.deepEqual(found.sort(), [
    ['@audc/bufferutil', 'fallback.js'],
    ['@vekexasia/bigint-buffer2', 'browser.cjs.js'],
    ['@vekexasia/bigint-buffer2', 'browser.esm.mjs'],
    ['crc-universal', 'fallback.js'],
    ['crc32-universal', 'crc32.js'],
  ]);
  assert.deepEqual(await request(result.outputFiles[0].text, []), {
    status: 200,
    body: JSON.stringify({
      prefix: [0, 1, 3, 1, 7],
      crc: '3abcfcee',
      checksum: '3abcfcee',
      signed: '-2',
    }),
  });
});
