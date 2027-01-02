import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { build, context } from 'esbuild';
import phinbel from 'phinbel/esbuild';

import { request } from './workerd.mjs';

async function install(
  root,
  name,
  version,
  main,
  source = 'throw new Error("unreplaced package")',
) {
  const dir = join(root, 'node_modules', name);
  await mkdir(dirname(join(dir, main)), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version, main }));
  await writeFile(join(dir, main), source);
}

async function split(root, contents, options = {}) {
  const result = await build({
    stdin: { sourcefile: 'index.js', contents, resolveDir: root },
    absWorkingDir: root,
    outdir: 'out',
    entryNames: 'index',
    bundle: true,
    write: false,
    splitting: true,
    minify: true,
    format: 'esm',
    plugins: [phinbel({ configFile: false, mode: 'strict', nodeCompat: false, ...options })],
  });
  assert.ok(result.outputFiles.length > 1);
  return request(result.outputFiles, options.nodeCompat ? ['nodejs_compat'] : []);
}

test('every generated split module exposes the same values as its CommonJS adapter', async () => {
  const adapters = new URL('../dist/adapters/', import.meta.url);
  const files = globSync('**/*.cjs.mjs', { cwd: adapters });
  assert.ok(files.includes('crc-stream.cjs.mjs'));
  for (const file of files) {
    const { default: api } = await import(new URL(file.slice(0, -4), adapters));
    const esm = await import(new URL(file, adapters));
    assert.equal(esm.default, api, file);
    assert.deepEqual(Object.keys(esm).sort(), Object.keys({ ...api, default: api }).sort(), file);
    for (const key of Object.keys(api)) {
      if (key !== 'default') assert.equal(esm[key], api[key], file + ' ' + key);
    }
  }
});

test('split imports of an absent historical XZ wrapper retain both API shapes', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules/node-liblzma');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'node-liblzma',
      version: '1.0.2',
      main: './lib/lzma.js',
    }),
  );
  const result = await split(
    root,
    `
    export default { async fetch() {
      const api = await import('node-liblzma')
      const bytes = api.xzSync("split")
      return Response.json([api.default.unxzSync(bytes).toString(), api.Xz === api.default.Xz])
    }}
  `,
  );
  assert.deepEqual(result, { status: 200, body: '["split",true]' });
});

test('rebuilding after an XZ wrapper appears restores its own exports', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules/node-liblzma');
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'node-liblzma',
      version: '1.1.4',
      main: './lib/lzma.js',
    }),
  );
  const entry = join(root, 'index.js');
  await writeFile(
    entry,
    `
    export default { async fetch() {
      const api = await import('node-liblzma')
      return Response.json([typeof api.xzSync, api.default.label])
    }}
  `,
  );
  const ctx = await context({
    absWorkingDir: root,
    entryPoints: [entry],
    outdir: 'out',
    write: false,
    bundle: true,
    splitting: true,
    format: 'esm',
    plugins: [phinbel({ configFile: false, nodeCompat: true, mode: 'strict' })],
  });
  try {
    const run = async () => request((await ctx.rebuild()).outputFiles, ['nodejs_compat']);
    assert.deepEqual(await run(), { status: 200, body: '["function",null]' });
    await writeFile(join(dir, 'lib/lzma.js'), "module.exports = { label: 'installed' }");
    assert.deepEqual(await run(), { status: 200, body: '["undefined","installed"]' });
  } finally {
    await ctx.dispose();
  }
});

