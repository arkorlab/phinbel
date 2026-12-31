import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as native from 'node:zlib';

import { cloudflare } from '@cloudflare/vite-plugin';
import { build } from 'esbuild';
import phinbel, { createResolver, defaultRegistry } from 'phinbel';
import { createBuilder } from 'vite';

import zlib, * as named from '../dist/adapters/zlib/index.js';
import { config, request } from './workerd.mjs';

const target = join(import.meta.dirname, '../dist/adapters/zlib/index.js');
const importer = import.meta.filename;

test('only unresolved zlib built-ins use the active adapter, respecting audit, exclusions and native targets', () => {
  const events = [];
  const onFinding = (e) => events.push(e);
  for (const source of ['node:zlib', 'zlib']) {
    const active = createResolver({ onFinding });
    assert.equal(active.resolve(source, importer), target);
    assert.equal(active.resolve(source, importer, null), target);
    assert.equal(active.resolve(source, importer, importer), undefined);
    assert.equal(active.resolve(source + '/index', importer), undefined);
    assert.equal(active.resolve(source + '?url', importer), undefined);
    const audit = createResolver({ mode: 'audit', onFinding });
    assert.equal(audit.resolve(source, importer), undefined);
    const finding = events.at(-1);
    assert.equal(finding.version, 'builtin');
    assert.equal(finding.replacement, target);
    assert.equal(finding.action, 'replace');
    const compat = createResolver({ nodeCompat: true });
    const facade = compat.resolve(source, importer);
    assert.equal(facade, join(import.meta.dirname, '../dist/adapters/zlib/native.js'));
    assert.equal(compat.resolve(source, facade), undefined);
    assert.equal(compat.resolve(source, importer, importer), undefined);
    for (const options of [{ registry: false }, { registry: {} }, { exclude: [source] }])
      assert.equal(createResolver(options).has(source), false);
    const registry = { builtins: ['node:zlib'] };
    assert.equal(createResolver({ registry }).resolve(source, importer), target);
  }
  assert.equal(events.length, 6);
  assert.ok(defaultRegistry.builtins.includes('node:zlib'));
  assert.equal(createResolver({ exclude: ['zlib'] }).has('node:zlib'), true);
});

const pairs = [
  ['gzip', 'gunzip', { level: 9 }],
  ['deflate', 'inflate', { level: 0, strategy: native.constants.Z_FILTERED }],
  ['deflateRaw', 'inflateRaw', { windowBits: 12 }],
  [
    'brotliCompress',
    'brotliDecompress',
    { params: { [native.constants.BROTLI_PARAM_QUALITY]: 4 } },
  ],
  ['zstdCompress', 'zstdDecompress', { params: { [native.constants.ZSTD_c_checksumFlag]: 1 } }],
];

test('zlib exposes Node’s compression functions and numeric tables, with unsigned, incremental CRCs over view bytes', () => {
  const formats = ['unzip', ...pairs.flatMap(([encode, decode]) => [encode, decode])];
  for (const name of formats) {
    const type = name[0].toUpperCase() + name.slice(1);
    for (const key of [type, 'create' + type, name, name + 'Sync']) {
      assert.equal(typeof named[key], 'function', key);
      assert.equal(named[key], zlib[key]);
    }
  }
  assert.deepEqual({ ...zlib.constants }, { ...native.constants });
  assert.deepEqual({ ...zlib.codes }, { ...native.codes });
  for (const [key, value] of Object.entries(native.constants)) {
    if (Object.hasOwn(native.default, key)) assert.equal(zlib[key], value, key);
  }
  const data = Uint8Array.of(0, 49, 50, 51, 52, 0);
  const view = new DataView(data.buffer, 1, 4);
  assert.equal(zlib.crc32('56789', zlib.crc32(view)), 0xcbf43926);
  assert.equal(zlib.crc32('🍵'), native.crc32('🍵'));
  assert.equal(zlib.crc32c('56789', zlib.crc32c(view)), 0xe3069283);
  assert.equal(zlib.crc32c('🍵'), 2216660723);
  if (native.crc32c) assert.equal(zlib.crc32c(view, 0xffeedd11), native.crc32c(view, 0xffeedd11));
  assert.throws(() => zlib.crc32c(view, 2 ** 32), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => zlib.crc32('abc', -1), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => zlib.crc32(data.buffer), { code: 'ERR_INVALID_ARG_TYPE' });
});

