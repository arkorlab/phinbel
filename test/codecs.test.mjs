import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createDeflate, constants } from 'node:zlib';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

const require = createRequire(import.meta.url);
const snappy = require('../dist/adapters/codecs/snappy.cjs');
const lzma = require('../dist/adapters/codecs/lzma.cjs');
const zlib = require('../dist/adapters/codecs/zlib-sync.cjs');
const xxhash = require('../dist/adapters/xxhash.js');

// Native package outputs, so the offline suite also checks interoperability
// on platforms where the original .node files are unavailable.
test('Snappy one-shot and framed APIs use distinct formats and verify block checksums', async () => {
  const input = Buffer.from('hello world!');
  const raw = Buffer.from('DCxoZWxsbyB3b3JsZCE=', 'base64');
  const frame = Buffer.from('/wYAAHNOYVBwWQEQAABufnFRaGVsbG8gd29ybGQh', 'base64');
  assert.deepEqual(snappy.compressSync(input), raw);
  assert.equal(await snappy.uncompress(raw, { asBuffer: false }), input.toString());
  const c = new snappy.Compressor();
  assert.deepEqual(Buffer.concat([c.update(input), await c.finish()]), frame);
  await assert.rejects(c.finish(), /finished/);
  const d = new snappy.Decompressor();
  assert.deepEqual(
    Buffer.concat([
      d.update(frame.subarray(0, 14)),
      d.update(frame.subarray(14)),
      await d.finish(),
    ]),
    input,
  );
  frame[14] ^= 1;
  assert.throws(() => new snappy.Decompressor().update(frame), /checksum/);
  const stream = new snappy.Compressor(),
    reader = new snappy.Decompressor();
  const large = Buffer.alloc(135000, 55);
  assert.deepEqual(reader.update(stream.update(large)), large);
  await assert.rejects(snappy.compress(input, null, AbortSignal.abort()), { name: 'AbortError' });
});

test('LZMA, raw LZMA2 and XZ decode native data and accept incremental writes', async () => {
  const input = Buffer.from('hello world!');
  const compressed = {
    lzma: 'XQAAgAD//////////wA0GUnujekXiTozX/2LMw+l//2IcAA=',
    lzma2: 'AQALaGVsbG8gd29ybGQhAA==',
    xz: '/Td6WFoAAATm1rRGAgAhARYAAAB0L+WjAQALaGVsbG8gd29ybGQhAGF9YDL6wIOEAAEkDKYY2NgftvN9AQAAAAAEWVo=',
  };
  for (const [name, example] of Object.entries(compressed)) {
    const native = Buffer.from(example, 'base64');
    assert.deepEqual(lzma[name].decompressSync(native), input);
    const type = name[0].toUpperCase() + name.slice(1);
    const writer = new lzma[type + 'Compressor']({ preset: 1 });
    const first = Buffer.from(input.subarray(0, 4));
    writer.update(first);
    first.fill(0);
    writer.update(input.subarray(4));
    const result = await writer.finish();
    assert.deepEqual(await lzma[name].decompress(result), input);
    await assert.rejects(writer.finish(), /finished/);
    assert.throws(() => lzma[name].decompressSync(native.subarray(0, 3)));
  }
});

test('zlib-sync keeps inflater state between synchronous flushes', async () => {
  const deflater = createDeflate();
  let compressed = [];
  deflater.on('data', (b) => compressed.push(b));
  const inflater = new zlib.Inflate({ chunkSize: 128, to: 'string' });
  try {
    for (const chunk of ['☕'.repeat(273), 'end']) {
      deflater.write(chunk);
      await new Promise((resolve, reject) =>
        deflater.flush(constants.Z_SYNC_FLUSH, (e) => (e ? reject(e) : resolve())),
      );
      inflater.push(Buffer.concat(compressed), zlib.Z_SYNC_FLUSH);
      assert.equal(inflater.err, 0);
      assert.equal(inflater.result, chunk);
      compressed = [];
    }
    const bad = new zlib.Inflate();
    bad.push(Buffer.from('broken'), true);
    assert.ok(bad.err < 0);
    assert.equal(bad.result, null);
  } finally {
    deflater.destroy();
  }
});

test('xxHash keeps byte offsets, seeds, digest type and reset semantics', () => {
  const input = Buffer.from('--hello world!').subarray(2);
  assert.equal(xxhash.xxh32(input, 42), 3955418105);
  assert.equal(xxhash.xxh64(input, 42n), 9463060964451285346n);
  assert.equal(xxhash.xxh3.xxh64(input, 42n), 5964197926908822116n);
  assert.equal(xxhash.xxh3.xxh128(input, 42n), 295699990752342354746839365294191423841n);
  const hash = new xxhash.Xxh64(42n);
  hash.update('hello ').update(input.subarray(6));
  assert.equal(hash.digest(), xxhash.xxh64(input, 42n));
  hash.reset();
  assert.equal(hash.update(input).digest(), xxhash.xxh64(input));
  const secret = Uint8Array.from({ length: 192 }, (_, i) => i + 7);
  const state = xxhash.xxh3.Xxh3.withSecret(secret);
  assert.equal(state.update(input).digest(), xxhash.xxh3.xxh64WithSecret(input, secret));
  state.reset();
  assert.equal(state.update(input).digest(), xxhash.xxh3.xxh64WithSecret(input, secret));
});

test('Workers use the published native codec wrappers for callbacks and web streams', async (t) => {
  const { code } = await build(
    t,
    `
    import * as snappy from 'snappy';
    import {xz,lzma2} from '@napi-rs/lzma';
    import native from 'lzma-native';
    import lz4 from 'lz4';
    import zlib from 'zlib-sync';
    import {deflateSync} from 'node:zlib';
    import {xxh32} from '@node-rs/xxhash';
    export default {async fetch(){
      const bytes=Buffer.from('some data '.repeat(100));
      if(!lz4.decode(lz4.encode(bytes)).equals(bytes))throw new Error('lz4');
      if(xxh32('hello')!==0xfb0077f9)throw new Error('XXH32');
      const decoder=new zlib.Inflate();
      decoder.push(deflateSync(bytes),true);
      if(!decoder.result.equals(bytes))throw new Error('inflate');
      const compressed=await new Promise((resolve,reject)=>native.compress(bytes,1,(data,err)=>err?reject(err):resolve(data)));
      if(!xz.decompressSync(compressed).equals(bytes))throw new Error('native xz');
      if(!(await native.decompress(xz.compressSync(bytes))).equals(bytes))throw new Error('reverse xz');
      for (const codec of [snappy,xz,lzma2]){
        const readable=new ReadableStream({start(c){c.enqueue(bytes.subarray(0,8));c.enqueue(bytes.subarray(8));c.close()}});
        const compressed=codec.compressStream(readable);
        const plain=(codec.decompressStream??codec.uncompressStream)(compressed);
        if(!Buffer.from(await new Response(plain).arrayBuffer()).equals(bytes))throw new Error('stream');
      }
      return new Response('ok');
    }};
  `,
  );
  assert.deepEqual(await request(code, [], '2026-12-17'), { status: 200, body: 'ok' });
});
