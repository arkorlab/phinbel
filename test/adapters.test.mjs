import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { rules } from 'phinbel/core';

const require = createRequire(import.meta.url);

function adapter(name, version) {
  const row = rules.find(
    (r) => r.name === name && r.version === version && r.replacement.endsWith('.cjs'),
  );
  assert.equal(row?.strategy, 'adapter', name + '@' + version);
  return require('../dist/' + row.replacement);
}

test('Node XZ memory estimates reject unsupported presets and allow the EXTREME flag', () => {
  const { easyEncoderMemusage, LZMA_PRESET_EXTREME } = require('../dist/adapters/xz/binding.js');
  for (let level = 0; level <= 9; level++) {
    const estimate = easyEncoderMemusage(level);
    assert.ok(estimate > 0 && estimate < 0xffffffff);
    assert.equal(easyEncoderMemusage(level | LZMA_PRESET_EXTREME), estimate);
    assert.equal(easyEncoderMemusage(level + LZMA_PRESET_EXTREME), estimate);
  }
  for (const preset of [10, 32, 0x40000006, 10 | LZMA_PRESET_EXTREME, -1])
    assert.equal(easyEncoderMemusage(preset), 0xffffffff);
  assert.throws(() => easyEncoderMemusage('6'), TypeError);
});

test('sse4_crc32 preserves the accumulator and return type across API changes', () => {
  for (const version of ['1.0.0', '1.1.0', '2.0.0', '2.1.0', '3.0.1', '5.4.0']) {
    const crc = adapter('sse4_crc32', version);
    const expected = version.startsWith('1.') ? 1491335712 : 0xe3069283;
    const partial = new crc.CRC32('1234');
    const result = partial.update('56789');
    assert.equal(partial.crc(), expected);
    if (version === '1.0.0') assert.equal(result, undefined);
    else if (parseInt(version) < 3) assert.equal(result, expected);
    else assert.equal(result, partial);
    const seed = crc.calculate('1234');
    assert.equal(new crc.CRC32('56789', seed).crc(), expected);
    assert.equal(
      crc.calculate('56789', seed),
      version.startsWith('1.') || version === '2.0.0' ? crc.calculate('56789') : expected,
    );
  }
  assert.equal(adapter('sse4_crc32', '3.0.1').isHardwareCrcSupported, false);
  const software = adapter('sse4_crc32', '5.4.0');
  assert.equal(software.isHardwareCrcSupported(), false);
  assert.equal(software.calculateInSoftware('123456789'), 0xe3069283);
  assert.throws(() => software.calculateOnHardware('abc'), /not supported/);
});

test('SDK adapters preserve padding rules, byte offsets, UTF-8 BOM and string overloads', () => {
  const early = adapter('@aws-sdk/util-base64-node', '3.29.0');
  const strict = adapter('@aws-sdk/util-base64-node', '3.32.0');
  const smithy = adapter('@smithy/util-base64', '2.2.0');
  for (const data of ['YQ', 'Y Q==', '_w==', 'YQ==more']) {
    assert.deepEqual(early.fromBase64(data), new Uint8Array(Buffer.from(data, 'base64')));
    assert.throws(() => strict.fromBase64(data), TypeError);
    assert.throws(() => smithy.fromBase64(data), TypeError);
  }
  const text = adapter('@smithy/util-utf8', '2.2.0');
  const input = '\ufeff☕';
  const bytes = text.fromUtf8(input);
  assert.equal(text.toUtf8(bytes), input);
  assert.equal(text.toUtf8(input), input);
  assert.equal(text.toUtf8(Uint8Array.of(0xff)), '\ufffd');
  const view = new DataView(bytes.buffer, bytes.byteOffset + 3, 3);
  assert.equal(strict.toBase64(text.toUint8Array(view)), '4piV');
  assert.equal(smithy.toBase64('☕'), '4piV');
  assert.throws(() => adapter('@smithy/util-base64', '2.1.1').toBase64('☕'), TypeError);
  assert.throws(() => adapter('@smithy/util-utf8', '2.1.1').toUtf8('☕'), TypeError);
});

test('get-random-values keeps the 1.2 return-value boundary and Web Crypto quota', () => {
  const legacy = adapter('get-random-values', '1.1.1');
  const current = adapter('get-random-values', '1.2.0');
  const bytes = new Uint8Array(32);
  assert.equal(legacy(bytes), undefined);
  assert.equal(current(bytes), bytes);
  assert.throws(() => current(new Uint8Array(65537)), { name: 'QuotaExceededError' });
});