test('esbuild split imports keep the named API and CommonJS default of each adapter', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['util-utf8-node', 'util-base64-node', 'util-buffer-from']) {
    await install(root, '@aws-sdk/' + name, '0.1.0-preview.1', 'build/index.js');
  }
  await install(root, 'base64-url', '2.3.3', 'index.js');
  await install(root, 'bigint-buffer', '0.1.0', 'build/src/node.js');
  await install(root, 'nanoid', '3.3.5', 'index.browser.js', 'module.exports = { nanoid() {} }');
  const response = await split(
    root,
    `
    import { compress } from '@mongodb-js/zstd'
    const zstd = require('@mongodb-js/zstd')
    export default { async fetch() {
      const api = await import('@mongodb-js/zstd')
      const { fromUtf8 } = await import('@aws-sdk/util-utf8-node')
      const { toBase64 } = await import('@aws-sdk/util-base64-node')
      const { fromString } = await import('@aws-sdk/util-buffer-from')
      const { encode } = await import('base64-url')
      const { BEToBigInt } = await import('bigint-buffer')
      const { toBufferBE } = await import('@trufflesuite/bigint-buffer')
      const { randomFillSync } = await import('randomfill')
      const { nanoid } = await import('nanoid')
      const url = await import('base64url')
      const bytes = fromString('abc')
      const output = await api.decompress(await api.compress(bytes))
      return Response.json([
        api.default === zstd, api.compress === compress, output.toString(),
        toBase64(fromUtf8('abc')), encode('abc'), BEToBigInt(toBufferBE(42n, 2)).toString(),
        randomFillSync(bytes) === bytes, nanoid(9).length, url.default === url.encode, url.default('?')
      ])
    } }
  `,
  );
  assert.deepEqual(response, {
    status: 200,
    body: JSON.stringify([true, true, 'abc', 'YWJj', 'YWJj', '42', true, 9, true, 'Pw']),
  });
});

test('esbuild keeps the SDK CommonJS default when it links static, split and require edges', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const response = await split(
    root,
    `
    import * as sdk from '@aws-sdk/util-utf8'
    const required = require('@aws-sdk/util-utf8')
    export default { async fetch() {
      const dynamic = await import('@aws-sdk/util-utf8')
      const bytes = Uint8Array.of(239,187,191,65)
      return Response.json([
        sdk.default === required, dynamic.default === required, Object.hasOwn(required, 'default'),
        sdk.toUtf8(bytes), dynamic.toUtf8(bytes), required.toUtf8(bytes)
      ])
    } }
    `,
  );
  assert.deepEqual(response, {
    status: 200,
    body: JSON.stringify([true, true, false, '\ufeffA', '\ufeffA', '\ufeffA']),
  });
});

test('split imports expose the names of verified JS fallbacks and transformed CommonJS packages', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await install(root, 'ssh2', '1.17.0', 'lib/index.js', 'exports.Client = class Client {}');
  await install(root, 'ssh2-streams', '0.4.10', 'index.js', 'exports.SFTPStream = class Stream {}');
  await install(root, 'node-liblzma', '1.1.9', 'lib/lzma.js', 'exports.xz = () => 123');
  await install(
    root,
    'crypto-random-string',
    '3.3.1',
    'index.js',
    'exports.async = async () => "ok"',
  );
  const response = await split(
    root,
    `
    export default { async fetch() {
      const { Buffer } = await import('safer-buffer')
      const bytes = Buffer.from("123456789")
      const { crc32 } = await import('crc-native')
      const universal = await import('crc-universal')
      const { calculate } = await import('fast-crc32c')
      const { mask, unmask } = await import('bufferutil')
      const ssh = await import('ssh2')
      const streams = await import('ssh2-streams')
      const xz = await import('node-liblzma')
      const random = await import('crypto-random-string')
      return Response.json([
        crc32(bytes), universal.crc32(bytes), calculate(bytes), typeof mask, typeof unmask,
        new ssh.Client() instanceof ssh.default.Client,
        new streams.SFTPStream() instanceof streams.default.SFTPStream, xz.xz(), await random.async()
      ])
    } }
    `,
    { nodeCompat: true },
  );
  assert.deepEqual(response, {
    status: 200,
    body: JSON.stringify([
      0xcbf43926,
      0xcbf43926,
      0xe3069283,
      'function',
      'function',
      true,
      true,
      123,
      'ok',
    ]),
  });
});

test('esbuild leaves split imports of overrides, excluded and unknown CJS entries to the host', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await install(root, 'nanoid', '3.3.99', 'index.browser.js', 'module.exports = { id: 1 }');
  await install(root, 'base64-url', '2.3.3', 'index.js', 'module.exports = { id: 2 }');
  await writeFile(join(root, 'custom.cjs'), 'module.exports = { id: 3 }');
  const response = await split(
    root,
    `
    export default { async fetch() {
      const modules = [await import('nanoid'), await import('base64-url'), await import('randomfill')]
      return Response.json(modules.map(m => [Object.keys(m), m.default.id]))
    } }
  `,
    { root, exclude: ['base64-url'], overrides: { randomfill: './custom.cjs' } },
  );
  assert.deepEqual(response, {
    status: 200,
    body: JSON.stringify([1, 2, 3].map((id) => [['default'], id])),
  });
});
