import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { cloudflare } from '@cloudflare/vite-plugin';
import { Miniflare } from 'miniflare';
import phinbel from 'phinbel';
import { createBuilder } from 'vite';

const config = {
  name: 'example',
  compatibilityDate: '2025-10-01',
  compatibilityFlags: ['nodejs_compat'],
};
async function request(contents) {
  const worker = new Miniflare({
    workers: [
      {
        config: {
          ...config,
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

test('Cloudflare Vite and CLI bundles run the three fallback implementations in workerd', async (t) => {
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
    const {mask, unmask} = require('bufferutil')
    const valid = require('utf-8-validate')
    module.exports = () => {
      const bytes = Buffer.from('123456789')
      const buf = Buffer.alloc(9)
      const key = Buffer.from([1,2,3,4])
      mask(bytes, key, buf, 0, bytes.length)
      const masked = buf.toString('hex')
      unmask(buf, key)
      return [calculate(buf).toString(16), masked, valid(Buffer.from('☕')), valid(Buffer.from([0xc0,0x80]))]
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
    body: JSON.stringify(['e3069283', '303030303434343c38', true, false]),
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
  assert.deepEqual([...new Set(found)].sort(), ['bufferutil', 'fast-crc32c', 'utf-8-validate']);
  const bundle = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  assert.deepEqual(await request(bundle), expected);
});