for (const [encode, decode, options] of pairs) {
  test(
    encode + ' interoperates with Node in both directions for sync, callback and stream calls',
    async () => {
      const compress = encode + 'Sync';
      const decompress = decode + 'Sync';
      const original = Buffer.from('こんにちは、Worker!'.repeat(35));
      const padded = Uint8Array.from([0, ...original, 0]);
      const view = new DataView(padded.buffer, 1, original.length);
      const type = encode[0].toUpperCase() + encode.slice(1);
      const decoder = decode[0].toUpperCase() + decode.slice(1);
      const { buffer, engine } = zlib[compress](view, { ...options, info: true });
      assert.ok(Buffer.isBuffer(buffer));
      assert.ok(engine instanceof zlib[type]);
      assert.equal(engine.bytesWritten, original.length);
      assert.deepEqual(native[decompress](buffer), original);
      assert.deepEqual(zlib[decompress](native[compress](original, options)), original);
      assert.deepEqual(native[decompress](zlib[compress](new ArrayBuffer(0))), Buffer.alloc(0));
      const encoded = await promisify(zlib[encode])(view, options);
      assert.deepEqual(await promisify(zlib[decode])(encoded), original);
      assert.throws(() => zlib[decompress](buffer, { maxOutputLength: 10 }), {
        code: 'ERR_BUFFER_TOO_LARGE',
      });
      const stream = zlib['create' + type](options);
      const sink = stream.pipe(new zlib[decoder]());
      stream.write(original.subarray(0, 3));
      stream.end(original.subarray(3));
      const parts = [];
      for await (const part of sink) parts.push(part);
      assert.deepEqual(Buffer.concat(parts), original);
      assert.equal(stream.bytesWritten, original.length);
    },
  );
}

test('Zstandard can store incompressible data when the entropy table is unusable', () => {
  // Reproduces an encoder error with zstdify 1.4.0.
  let seed = 15;
  const data = Uint8Array.from({ length: 8192 }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed >>> 24;
  });
  const frame = zlib.zstdCompressSync(data, {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  assert.ok(native.zstdDecompressSync(frame).equals(data));
  frame[frame.length - 1] ^= 1;
  assert.throws(() => zlib.zstdDecompressSync(frame), { code: 'ZSTD_error_checksum_wrong' });
});

test('inflate honors framing, concatenated gzip, dictionaries, partial flushes and output limits', async () => {
  const dictionary = Buffer.from('worker template');
  const original = Buffer.from('worker template abc');
  const payload = zlib.deflateSync(original, { dictionary });
  assert.deepEqual(native.inflateSync(payload, { dictionary }), original);
  assert.deepEqual(zlib.inflateSync(payload, { dictionary }), original);
  assert.throws(() => zlib.inflateSync(payload), { code: 'Z_NEED_DICT' });
  const gzip = native.gzipSync(original);
  assert.deepEqual(zlib.unzipSync(native.deflateSync(original)), original);
  assert.deepEqual(
    zlib.unzipSync(Buffer.concat([gzip, gzip])),
    Buffer.concat([original, original]),
  );
  assert.throws(() => zlib.inflateSync(gzip), { code: 'Z_DATA_ERROR' });
  assert.throws(() => zlib.gunzipSync(native.deflateSync(original)), { code: 'Z_DATA_ERROR' });
  const partial = gzip.subarray(0, -5);
  assert.throws(() => zlib.gunzipSync(partial), { code: 'Z_BUF_ERROR' });
  assert.deepEqual(
    zlib.gunzipSync(partial, { finishFlush: zlib.constants.Z_SYNC_FLUSH }),
    original,
  );
  const broken = Buffer.from(gzip);
  broken[broken.length - 8] ^= 1;
  await assert.rejects(promisify(zlib.gunzip)(broken), { code: 'Z_DATA_ERROR', errno: -3 });
  assert.throws(() => zlib.gzipSync('text', { chunkSize: 0 }), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => zlib.gzip('abc'), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => zlib.deflateSync('abc', { level: 12 }), { code: 'ERR_OUT_OF_RANGE' });
  await assert.rejects(promisify(zlib.gunzip)(gzip, { maxOutputLength: 2 }), {
    code: 'ERR_BUFFER_TOO_LARGE',
  });
  const multi = zlib.createGunzip();
  multi.write(gzip);
  multi.end(gzip);
  const chunks = [];
  for await (const chunk of multi) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([original, original]));
});

