import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { cloudflare } from '@cloudflare/vite-plugin';
import { build } from 'esbuild';
import phinbel from 'phinbel';
import { createBuilder } from 'vite';

import { config, request } from './workerd.mjs';

test('adapters use Node 26.15 decoding on Workers and preserve the native Buffer API', async () => {
  const contents = String.raw`
    import { Buffer } from 'node:buffer'
    import { Buffer as Safe } from 'safe-buffer'
    import { Buffer as Safer } from 'safer-buffer'
    import copy from 'buffer-from'
    import { fromString } from '@aws-sdk/util-buffer-from'
    import { fromString as smithy } from '@smithy/util-buffer-from'
    import url from 'base64url'
    import { decodeBytes } from 'base64-url'
    export default { fetch() {
      const decode = from => [
        from('1g', 'hex'), from('ddfX', 'hex'), from('\u0131\u0146', 'HEX'),
        from('a\ud83db', 'base64'), from('\u0141B', 'BASE64URL'),
        from('YQ\u013dZg', 'Base64'), from('a!\tb#', 'base64url')
      ].map(bytes => bytes.toString('hex'))
      return Response.json({
        forwarded: [Buffer.from, Safe.from, Safer.from].map(decode),
        decoded: [copy, fromString, smithy].map(decode),
        binary: [url.toBuffer('f8īADB9').toString('hex'), Array.from(decodeBytes('f8īADB9'))],
        native: [url.toBuffer, copy, fromString, smithy].every(fn => Buffer.isBuffer(fn('a\ud83db', 'base64'))),
        padded: [url.toBase64('æ'), url.toBase64('漢')]
      })
    } }
  `;
  for (const nodeCompat of [false, true]) {
    const { outputFiles } = await build({
      stdin: { contents, resolveDir: import.meta.dirname },
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [phinbel.esbuild({ nodeCompat, mode: 'strict' })],
    });
    const { status, body } = await request(
      outputFiles[0].text,
      nodeCompat ? config.compatibilityFlags : [],
    );
    assert.equal(status, 200, body);
    assert.deepEqual(JSON.parse(body), {
      forwarded: Array(3).fill(
        nodeCompat
          ? ['', 'dd', '1f', '', '00', '61', '69']
          : ['', 'dd', '', '69', '', '610660', '69'],
      ),
      decoded: Array(3).fill(['', 'dd', '', '69', '', '610660', '69']),
      binary: ['7fc003', [127, 192, 3, 7]],
      native: true,
      padded: ['\ufffd===', '\ufffd==='],
    });
  }
});

test('buffer-crc32 release candidates work without a global Buffer in both module formats', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'buffer-crc32');
  await mkdir(join(dir, 'dist'), { recursive: true });
  // The published RCs and the pinned 1.0.0 have identical JS entries.
  const entry = import.meta.resolve('buffer-crc32');
  for (const file of ['index.cjs', 'index.mjs']) {
    await writeFile(join(dir, 'dist', file), await readFile(new URL(file, entry)));
  }
  const manifest = {
    name: 'buffer-crc32',
    exports: { '.': { import: './dist/index.mjs', require: './dist/index.cjs' } },
  };
  const contents = `
    import crc from 'buffer-crc32'
    const cjs = require('buffer-crc32')
    export default {fetch() {
      return Response.json([crc('56789', cjs('1234')).toString('hex'), cjs.unsigned('123456789')])
    }}`;
  for (const rc of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const version = '1.0.0-RC' + rc;
    await writeFile(join(dir, 'package.json'), JSON.stringify({ ...manifest, version }));
    const actions = [];
    const { outputFiles } = await build({
      stdin: { contents, resolveDir: root },
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [
        phinbel.esbuild({
          nodeCompat: false,
          mode: 'strict',
          onFinding: (f) => actions.push(f.action),
        }),
      ],
    });
    // RC6 was never verified and must not be covered by a numeric range.
    assert.deepEqual(actions, Array(2).fill(rc === 6 ? 'skip' : 'replace'), version);
    if (rc === 6) continue;
    assert.deepEqual(await request(outputFiles[0].text, []), {
      status: 200,
      body: JSON.stringify(['cbf43926', 0xcbf43926]),
    });
  }
});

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
    'buffer',
    'bufferutil',
    'crc-universal',
    'fast-crc32c',
    'keccak',
    'safe-buffer',
    'utf-8-validate',
    'util',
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
    const compatible = require('crc-native')
    const {crc32c} = require('@node-rs/crc32')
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
      return {
        prefix, crc: crc32(restored).toString(16), checksum: checksum(restored).toString(16),
        direct: compatible.crc32(restored).toString(16), seeded: crc32c('56789', crc32c('1234')).toString(16)
      }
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
    ['@node-rs/crc32', 'crc.cjs'],
    ['@vekexasia/bigint-buffer2', 'bigint2.cjs'],
    ['@vekexasia/bigint-buffer2', 'bigint2.js'],
    ['crc-native', 'fallback.js'],
    ['crc-universal', 'fallback.js'],
    ['crc32-universal', 'crc32.js'],
  ]);
  assert.deepEqual(await request(result.outputFiles[0].text, []), {
    status: 200,
    body: JSON.stringify({
      prefix: [0, 1, 3, 1, 7],
      crc: '3abcfcee',
      checksum: '3abcfcee',
      direct: '3abcfcee',
      seeded: 'e3069283',
      signed: '-2',
    }),
  });
});

