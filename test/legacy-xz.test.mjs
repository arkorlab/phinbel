import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';

import api from '../dist/adapters/xz/legacy.cjs';

test('the legacy XZ adapter reads standard XZ and preserves binary data and options', () => {
  // printf 'Worker XZ\n' | xz --check=crc64
  const reference = Buffer.from(
    '/Td6WFoAAATm1rRGBMAOCiEBFgAAAAAAAAAAAEoGmCUBAAlXb3JrZXIgWFoKAAAACW+uRzAkj5YAASoKHZA4rx+2830BAAAAAARZWg==',
    'base64',
  );
  assert.equal(api.unxzSync(reference).toString(), 'Worker XZ\n');
  assert.equal(api.hasThreads(), false);
  assert.equal(api.xzSync('')[7], api.check.NONE);
  const input = Buffer.of(10, 0, 255, 128, 10).subarray(1, 4);
  for (const check of [0, 1, 4, 10]) {
    const options = Object.freeze({ check, preset: 0, filters: [api.filter.LZMA2] });
    const encoded = api.xzSync(input, options);
    assert.ok(Buffer.isBuffer(encoded));
    assert.equal(encoded[7], check);
    assert.deepEqual(api.unxzSync(encoded), input);
  }
  assert.throws(() => api.xzSync(10), TypeError);
  assert.throws(() => api.xzSync('abc', { check: 7 }), { code: 8, errno: 8 });
  assert.throws(() => api.xzSync('abc', { filters: [api.filter.X86] }), { code: 8 });
  assert.throws(() => api.createXz({ chunkSize: 0 }), RangeError);
  assert.throws(() => api.unxzSync(reference, { memlimit: 1n }), { code: 6, errno: 6 });
  reference[30] ^= 1;
  assert.throws(() => api.unxzSync(reference), { code: 9, errno: 9 });
});

test('the legacy XZ callbacks are asynchronous and own their input', async () => {
  const bytes = Buffer.from('雪☕');
  const packed = promisify(api.xz)(bytes, { check: api.check.SHA256 });
  bytes.fill(0);
  const encoded = await packed;
  assert.equal(encoded[7], 10);
  assert.deepEqual(await promisify(api.unxz)(encoded), Buffer.from('雪☕'));
  assert.throws(() => api.xz('no callback'), TypeError);
  assert.throws(() => api.xz(42, () => {}), TypeError);
  let sync = true;
  const calls = [];
  api.unxz(encoded, { memlimit: 1 }, (error, value) => {
    calls.push([sync, error.errno, error.code, error.message, value]);
  });
  sync = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [[false, 6, 6, api.messages[6], undefined]]);
});

test('legacy XZ streams copy writes, support flush and close, and propagate errors', async () => {
  const encoder = api.createXz({ chunkSize: 5 }, { highWaterMark: 2 });
  const decoder = api.createUnxz({ chunkSize: 3 });
  assert.ok(encoder instanceof api.Xz && decoder instanceof api.Unxz);
  assert.ok(encoder instanceof Transform && decoder instanceof Transform);
  assert.equal(encoder.writableHighWaterMark, 2);
  const chunks = [];
  encoder.pipe(decoder).on('data', (chunk) => chunks.push(chunk));
  const end = once(decoder, 'end');
  const prefix = Buffer.from('abc');
  encoder.write(prefix);
  await new Promise((resolve) => encoder.flush(resolve));
  prefix.fill(0);
  encoder.end('☕!');
  await end;
  assert.ok(
    chunks.length > 1 && chunks.every((chunk) => Buffer.isBuffer(chunk) && chunk.length <= 3),
  );
  assert.equal(Buffer.concat(chunks).toString(), 'abc☕!');
  await new Promise((resolve) => encoder.flush(1, resolve));
  await new Promise((resolve) => encoder.close(resolve));
  const broken = new api.Unxz();
  const failed = once(broken, 'error');
  broken.end('x');
  const [error] = await failed;
  assert.equal(error.code, 10);
  assert.equal(error.errno, error.code);
});