test('small writes release output before end, including across split gzip headers', async () => {
  const member = native.gzipSync('payload');
  const unzip = zlib.Unzip();
  assert.ok(unzip instanceof zlib.Unzip);
  const data = [];
  unzip.on('data', (chunk) => data.push(chunk));
  const write = promisify(unzip.write.bind(unzip));
  await write(Buffer.alloc(0));
  await write(member.subarray(0, 1));
  await write(member.subarray(1, -8));
  assert.equal(Buffer.concat(data).toString(), 'payload');
  await write(member.subarray(-8));
  await write(member);
  assert.equal(Buffer.concat(data).toString(), 'payloadpayload');
  await promisify(unzip.end.bind(unzip))();
  assert.equal(unzip.bytesWritten, 2 * member.length);

  const zipped = zlib.gzipSync('payload', { finishFlush: zlib.constants.Z_NO_FLUSH });
  assert.equal(zipped.length, 10);
  const large = Buffer.from('input data'.repeat(8192));
  const many = Buffer.concat([native.gzipSync(large), native.gzipSync(large)]);
  assert.deepEqual(zlib.gunzipSync(many, { chunkSize: 64 }), Buffer.concat([large, large]));
});

test('strict decompression rejects trailing bytes, while ordinary inflate reports its consumed input', () => {
  for (const [encode, decode] of pairs.slice(0, 4)) {
    const frame = native[encode + 'Sync']('payload');
    const decompress = zlib[decode + 'Sync'];
    const options = { rejectGarbageAfterEnd: true };
    assert.equal(decompress(frame, options).toString(), 'payload');
    assert.throws(() => decompress(Buffer.concat([frame, Buffer.alloc(1)]), options), {
      code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
    });
  }
  const frame = native.deflateSync('payload');
  const { buffer, engine } = zlib.inflateSync(Buffer.concat([frame, frame]), { info: true });
  assert.equal(buffer.toString(), 'payload');
  assert.equal(engine.bytesWritten, frame.length);
});