test('CLI bundles compatible packages and adapters with no configuration or add step', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  const legacy = join(dir, 'node_modules', 'utf-8-validate');
  await mkdir(legacy, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', type: 'commonjs' }),
  );
  await writeFile(
    join(legacy, 'package.json'),
    JSON.stringify({ name: 'utf-8-validate', version: '1.2.2' }),
  );
  await writeFile(join(legacy, 'index.js'), "throw new Error('native validation')");
  await writeFile(join(legacy, 'fallback.js'), 'exports.Validation = {isValidUTF8: () => true}');
  const ids = join(dir, 'node_modules', 'nanoid');
  await mkdir(ids);
  await writeFile(
    join(ids, 'package.json'),
    JSON.stringify({
      name: 'nanoid',
      version: '2.1.11',
      browser: { './index.js': './index.browser.js' },
    }),
  );
  await writeFile(join(ids, 'index.js'), "throw new Error('Node ID generator')");
  await writeFile(join(ids, 'index.browser.js'), "throw new Error('legacy browser generator')");
  await writeFile(
    join(dir, 'index.js'),
    `
    const {Readable} = require('node:stream')
    const {once} = require('node:events')
    const {Validation} = require('utf-8-validate')
    const id = require('nanoid')
    const {fromStream, calculate} = require('sse4_crc32')
    const {crc32} = require('crc-native')
    const {crc32c} = require('@node-rs/crc32')
    const {calculate: fork} = require('@owncoral/fast-crc32c')
    const {toBufferLE, toBigIntLE} = require('@trufflesuite/bigint-buffer')
    module.exports = async () => {
      const bytes = Buffer.from('123456789')
      const sink = fromStream(Readable.from(['456', '789']), calculate('123'))
      await once(sink, 'finish')
      return {
        stream: sink.crc,
        id: id(12).length,
        legacy: [Validation.isValidUTF8(bytes), Validation.isValidUTF8(Buffer.from([0xc0,0x80]))],
        crc: crc32(bytes),
        chunked: crc32c(bytes.subarray(4), crc32c('1234')),
        fork: fork(bytes),
        bigint: toBigIntLE(toBufferLE(0x123456789abcdefn, 8)).toString(16)
      }
    }
  `,
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import compute from 'consumer'
    import valid from 'utf-8-validate'
    import { nanoid } from 'nanoid'
    import {crc32} from '@node-rs/crc32'
    export default {async fetch() {
      return Response.json({...await compute(), current: valid(Buffer.of(0xff)), unicode: crc32('☕'), currentId: nanoid().length})
    }}
  `,
  );
  const cli = join(import.meta.dirname, '../dist/cli.js');
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'build', 'worker.js', '-o', 'bundle.mjs', '--json'],
    { cwd: root },
  );
  const { findings } = JSON.parse(stdout);
  const versions = findings
    .filter((row) => row.source === 'utf-8-validate')
    .map((row) => row.version);
  assert.deepEqual(versions.sort(), ['1.2.2', '6.2.0']);
  assert.ok(
    findings.some(
      (row) =>
        row.source === 'nanoid' &&
        row.version === '2.1.11' &&
        row.resolved.endsWith('index.browser.js'),
    ),
  );
  assert.ok(
    findings.some(
      (row) => row.source === '@node-rs/crc32' && row.replacement.endsWith('crc-browser.js'),
    ),
  );
  const bundle = await readFile(join(root, 'bundle.mjs'), 'utf8');
  assert.doesNotMatch(bundle, /native validation|crc32-wasm32-wasi|node-gyp-build/);
  assert.deepEqual(await request(bundle), {
    status: 200,
    body: JSON.stringify({
      stream: 0xe3069283,
      id: 12,
      legacy: [true, false],
      crc: 0xcbf43926,
      chunked: 0xe3069283,
      fork: 0xe3069283,
      bigint: '123456789abcdef',
      current: false,
      unicode: 1826273797,
      currentId: 21,
    }),
  });
});

test('ID generators and SDK helpers run without Node built-ins or Phinbel options', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'consumer.cjs'),
    `
    const {fromBase64, toBase64} = require('@aws-sdk/util-base64-node')
    const {toUtf8, fromUtf8} = require('@aws-sdk/util-utf8-node')
    const {toUint8Array} = require('@aws-sdk/util-utf8')
    const smithy = require('@smithy/util-base64')
    module.exports = input => {
      const bytes = fromUtf8(input)
      const view = toUint8Array(new DataView(bytes.buffer, 3, 3))
      let bad = false
      try { fromBase64('YQ') } catch (error) { bad = error instanceof TypeError }
      return [toUtf8(fromBase64(toBase64(bytes))), toBase64(view), smithy.toBase64('☕'), bad]
    }
  `,
  );
  const options = {
    stdin: {
      resolveDir: root,
      contents: `
        import {v4, v5, validate} from 'uuid'
        import {nanoid, customAlphabet} from 'nanoid'
        import getRandomValues from 'get-random-values'
        import { random } from '@lukeed/csprng'
        import {toUtf8} from '@smithy/util-utf8'
        import {fromBase64} from '@aws-sdk/util-base64'
        import compute from './consumer.cjs'
        export default {fetch() {
          const bytes = random(16)
          return Response.json([
            ...compute('\\ufeff☕test'), toUtf8(fromBase64('4piV')), toUtf8('☕'),
            validate(v4()), v5('cloudflare.com', v5.DNS), nanoid(17).length,
            /^[abc]{8}$/.test(customAlphabet('abc', 8)()),
            bytes.byteLength, getRandomValues(bytes) === bytes
          ])
        }}
      `,
    },
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'node'],
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
  };
  await assert.rejects(build(options), /Could not resolve "(?:node:)?(?:buffer|crypto)"/);
  const result = await build({ ...options, plugins: [phinbel.esbuild()] });
  const bundle = result.outputFiles[0].text;
  assert.doesNotMatch(bundle, /node:crypto|node:buffer|util-buffer-from/);
  assert.deepEqual(await request(bundle, []), {
    status: 200,
    body: JSON.stringify([
      '\ufeff☕test',
      '4piV',
      '4piV',
      true,
      '☕',
      '☕',
      true,
      '9c48b9a3-111b-562f-9a58-f48abcaef99e',
      17,
      true,
      16,
      true,
    ]),
  });
});

test('transitive byte, ID and compression packages run on plain Workers with both host conditions', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', main: 'index.cjs' }),
  );
  await writeFile(
    join(dir, 'index.cjs'),
    `
    const {fromString} = require('@aws-sdk/util-buffer-from')
    const {fromArrayBuffer} = require('@smithy/util-buffer-from')
    const zstd = require('@mongodb-js/zstd')
    const copy = require('buffer-from')
    const {Buffer: Safe} = require('safe-buffer')
    const {Buffer: Safer} = require('safer-buffer')
    const url = require('base64url')
    const atob = require('atob')
    const btoa = require('btoa')
    const bytes = require('random-bytes')
    const randomBytes = require('randombytes')
    const {randomFill} = require('randomfill')
    const secure = require('secure-random')
    const uid = require('uid-safe')
    module.exports = async (input) => {
      const raw = await zstd.decompress(fromString(input, 'base64'))
      const view = fromArrayBuffer(raw.buffer, raw.byteOffset + 1, raw.length - 2)
      const saved = copy(view.buffer, view.byteOffset, view.length)
      raw[1] = 65
      const target = randomBytes(65539)
      const part = target.subarray(1, -1)
      const filled = await new Promise((resolve, reject) => {
        randomFill(part, (err, result) => err ? reject(err) : resolve(result))
      })
      return {
        view: view.toString(), saved: url(saved), binary: btoa(atob('AP8=')),
        buffers: [Safe.isBuffer(saved), Safer.from(saved).toString(),
          typeof Safe.allocUnsafe, typeof Safer.allocUnsafe, Safer.alloc(2).toString('hex')],
        random: [filled === part, filled.length, (await bytes(4)).length,
          secure.randomUint8Array(7).length, (await uid(17)).length],
        compressed: (await zstd.compress(saved)).toString('base64'),
        native: globalThis.Buffer?.isBuffer(saved) ?? null,
      }
    }`,
  );
  const frame = zstdCompressSync('!123456789!').toString('base64');
  await writeFile(
    join(root, 'worker.mjs'),
    `
    import compute from 'consumer'
    import {ulid, decodeTime} from 'ulid'
    import {monotonicFactory} from 'ulidx'
    import {v4} from '@smithy/uuid'
    import {decodeStrict} from 'base64-url'
    import crc from 'buffer-crc32'
    export default { async fetch() {
      const result = await compute('${frame}')
      const next = monotonicFactory(() => 0)
      return Response.json({
        ...result, crc: crc(decodeStrict(result.saved)).toString('hex'),
        ids: [decodeTime(ulid(12345)), next(1) < next(1), v4()[14]],
      })
    }}`,
  );
  const options = {
    absWorkingDir: root,
    entryPoints: ['worker.mjs'],
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'node'],
    format: 'esm',
    bundle: true,
    write: false,
    logLevel: 'silent',
  };
  await assert.rejects(build(options), /Could not resolve "(?:node:)?(?:crypto|buffer)"/);
  const found = new Set();
  const result = await build({
    ...options,
    plugins: [
      phinbel.esbuild({ nodeCompat: false, mode: 'strict', onFinding: (f) => found.add(f.source) }),
    ],
  });
  assert.deepEqual([...found].sort(), [
    '@aws-sdk/util-buffer-from',
    '@mongodb-js/zstd',
    '@smithy/util-buffer-from',
    '@smithy/uuid',
    'atob',
    'base64-url',
    'base64url',
    'btoa',
    'buffer-crc32',
    'buffer-from',
    'random-bytes',
    'randombytes',
    'randomfill',
    'safe-buffer',
    'safer-buffer',
    'secure-random',
    'uid-safe',
    'ulid',
    'ulidx',
  ]);
  const cli = join(import.meta.dirname, '../dist/cli.js');
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'build', 'worker.mjs', '-o', 'bundle.mjs', '--strict', '--json'],
    { cwd: root },
  );
  const { findings } = JSON.parse(stdout);
  assert.ok(
    findings.some((row) => row.source === 'randombytes' && row.resolved.endsWith('browser.js')),
  );
  assert.ok(
    findings.some((row) => row.source === 'atob' && row.resolved.endsWith('browser-atob.js')),
  );
  for (const source of [
    result.outputFiles[0].text,
    await readFile(join(root, 'bundle.mjs'), 'utf8'),
  ]) {
    assert.doesNotMatch(source, /zstd\.node|node:crypto|node:buffer|process\.nextTick/);
    for (const native of [null, true]) {
      const { status, body } = await request(source, native ? undefined : []);
      assert.equal(status, 200, body);
      const { compressed, ...values } = JSON.parse(body);
      assert.equal(zstdDecompressSync(Buffer.from(compressed, 'base64')).toString(), '123456789');
      assert.deepEqual(values, {
        view: 'A23456789',
        saved: 'MTIzNDU2Nzg5',
        binary: 'AP8=',
        buffers: [true, '123456789', 'function', 'undefined', '0000'],
        native,
        random: [true, 65537, 4, 7, 23],
        crc: 'cbf43926',
        ids: [12345, true, '4'],
      });
    }
  }
});

test('Node-selected crypto helpers work in a plain Worker with an explicit bcrypt override', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', main: 'index.cjs' }),
  );
  await writeFile(
    join(dir, 'index.cjs'),
    `
    const bcrypt = require('bcrypt')
    const {getRandomValues} = require('uncrypto')
    module.exports = () => [bcrypt.genSaltSync().length, getRandomValues(new Uint8Array(4)).length]
  `,
  );
  const options = {
    absWorkingDir: root,
    stdin: {
      resolveDir: root,
      contents: `
        import compute from 'consumer'
        import {genSalt} from 'bcryptjs'
        import generate, {cryptoRandomStringAsync} from 'crypto-random-string'
        import web, {randomUUID} from 'uncrypto'
        export default { async fetch() {
          const result = cryptoRandomStringAsync({length: 17, type: 'hex'})
          return Response.json([
            ...compute(), (await genSalt()).length, randomUUID()[14], web.subtle === crypto.subtle,
            generate({length: 7, characters: 'a'}), typeof result.then, (await result).length,
          ])
        }}
      `,
    },
    platform: 'neutral',
    conditions: ['node'],
    mainFields: ['main'],
    format: 'esm',
    bundle: true,
    write: false,
    logLevel: 'silent',
  };
  await assert.rejects(build(options), /Could not resolve "(?:node:)?crypto"/);
  const found = [];
  const result = await build({
    ...options,
    plugins: [
      phinbel.esbuild({
        mode: 'strict',
        nodeCompat: false,
        overrides: { bcrypt: 'bcryptjs' },
        onFinding: (event) => found.push(event),
      }),
    ],
  });
  const source = result.outputFiles[0].text;
  assert.doesNotMatch(source, /node:crypto|node:util|require\("crypto"\)/);
  assert.deepEqual(found.map((row) => row.source).sort(), [
    'bcrypt',
    'bcryptjs',
    'bcryptjs',
    'crypto-random-string',
    'uncrypto',
    'uncrypto',
  ]);
  assert.deepEqual(await request(source, []), {
    status: 200,
    body: JSON.stringify([29, 4, 29, '4', true, 'aaaaaaa', 'function', 17]),
  });
});

test('a fully specified legacy uuid.v1 can run at Worker startup', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules', 'uuid');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'uuid', version: '3.4.0' }));
  await writeFile(join(pkg, 'index.js'), "throw new Error('unexpected Node entry')");
  const result = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import uuid from 'uuid'
        const id = uuid.v1({node:[0,1,2,3,4,5], clockseq:0x1234, msecs:12345, nsecs:567})
        export default {fetch() {
          return Response.json([id, uuid.v1()[14], uuid()[14]])
        }}
      `,
    },
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [phinbel.esbuild()],
  });
  assert.deepEqual(await request(result.outputFiles[0].text, []), {
    status: 200,
    body: JSON.stringify(['1adcf4c7-1dd2-11b2-9234-000102030405', '1', '4']),
  });
});