test('Nano ID 3 keeps the exported alphabet and generator size behavior of each entry', () => {
  const early = adapter('nanoid', '3.0.0');
  const middle = adapter('nanoid', '3.1.27');
  const fixed = adapter('nanoid', '3.2.0');
  const flexible = adapter('nanoid', '3.3.0');
  assert.equal(
    early.urlAlphabet,
    '_-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  );
  assert.equal(
    middle.urlAlphabet,
    'ModuleSymbhasOwnPr-0123456789ABCDEFGHNRVfgctiUvz_KqYTJkLxpZXIjQW',
  );
  assert.equal(fixed.urlAlphabet, flexible.urlAlphabet);
  const random = (size) => Uint8Array.from({ length: size }, (_, i) => (i % 8) + 1);
  for (const api of [early, middle, fixed]) {
    assert.equal(api.customRandom('abcdef', 8, random)(5), 'fedcbafe');
    assert.equal(api.customAlphabet('x', 8)(5), 'xxxxxxxx');
  }
  assert.equal(flexible.customRandom('abcdef', 8, random)(5), 'fedcb');
  assert.equal(flexible.customAlphabet('x', 8)(5), 'xxxxx');
});

test('callable Nano ID releases retain lengths and alphabets without a Node random pool', () => {
  const fixed = adapter('nanoid', '0.1.1');
  const first = adapter('nanoid', '0.2.0');
  const one = adapter('nanoid', '1.3.4');
  const two = adapter('nanoid', '2.1.11');
  assert.equal(fixed(5).length, 22);
  assert.equal(first().length, 22);
  assert.equal(first(5).length, 5);
  assert.equal(one(0).length, 21);
  assert.equal(two().length, 21);
  for (const length of [1, 2, 3, 4, 17, 100000]) {
    const id1 = one(length);
    const id2 = two(length);
    assert.equal(id1.length, length);
    assert.equal(id2.length, length);
    assert.match(id1, /^[A-Za-z0-9_~]+$/);
    assert.match(id2, /^[A-Za-z0-9_-]+$/);
  }
  assert.throws(() => two(-1), RangeError);
});

test('callable uuid roots preserve byte output, offsets and v1 clock state', () => {
  for (const version of ['1.4.0', '1.4.2', '2.0.3', '3.0.0', '3.4.0']) {
    const uuid = adapter('uuid', version);
    const one = version.startsWith('1.');
    assert.equal(uuid.v4, uuid);
    assert.equal(uuid.BufferClass, one ? Buffer : undefined);
    assert.equal(uuid('binary').constructor, one ? Buffer : Array);
    const random = () => Uint8Array.from({ length: 16 }, (_, i) => i);
    const v4 = '00010203-0405-4607-8809-0a0b0c0d0e0f';
    assert.equal(uuid({ rng: random }), v4);
    const target = new Array(18).fill(255);
    assert.equal(uuid.v4({ random: random() }, target, 1), target);
    assert.deepEqual(target, [255, 0, 1, 2, 3, 4, 5, 70, 7, 136, 9, 10, 11, 12, 13, 14, 15, 255]);
    if (!version.startsWith('3.')) {
      assert.equal(uuid.unparse(target, 1), v4);
      const buf = Buffer.alloc(18, 255);
      assert.equal(uuid.parse(v4.toUpperCase(), buf, 1), buf);
      assert.deepEqual([...buf], target);
      assert.equal(uuid.unparse(uuid.parse('abc')), 'ab000000-0000-0000-0000-000000000000');
    } else assert.equal(uuid.parse, undefined);
    const options = { msecs: 12345, nsecs: 567, clockseq: 0x1234, node: [0, 1, 2, 3, 4, 5] };
    assert.equal(uuid.v1(options), '1adcf4c7-1dd2-11b2-9234-000102030405');
    const buf = new Uint8Array(17);
    assert.equal(uuid.v1({ msecs: 12345, node: options.node }, buf, 1), buf);
    assert.equal(Buffer.from(buf).toString('hex'), '001adcf4c81dd211b29234000102030405');
    assert.match(uuid.v1({ msecs: 12344 }), /-9235-/);
    assert.throws(() => uuid.v1({ ...options, nsecs: 10000 }));
  }
});

test('fixed-width adapters keep the low bytes with the native sign convention', async () => {
  const legacy = adapter('bigint-buffer', '0.1.2');
  assert.deepEqual(legacy.ToBEBuffer(0x1234n, 1), Buffer.of(0x34));
  assert.equal(legacy.LEToBigInt(Buffer.of(1, 2)), 0x0201n);

  // Expected bytes were compared with the published Linux x64 addons.
  for (const api of [
    adapter('bigint-buffer', '1.1.5'),
    adapter('@trufflesuite/bigint-buffer', '1.1.10'),
  ]) {
    assert.deepEqual(api.toBufferBE(0x1234n, 1), Buffer.of(0x34));
    assert.deepEqual(api.toBufferLE(0x1234n, 1), Buffer.of(0x34));
    assert.deepEqual(api.toBufferBE(-0x12345n, 2), Buffer.of(0x23, 0x45));
    assert.deepEqual(api.toBufferLE(-0x12345n, 2), Buffer.of(0x45, 0x23));
    assert.deepEqual(api.toBufferBE(0x123n, 4), Buffer.of(0, 0, 1, 0x23));
    assert.deepEqual(api.toBufferBE(0x1234n, 0), Buffer.alloc(0));
    assert.equal(api.toBigIntLE(Buffer.alloc(0)), 0n);
  }
  const typed = adapter('@vekexasia/bigint-buffer2', '1.1.1');
  const view = new Uint8Array(4);
  typed.toBufferLEInto(-0x12345n, view.subarray(1, 3));
  assert.deepEqual([...view], [0, 0xbb, 0xdc, 0]);
  assert.equal(typed.toBigIntLESigned(view.subarray(1, 3)), -0x2345n);
  assert.deepEqual(typed.default.toBufferBE(-0x12345n, 2), Uint8Array.of(0xdc, 0xbb));
  assert.equal(typed.fallback.toBigIntBESigned(Uint8Array.of(0xff)), -1n);
  await typed.initNative();
  assert.equal(typed.getImplementation(), 'js');
  await assert.rejects(typed.setImplementation('native'), /not available/);
});