for (const [encode, decode] of pairs.slice(3)) {
  test(decode + ' counts only frame bytes and handles trailing data across writes', async () => {
    const frame = native[encode + 'Sync']('abc');
    const sync = zlib[decode + 'Sync'];
    const callback = promisify(zlib[decode]);
    const create = zlib['create' + decode[0].toUpperCase() + decode.slice(1)];
    const strict = { rejectGarbageAfterEnd: true };
    for (const extra of [Buffer.alloc(1), Buffer.from('abc123'), Buffer.alloc(1024)]) {
      const input = Buffer.concat([frame, extra]);
      const { buffer, engine } = sync(input, { info: true });
      assert.equal(buffer.toString(), 'abc');
      assert.equal(engine.bytesWritten, frame.length);
      const result = await callback(input, { info: true });
      assert.deepEqual(result.buffer, buffer);
      assert.equal(result.engine.bytesWritten, frame.length);
      const error = { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' };
      assert.throws(() => sync(input, strict), error);
      await assert.rejects(callback(input, strict), error);
      const stream = create({ maxOutputLength: 2 });
      stream.write(frame);
      stream.end(extra);
      const parts = [];
      for await (const part of stream) parts.push(part);
      assert.deepEqual(Buffer.concat(parts), buffer);
      assert.equal(stream.bytesWritten, frame.length);
      const rejecting = create(strict);
      rejecting.write(frame);
      rejecting.end(extra);
      await assert.rejects(Array.fromAsync(rejecting), error);
    }
    for (const input of [frame.subarray(0, 3), frame.subarray(0, -1)]) {
      assert.throws(() => sync(input), { code: 'Z_BUF_ERROR' });
      await assert.rejects(callback(input), { code: 'Z_BUF_ERROR' });
    }
    await assert.rejects(callback(frame, { maxOutputLength: 2 }), { code: 'ERR_BUFFER_TOO_LARGE' });
  });
}

test('Brotli distinguishes truncated frames from invalid data at every byte boundary', () => {
  for (const data of [
    Buffer.from('abcabcabca'.repeat(35)),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  ]) {
    const frame = native.brotliCompressSync(data);
    for (let length = 0; length < frame.length; length++) {
      assert.throws(() => zlib.brotliDecompressSync(frame.subarray(0, length)), {
        code: 'Z_BUF_ERROR',
      });
    }
    assert.deepEqual(Buffer.from(zlib.brotliDecompressSync(frame)), data);
  }
  assert.throws(() => zlib.brotliDecompressSync(Buffer.from('deadbeef', 'hex')), {
    code: 'Z_DATA_ERROR',
  });
});

test('Brotli stops at one stream and Zstandard accepts complete concatenated and skippable frames', () => {
  const brotli = native.brotliCompressSync('abc');
  const repeated = Buffer.concat([brotli, brotli]);
  const options = { info: true, rejectGarbageAfterEnd: true };
  assert.throws(() => zlib.brotliDecompressSync(repeated, options), {
    code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
  });
  assert.equal(
    zlib.brotliDecompressSync(repeated, { info: true }).engine.bytesWritten,
    brotli.length,
  );
  const first = native.zstdCompressSync('abc', {
    params: { [native.constants.ZSTD_c_checksumFlag]: 1 },
  });
  const second = native.zstdCompressSync('def');
  const skip = Buffer.from('502a4d1803000000616263', 'hex');
  const frames = Buffer.concat([first, skip, second]);
  const { buffer, engine } = zlib.zstdDecompressSync(frames, options);
  assert.equal(buffer.toString(), 'abcdef');
  assert.equal(engine.bytesWritten, frames.length);
  assert.throws(() => zlib.zstdDecompressSync(frames.subarray(0, -1)), { code: 'Z_BUF_ERROR' });
  const junk = Buffer.concat([frames, Buffer.of(1, 2, 3)]);
  assert.equal(zlib.zstdDecompressSync(junk, { info: true }).engine.bytesWritten, frames.length);
  assert.throws(() => zlib.zstdDecompressSync(junk, options), {
    code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
  });
  assert.throws(() => zlib.zstdDecompressSync(Buffer.of(0)), { code: 'ZSTD_error_prefix_unknown' });
});

test('Zstandard flushes keep a single frame across writes and own buffered input', async () => {
  for (const checksum of [0, 1]) {
    const encoder = zlib.createZstdCompress({
      params: { [native.constants.ZSTD_c_checksumFlag]: checksum },
    });
    const frames = [];
    encoder.on('data', (chunk) => frames.push(chunk));
    const data = Buffer.from('begin');
    const write = promisify(encoder.write.bind(encoder));
    const flush = promisify(encoder.flush.bind(encoder));
    await write(data);
    data.fill(0);
    await flush();
    const options = { finishFlush: native.constants.ZSTD_e_flush };
    assert.equal(native.zstdDecompressSync(Buffer.concat(frames), options).toString(), 'begin');
    const large = Buffer.alloc(131073, 7);
    await write(large);
    await flush();
    await promisify(encoder.end.bind(encoder))('end');
    const payload = Buffer.concat(frames);
    const expected = Buffer.concat([Buffer.from('begin'), large, Buffer.from('end')]);
    assert.deepEqual(native.zstdDecompressSync(payload), expected);
    assert.deepEqual(zlib.zstdDecompressSync(payload, options), expected);
    if (checksum) {
      payload[payload.length - 1] ^= 1;
      assert.throws(() => native.zstdDecompressSync(payload), {
        code: 'ZSTD_error_checksum_wrong',
      });
    }
  }
  assert.throws(() => zlib.brotliCompressSync('test', { params: { 1: 'low' } }), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
});

test('stream flush delivers a decodable prefix and callbacks run after the caller returns', async () => {
  const gzip = zlib.createGzip({ chunkSize: 64 });
  const chunks = [];
  gzip.on('data', (chunk) => chunks.push(chunk));
  gzip.write('first');
  await promisify(gzip.flush.bind(gzip))(native.constants.Z_SYNC_FLUSH);
  assert.equal(
    native
      .gunzipSync(Buffer.concat(chunks), { finishFlush: native.constants.Z_SYNC_FLUSH })
      .toString(),
    'first',
  );
  await new Promise((resolve, reject) => {
    gzip.on('end', resolve);
    gzip.on('error', reject);
    gzip.end('second');
  });
  assert.equal(native.gunzipSync(Buffer.concat(chunks)).toString(), 'firstsecond');
  let called = false;
  const completed = new Promise((resolve, reject) =>
    zlib.gzip('callback', (error, value) => {
      called = true;
      if (error) reject(error);
      else resolve(value);
    }),
  );
  assert.equal(called, false);
  assert.equal(native.gunzipSync(await completed).toString(), 'callback');
});

async function project(t) {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-zlib-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('CLI supports transitive require, import and dynamic import with no config and keeps an explicit native target', async (t) => {
  const root = await project(t);
  const dep = join(root, 'node_modules/consumer');
  await mkdir(dep, { recursive: true });
  await writeFile(join(dep, 'package.json'), '{"name":"consumer","main":"index.cjs"}');
  await writeFile(join(dep, 'index.cjs'), "module.exports = require('zlib')");
  await writeFile(
    join(root, 'worker.js'),
    `
    import zlib, { unzipSync, crc32 } from 'node:zlib'
    import legacy from 'consumer'
    export default { async fetch() {
      const { gunzipSync, createGzip } = await import('node:zlib')
      const data = 'Worker 🍵'
      const compressed = await new Promise((resolve, reject) =>
        legacy.gzip(data, (err, result) => err ? reject(err) : resolve(result)))
      const stream = createGzip()
      const output = stream.pipe(legacy.createGunzip())
      stream.write('part')
      stream.end('2')
      let value = ''
      for await (const chunk of output) value += chunk.toString()
      return Response.json([
        gunzipSync(compressed).toString(), value,
        unzipSync(zlib.deflateSync(data)).toString(),
        legacy.inflateRawSync(zlib.deflateRawSync(data)).toString(),
        legacy.brotliDecompressSync(zlib.brotliCompressSync(data)).toString(),
        legacy.zstdDecompressSync(zlib.zstdCompressSync(data)).toString(),
        crc32('123456789'), typeof globalThis.Buffer,
        legacy.crc32c('123456789'),
        typeof globalThis.Buffer === 'undefined' || zlib.gzipSync === process.getBuiltinModule('node:zlib').gzipSync
      ])
    }}
  `,
  );
  const cli = join(import.meta.dirname, '../dist/cli.js');
  const run = async (...args) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, ...args, '--json'], { cwd: root })).stdout,
    );
  const check = await run('check', 'worker.js', '--strict');
  assert.ok(
    check.findings.some(
      (f) =>
        f.source === 'zlib' &&
        f.version === 'builtin' &&
        f.trail.some((item) => item.endsWith('index.cjs')),
    ),
  );
  for (const nodeCompat of [undefined, false, true]) {
    if (nodeCompat !== undefined)
      await writeFile(join(root, 'phinbel.json'), JSON.stringify({ nodeCompat }));
    const result = await run('build', 'worker.js', '-o', 'out.mjs', '--strict');
    assert.deepEqual([...new Set(result.findings.map((f) => f.source))].sort(), [
      'node:zlib',
      'zlib',
    ]);
    const code = await readFile(join(root, 'out.mjs'), 'utf8');
    if (nodeCompat) {
      assert.match(code, /from ['"]node:zlib/);
      assert.doesNotMatch(code, /brotli-lib|zstdify|pako/);
    } else {
      assert.doesNotMatch(code, /(?:from|import\()\s*["']node:|\beval\(|\bFunction\(/);
    }
    const value = 'Worker 🍵';
    assert.deepEqual(await request(code, nodeCompat ? config.compatibilityFlags : []), {
      status: 200,
      body: JSON.stringify([
        value,
        'part2',
        value,
        value,
        value,
        value,
        0xcbf43926,
        nodeCompat ? 'function' : 'undefined',
        0xe3069283,
        true,
      ]),
    });
  }
});

test('esbuild respects explicit externals, disabled mappings and local zlib shims, even with Node conditions', async (t) => {
  const root = await project(t);
  const entry = join(root, 'index.js');
  const bundle = async (options = {}) =>
    (
      await build({
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        platform: 'browser',
        conditions: ['workerd', 'node'],
        plugins: [phinbel.esbuild({ nodeCompat: false })],
        write: false,
        ...options,
      })
    ).outputFiles[0].text;
  await writeFile(entry, "export {gzipSync} from 'node:zlib'");
  assert.doesNotMatch(await bundle(), /brotli-lib|zstdify/);
  assert.match(await bundle({ external: ['node:zlib'] }), /from ["']node:zlib/);
  await writeFile(join(root, 'shim.js'), "export const gzipSync=()=> 'mapped'");
  assert.match(await bundle({ alias: { 'node:zlib': join(root, 'shim.js') } }), /mapped/);
  await writeFile(join(root, 'package.json'), JSON.stringify({ browser: { zlib: false } }));
  await writeFile(
    entry,
    `
    import { gzipSync, gunzipSync } from 'node:zlib'
    const ignored = require('zlib')
    export default {fetch(){return Response.json([Object.keys(ignored),gunzipSync(gzipSync('ok')).toString()])}}
  `,
  );
  assert.deepEqual(await request(await bundle(), []), { status: 200, body: '[[],"ok"]' });
  const shim = join(root, 'node_modules/zlib');
  await mkdir(shim, { recursive: true });
  await writeFile(join(root, 'package.json'), '{}');
  await writeFile(join(shim, 'index.js'), 'module.exports={installed:true}');
  assert.deepEqual(await request(await bundle(), []), {
    status: 200,
    body: '[["installed"],"ok"]',
  });
});

test('Cloudflare Vite delegates compression to workerd and supplies only its missing ZIP and iterator APIs', async (t) => {
  for (const [compatibilityFlags, nodeCompat, native] of [
    [[], undefined, false],
    [config.compatibilityFlags, undefined, true],
    [['nodejs_compat', 'no_nodejs_zlib'], undefined, false],
    [['nodejs_compat', 'no_nodejs_zlib'], false, false],
  ]) {
    const root = await project(t);
    await writeFile(
      join(root, 'cloudflare.config.ts'),
      'export default ' +
        JSON.stringify({ worker: { ...config, compatibilityFlags, entrypoint: 'worker.js' } }),
    );
    const consumer = join(root, 'node_modules', 'zip-consumer');
    await mkdir(consumer, { recursive: true });
    await writeFile(
      join(consumer, 'package.json'),
      JSON.stringify({ name: 'zip-consumer', version: '1.0.0', main: 'index.cjs' }),
    );
    await writeFile(join(consumer, 'index.cjs'), "module.exports = require('node:zlib')");
    await writeFile(join(root, 'shim.js'), "export const proof = 'alias'");
    await writeFile(
      join(root, 'worker.js'),
      `
      import {gzipSync,ZipEntry,ZipBuffer,crc32c} from 'zip-consumer'
      import {proof} from 'stream/iter'
      import {gunzipSync,createZipArchiveSync} from 'zlib'
      import {pullSync,bytesSync,textSync} from 'node:stream/iter'
      import {compressGzipSync,decompressGzipSync} from 'node:zlib/iter'
      export default { fetch(){
        const entry = ZipEntry.createSync('ok',gunzipSync(gzipSync('ok')))
        const zip = new ZipBuffer(bytesSync(pullSync(createZipArchiveSync([entry]))))
        const text = textSync(pullSync(zip.get('ok').contentSync(), compressGzipSync(), decompressGzipSync()))
        if(${native} && globalThis.process?.getBuiltinModule && gzipSync !== process.getBuiltinModule('node:zlib').gzipSync)
          throw new Error('native compression was replaced')
        return Response.json([text,crc32c('123456789'),proof])
      } }
    `,
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'error',
      resolve: { alias: { 'stream/iter': join(root, 'shim.js') } },
      plugins: [
        phinbel.vite(nodeCompat === undefined ? undefined : { nodeCompat }),
        cloudflare({ types: { generate: false } }),
      ],
    });
    await builder.buildApp();
    const code = await readFile(
      join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
      'utf8',
    );
    assert.equal(/from\s*['"]node:zlib['"]/.test(code), native);
    if (native) assert.doesNotMatch(code, /brotli-lib|zstdify|pako/);
    assert.deepEqual(await request(code, compatibilityFlags), {
      status: 200,
      body: JSON.stringify(['ok', 0xe3069283, 'alias']),
    });
  }
});

test('Cloudflare Vite never applies the entry Worker’s native zlib setting to an auxiliary Worker', async (t) => {
  const root = await project(t);
  const worker = {
    name: 'primary',
    entrypoint: 'worker.js',
    compatibilityDate: '2025-10-01',
    compatibilityFlags: ['nodejs_compat'],
  };
  const auxiliary = {
    ...worker,
    name: 'secondary',
    compatibilityFlags: ['nodejs_compat', 'no_nodejs_zlib'],
  };
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' + JSON.stringify({ worker }),
  );
  await writeFile(
    join(root, 'worker.js'),
    `import {gzipSync,gunzipSync} from 'node:zlib'
     export default {fetch(){return new Response(gunzipSync(gzipSync('ok')))}}`,
  );
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [
      phinbel.vite(),
      cloudflare({
        types: { generate: false },
        viteEnvironment: { name: 'primary' },
        auxiliaryWorkers: [{ config: auxiliary }],
      }),
    ],
  });
  await builder.buildApp();
  for (const target of [worker, auxiliary]) {
    const dir = builder.environments[target.name].config.build.outDir;
    const code = await readFile(join(dir, 'index.js'), 'utf8');
    assert.equal(/from\s*['"]node:zlib['"]/.test(code), target === worker);
    assert.deepEqual(await request(code, target.compatibilityFlags), { status: 200, body: 'ok' });
  }
});

test('Cloudflare Vite uses cloudflare.config.ts for zlib even with a leftover Wrangler file', async (t) => {
  const root = await project(t);
  await writeFile(
    join(root, 'wrangler.json'),
    JSON.stringify({
      compatibility_date: '2025-10-01',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import {gzipSync,gunzipSync} from 'node:zlib'
    export default { fetch(){return new Response(gunzipSync(gzipSync('ok')))} }
  `,
  );
  for (const dynamic of [false, true]) {
    const flags = ['nodejs_compat', 'no_nodejs_zlib'];
    await writeFile(
      join(root, 'cloudflare.config.ts'),
      `
      export const api = {name:'example',entrypoint:'worker.js',compatibilityDate:'2025-10-01',
        compatibilityFlags:${dynamic ? 'getFlags()' : JSON.stringify(flags)}};
      function getFlags(){return ${JSON.stringify(flags)}}
      export default { worker: api };
    `,
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'error',
      plugins: [phinbel.vite(), cloudflare({ types: { generate: false } })],
    });
    await builder.buildApp();
    const code = await readFile(
      join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
      'utf8',
    );
    assert.equal(/from\s*['"]node:zlib['"]/.test(code), false);
    assert.deepEqual(await request(code, flags), { status: 200, body: 'ok' });
  }
});