test('Node entries retain Buffer methods in Workers with and without nodejs_compat', async () => {
  const result = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import {random} from '@lukeed/csprng'
        const {random: commonjs} = require('@lukeed/csprng')
        const {toBufferBE} = require('@trufflesuite/bigint-buffer')
        import {toUint8Array} from '@smithy/util-utf8'
        export default {fetch() {
          const samples = [random, commonjs].map(generate => {
            const bytes = generate(16)
            return {
              length: bytes.byteLength,
              hex: /^[0-9a-f]{32}$/.test(bytes.toString('hex')),
              native: globalThis.Buffer?.isBuffer(bytes) ?? null,
            }
          })
          const id = toBufferBE(0x1234n, 3)
          const converted = toUint8Array(id)
          return Response.json({
            samples, large: commonjs(65537).length,
            same: converted === id, hex: converted.toString('hex'),
            native: globalThis.Buffer?.isBuffer(converted) ?? null,
          })
        }}
      `,
    },
    platform: 'neutral',
    conditions: ['workerd', 'node'],
    mainFields: ['main'],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [phinbel.esbuild()],
  });
  for (const native of [true, null]) {
    const sample = { length: 16, hex: true, native };
    assert.deepEqual(await request(result.outputFiles[0].text, native ? undefined : []), {
      status: 200,
      body: JSON.stringify({
        samples: [sample, sample],
        large: 65537,
        same: true,
        hex: '001234',
        native,
      }),
    });
  }
});

test('SDK UTF-8 adapters match the host decoder for BOM-prefixed JSON', async () => {
  const options = {
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import {toUtf8 as aws} from '@aws-sdk/util-utf8'
        import {toUtf8 as smithy} from '@smithy/util-utf8'
        const {toUtf8: commonjs} = require('@smithy/util-utf8')
        export default {fetch() {
          const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 123, 125)
          return Response.json([aws(bytes), smithy(bytes), commonjs(bytes)])
        }}
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    conditions: ['workerd'],
    mainFields: ['module', 'main'],
  };
  for (const [platform, plugins, expected] of [
    ['browser', [], '{}'],
    ['browser', [phinbel.esbuild()], '{}'],
    ['neutral', [phinbel.esbuild()], '\ufeff{}'],
  ]) {
    const result = await build({ ...options, platform, plugins });
    assert.deepEqual(await request(result.outputFiles[0].text, []), {
      status: 200,
      body: JSON.stringify([expected, expected, expected]),
    });
  }
});

test('Cloudflare Vite handles SSH, XZ and QStash with phinbel() and no package settings', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-vite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' +
      JSON.stringify({
        worker: { ...config, entrypoint: 'worker.js' },
      }),
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import ssh from '../ssh-worker.mjs'
    import {xzAsync, unxzAsync} from 'node-liblzma'
    import {Client} from '@upstash/qstash'
    export default {async fetch(){
      const client = new Client({token:'fixture'})
      const data = await unxzAsync(await xzAsync('abc'))
      const response = await ssh.fetch()
      const [version, path, connected] = await response.json()
      return Response.json([version, path, connected, new TextDecoder().decode(data), typeof client.publishJSON])
    }}
  `,
  );
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [phinbel.vite(), cloudflare({ types: { generate: false } })],
  });
  await builder.buildApp();
  const bundle = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  assert.doesNotMatch(
    bundle,
    /sshcrypto\.node|cpufeatures\.node|WebAssembly\.instantiate|\bimport\s*\(/,
  );
  assert.deepEqual(await request(bundle), {
    status: 200,
    body: JSON.stringify(['13.0.1', '/fixture/sample.txt', true, 'abc', 'function']),
  });
});

test('Cloudflare Vite infers Node support per environment even for dynamic Worker settings', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-vite-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    `
   export default ({mode}) => ({worker:{name:'primary',entrypoint:'worker.js',
    compatibilityDate:'2025-10-01',compatibilityFlags:mode==='production'?['nodejs_compat']:[]}})
 `,
  );
  await writeFile(
    join(root, 'worker.js'),
    `
   import crc from 'fast-crc32c'
   export default {fetch(){return Response.json(crc.calculate('123456789'))}}
 `,
  );
  const found = [];
  const builder = await createBuilder({
    root,
    mode: 'production',
    configFile: false,
    logLevel: 'silent',
    plugins: [
      phinbel.vite({ mode: 'strict', onFinding: (f) => found.push(f) }),
      cloudflare({
        types: { generate: false },
        auxiliaryWorkers: [
          { config: { name: 'plain', entrypoint: 'worker.js', compatibilityDate: '2025-10-01' } },
        ],
      }),
    ],
  });
  await builder.build(builder.environments.ssr);
  assert.ok(found.some((f) => f.source === 'fast-crc32c' && f.action === 'replace'));
  found.length = 0;
  await assert.rejects(builder.build(builder.environments.plain));
  assert.ok(found.some((f) => f.source === 'fast-crc32c' && f.action === 'unsupported'));
});
