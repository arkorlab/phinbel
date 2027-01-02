import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { rules } from 'phinbel/core';

const require = createRequire(import.meta.url);

function adapter(name, version) {
  const row = rules.find(
    (r) => r.name === name && r.version === version && r.replacement.endsWith('.cjs'),
  );
  assert.equal(row?.strategy, 'adapter', name + '@' + version);
  return require('../dist/' + row.replacement);
}

test('random byte and ID adapters preserve synchronous, callback and Promise APIs', async (t) => {
  const sizes = [];
  t.mock.method(crypto, 'getRandomValues', (bytes) => {
    sizes.push(bytes.byteLength);
    return bytes.fill(255);
  });
  const randomBytes = adapter('randombytes', '2.1.0');
  const bytes = adapter('random-bytes', '1.0.0');
  const uid = adapter('uid-safe', '2.1.5');
  const secure = adapter('secure-random', '1.1.2');
  assert.deepEqual(randomBytes(65537), Buffer.alloc(65537, 255));
  assert.deepEqual(sizes, [65536, 1]);
  assert.deepEqual(randomBytes(0), Buffer.alloc(0));
  assert.deepEqual(secure(2), [255, 255]);
  assert.deepEqual(secure.randomArray(2), [255, 255]);
  assert.deepEqual(secure.randomBuffer(2), Buffer.of(255, 255));
  assert.deepEqual(secure.randomUint8Array(2), Uint8Array.of(255, 255));
  assert.throws(() => secure(2, { type: 'other' }), /unsupported/);
  for (const [generate, expected] of [
    [randomBytes, Buffer.of(255, 255)],
    [bytes, Buffer.of(255, 255)],
    [uid, '__8'],
  ]) {
    if (generate !== randomBytes) {
      assert.deepEqual(generate.sync(2), expected);
      assert.deepEqual(await generate(2), expected);
      await assert.rejects(generate(-1), RangeError);
      assert.throws(() => generate.sync(-1), RangeError);
    }
    let returned = false;
    const callback = new Promise((resolve, reject) => {
      assert.equal(
        generate(2, (err, result) => {
          if (err) reject(err);
          else resolve([returned, result]);
        }),
        undefined,
      );
    });
    returned = true;
    assert.deepEqual(await callback, [true, expected]);
    assert.throws(() => generate(1, 'callback'), TypeError);
    assert.throws(() => generate(-1, () => {}), RangeError);
  }
});

test('randomfill respects the backing view, element width and callback overloads', async (t) => {
  const { randomFill, randomFillSync } = adapter('randomfill', '1.0.4');
  t.mock.method(crypto, 'getRandomValues', (bytes) => bytes.fill(42));
  const bytes = new Uint8Array(12);
  const view = new Uint16Array(bytes.buffer, 2, 4);
  assert.equal(randomFillSync(view, 1, 2), view);
  assert.deepEqual([...bytes], [0, 0, 0, 0, 42, 42, 42, 42, 0, 0, 0, 0]);
  const data = new DataView(bytes.buffer, 3, 6);
  assert.equal(randomFillSync(data), data);
  assert.deepEqual([...bytes], [0, 0, 0, 42, 42, 42, 42, 42, 42, 0, 0, 0]);
  bytes.fill(0);
  randomFillSync(view, 0.75);
  assert.deepEqual(bytes, new Uint8Array(12).fill(42, 3, 10));
  assert.throws(() => randomFillSync(view, 3.99, 0.6), RangeError);
  assert.throws(() => randomFillSync(view, 4.01, 0), RangeError);
  const slice = bytes.subarray(3, 9);
  for (const args of [[], [1], [1, 2]]) {
    bytes.fill(0);
    const actual = await new Promise((resolve, reject) => {
      randomFill(slice, ...args, (error, target) => (error ? reject(error) : resolve(target)));
    });
    assert.equal(actual, slice);
    const start = 3 + (args[0] ?? 0);
    assert.deepEqual(bytes, new Uint8Array(12).fill(42, start, args.length === 2 ? start + 2 : 9));
  }
  assert.equal(randomFillSync(bytes.buffer), bytes.buffer);
  assert.throws(() => randomFillSync(slice, 3, 4), RangeError);
  assert.throws(() => randomFillSync(slice, -1), RangeError);
  assert.throws(() => randomFillSync('invalid'), TypeError);
  assert.throws(() => randomFill(slice, 0, 1), TypeError);
});

test('SDK Buffer views share memory while buffer-from copies the selected bytes', () => {
  const copy = adapter('buffer-from', '1.1.2');
  const legacy = adapter('@aws-sdk/util-buffer-from', '1.0.0-gamma.7');
  const aws = adapter('@aws-sdk/util-buffer-from', '1.0.0-rc.1');
  const smithy = adapter('@smithy/util-buffer-from', '4.5.2');
  for (const sdk of [legacy, aws, smithy]) {
    const data = Uint8Array.of(0, 1, 2, 3);
    const output = sdk.fromArrayBuffer(data.buffer, 1, 2);
    const copied = copy(data.buffer, 1, 2);
    assert.deepEqual(output, Buffer.of(1, 2));
    output[0] = 255;
    assert.equal(data[1], 255);
    assert.deepEqual(copied, Buffer.of(1, 2));
    assert.deepEqual(sdk.fromString('4piV', 'base64'), Buffer.from('☕'));
    const error = sdk === legacy ? 'Error' : 'TypeError';
    assert.throws(() => sdk.fromArrayBuffer(data), { name: error });
    assert.throws(() => sdk.fromString(data), { name: error });
    assert.throws(() => sdk.fromArrayBuffer(data.buffer, 3, 2), RangeError);
  }
  assert.throws(() => copy(5), TypeError);
  assert.throws(() => copy(new ArrayBuffer(2), 1, 2), RangeError);
});

test('Base64 and CRC adapters agree with the installed Node packages for binary input', () => {
  const btoa = adapter('btoa', '1.2.1');
  const atob = adapter('atob', '2.1.2');
  const url = adapter('base64url', '3.0.1');
  const strict = adapter('base64-url', '3.0.1');
  const crc = adapter('buffer-crc32', '1.0.0');
  const reference = require('buffer-crc32');
  for (const sample of ['', '☕', '\ufeffa', 'x'.repeat(257), Buffer.of(0, 251, 255)]) {
    const bytes = Buffer.from(sample);
    assert.equal(btoa(bytes), require('btoa')(bytes));
    assert.equal(atob(btoa(bytes)), bytes.toString('latin1'));
    assert.equal(url(sample), require('base64url')(sample));
    assert.deepEqual(url.toBuffer(url(sample)), bytes);
    assert.equal(url.toBase64(url(sample)), btoa(bytes));
    assert.equal(strict.decodeStrict(url(sample), 'hex'), bytes.toString('hex'));
    const seed = reference('prefix');
    assert.deepEqual(crc(sample, seed), reference(sample, seed));
    assert.equal(crc.signed(sample), reference.signed(sample));
    assert.equal(crc.unsigned(sample), reference.unsigned(sample));
  }
  for (const input of ['A', 'AA', 'AB', 'AAA', 'AAB', '-_8', '+/8=', 'Zg==', 'Z g', 'Zg\n', 1]) {
    assert.equal(strict.isCanonical(input), require('base64-url').isCanonical(input));
  }
  for (let i = 0; i < 128; i++) {
    for (const prefix of ['', 'A', 'AA', 'AAA']) {
      const text = prefix + String.fromCharCode(i);
      assert.equal(strict.isCanonical(text), require('base64-url').isCanonical(text), text);
    }
  }
  assert.equal(atob('-_8'), '\xfb\xff');
  assert.equal(url, url.default);
  assert.equal(url, url.encode);
  assert.equal(strict.decode('Zh'), 'f');
  assert.throws(() => strict.decodeStrict('Zh'), SyntaxError);
  assert.throws(() => strict.decodeStrict(null), TypeError);
  assert.equal(adapter('base64-url', '2.3.3').decodeStrict, undefined);
});

test('MongoDB Zstandard exchanges frames with Node and rejects invalid inputs asynchronously', async () => {
  const zstd = adapter('@mongodb-js/zstd', '8.0.0');
  for (const input of [
    Buffer.alloc(0),
    Buffer.from('A☕B').subarray(1, 4),
    Buffer.from('xyz'.repeat(50000)),
  ]) {
    const frame = await zstd.compress(input, 3);
    assert.ok(Buffer.isBuffer(frame));
    assert.deepEqual(zstdDecompressSync(frame), input);
    const native = zstdCompressSync(input);
    const view = Buffer.concat([Buffer.of(0), native, Buffer.of(1)]).subarray(1, -1);
    assert.deepEqual(await zstd.decompress(view), input);
  }
  await assert.rejects(zstd.compress('text'), TypeError);
  await assert.rejects(zstd.compress(new Uint8Array(), '3'), TypeError);
  await assert.rejects(zstd.decompress(new Uint16Array()), TypeError);
  await assert.rejects(zstd.decompress(Uint8Array.of(1, 2, 3)), /^Error: zstd:/);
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
  for (const data of ['YQ', 'Y Q==', '_w==', 'YQ==more', '====', 'YQ==Zg==']) {
    assert.deepEqual(early.fromBase64(data), new Uint8Array(Buffer.from(data, 'base64')));
    assert.throws(() => strict.fromBase64(data), TypeError);
    assert.throws(() => smithy.fromBase64(data), TypeError);
  }
  for (const [data, expected] of [
    ['a\ud83db', '69'],
    ['T\u0157Fu', '4c5b'],
    ['YQ\u013d\u013dZg', '610660'],
  ]) {
    const bytes = early.fromBase64(data);
    assert.equal(bytes.constructor, Uint8Array);
    assert.deepEqual(bytes, new Uint8Array(Buffer.from(expected, 'hex')));
    assert.throws(() => strict.fromBase64(data), TypeError);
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

test('sse4_crc32 6 and 7 validate the native calculate argument list', () => {
  for (const version of ['6.0.0', '6.0.1', '7.0.0']) {
    const { calculate } = adapter('sse4_crc32', version);
    assert.equal(calculate(), 0);
    assert.equal(calculate('abc'), 910901175);
    assert.equal(calculate('abc', 0), 910901175);
    assert.equal(calculate('abc', 1), 2466950601);
    for (const seed of [undefined, null, '1', false])
      assert.throws(() => calculate('abc', seed), TypeError);
    assert.throws(() => calculate('abc', 0, 1), TypeError);
    assert.throws(() => calculate(undefined), TypeError);
  }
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
  for (const row of rules.filter(
    (r) => r.name === 'nanoid' && r.strategy === 'adapter' && parseInt(r.version) >= 3,
  )) {
    const { customRandom } = require('../dist/' + row.replacement);
    const browser = row.entry.includes('.browser.');
    const requested = [];
    const generate = customRandom('0123456789', 10, (size) => {
      requested.push(size);
      return Uint8Array.from({ length: size }, (_, i) => i % 10);
    });
    assert.equal(generate(), browser ? '4321098765' : '3210987654', row.entry);
    assert.deepEqual(requested, [browser ? 25 : 24]);
  }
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

test('the private Buffer writes only complete hex pairs and stops at the first bad digit', () => {
  const { Buffer: Local } = require('../dist/adapters/buffer-shim.cjs');
  for (const input of ['1g', 'ddfX', 'A', 'aBc', 'ff12xxab', ' 1', '-a', '+1', '0x', 'aa00bB']) {
    assert.equal(
      Local.from(input, 'HEX').toString('hex'),
      Buffer.from(input, 'hex').toString('hex'),
    );
    for (const size of [0, 1, 2, 4]) {
      const write = (B) => {
        const dest = B.alloc(6, 0x2a);
        return [dest.write(input, 1, size, 'hex'), dest.toString('hex')];
      };
      assert.deepEqual(write(Local), write(Buffer), input + ' size ' + size);
    }
  }
});

test('Buffer conversions use Node 26.15 decoding even when the build runs on Node 24', () => {
  const { Buffer: Local } = require('../dist/adapters/buffer-shim.cjs');
  const fromString = [
    adapter('buffer-from', '1.1.2'),
    adapter('@aws-sdk/util-buffer-from', '1.0.0-gamma.7').fromString,
    adapter('@aws-sdk/util-buffer-from', '1.0.0-rc.1').fromString,
    adapter('@smithy/util-buffer-from', '4.5.2').fromString,
  ];
  // The low bytes of these non-ASCII code units are valid digits, '+' or '='.
  // Check the Node 26.15 results independently of the test runner's Buffer.
  for (const [input, encodings, hex] of [
    ['\u0131\u0146', ['hex', 'HEX'], ''],
    ['aa\u0131Fff', ['hex'], 'aa'],
    ['a\ud83db', ['base64', 'BASE64URL'], '69'],
    ['\u0141B', ['Base64', 'base64url'], ''],
    ['YQ\u013dZg', ['base64', 'base64url'], '610660'],
    ['f8\u012bADB9', ['base64', 'base64url'], '7fc00307'],
    ['-_8\u0100=', ['base64', 'base64url'], 'fbff'],
  ]) {
    for (const encoding of encodings) {
      assert.equal(Local.from(input, encoding).toString('hex'), hex);
      for (const from of fromString) {
        assert.deepEqual(from(input, encoding), Buffer.from(hex, 'hex'));
      }
      for (const length of [0, 1, 2, 6]) {
        const dest = Local.alloc(8, 0x2a);
        const expected = hex.slice(0, length * 2);
        assert.equal(dest.write(input, 1, length, encoding), expected.length / 2);
        assert.equal(dest.toString('hex'), '2a' + expected + '2a'.repeat(7 - expected.length / 2));
      }
    }
  }
});

test('permissive Base64 adapters discard non-ASCII units after version-specific padding', () => {
  const value = 'f8\u012bADB9';
  const expected = Buffer.from('7fc00307', 'hex');
  assert.equal(adapter('atob', '2.1.2')(value), expected.toString('latin1'));
  for (const version of ['2.0.0', '2.3.3', '3.0.1']) {
    const url = adapter('base64-url', version);
    assert.equal(url.decode(value, 'hex'), '7fc00307');
    assert.equal(url.encode(value, 'base64'), 'f8ADBw');
    if (url.decodeBytes) {
      assert.deepEqual(url.decodeBytes(value), new Uint8Array(expected));
      assert.throws(() => url.decodeStrict(value), SyntaxError);
    }
  }
  const url = adapter('base64url', '3.0.1');
  assert.equal(url.toBase64(value), 'f8\u012bADB=');
  assert.deepEqual(url.toBuffer(value), Buffer.from('7fc003', 'hex'));
});

test('base64url pads in bytes at the original string length', () => {
  const original = require('base64url');
  // The published pad-string helper writes UTF-8 into a buffer, then
  // overwrites bytes starting at input.length, even inside a character.
  assert.equal(original.toBase64('漢'), '\ufffd===');
  for (const version of ['2.0.0', '3.0.0', '3.0.1']) {
    const url = adapter('base64url', version);
    for (const value of ['æ', '漢', '🍵!', 'a-漢b', '\ud800abcx', 'Zg', '-_8', Buffer.from('漢')]) {
      assert.equal(url.toBase64(value), original.toBase64(value));
      // Node 24 interprets the low byte of non-ASCII characters as Base64.
      const encoded = original.toBase64(value).replace(/[^\x00-\x7f]/g, '');
      assert.deepEqual(url.toBuffer(value), Buffer.from(encoded, 'base64'));
    }
  }
});

test('base64-url 2.x defaults falsy decoding encodings to UTF-8', () => {
  for (const version of ['2.0.0', '2.3.3']) {
    const url = adapter('base64-url', version);
    for (const encoding of [undefined, '', null]) assert.equal(url.decode('4piV', encoding), '☕');
    assert.throws(() => url.decode('4piV', 'invalid'), TypeError);
  }
});

test('base64-url keeps string padding separate from base64url byte padding', () => {
  const original = require('base64-url');
  for (const version of ['2.0.0', '2.3.3', '3.0.1']) {
    const url = adapter('base64-url', version);
    for (const input of [Buffer.from('Zg'), Buffer.from('漢')]) {
      assert.equal(url.unescape(input), original.unescape(input));
      if (!url.decodeBytes)
        assert.equal(
          url.decode(input, 'hex'),
          Buffer.from(original.unescape(input).replace(/[^\x00-\x7f]/g, ''), 'base64').toString(
            'hex',
          ),
        );
    }
    for (const value of ['æ', '漢', '🍵!', 'a-漢b', 'ŁB', 'Zg', '-_8']) {
      assert.equal(url.unescape(value), original.unescape(value));
      const ascii = value.replace(/[^\x00-\x7f]/g, '');
      assert.equal(url.decode(value, 'hex'), original.decode(ascii, 'hex'));
      if (url.decodeBytes) assert.deepEqual(url.decodeBytes(value), original.decodeBytes(ascii));
    }
  }
});

test('the private Buffer matches Node for UTF-8 boundaries and unpadded base64url', () => {
  const { Buffer: Local } = require('../dist/adapters/buffer-shim.cjs');
  assert.notEqual(Local, Buffer);
  assert.notEqual(Local, require('phinbel-buffer').Buffer);
  for (const text of ['Zg=', 'Zg==', 'YQ==Zg==', 'Zg==\n', 'a!b#']) {
    assert.equal(Local.byteLength(text, 'base64url'), Buffer.byteLength(text, 'base64url'));
    assert.equal(
      Local.from(text, 'base64url').toString('hex'),
      Buffer.from(text, 'base64url').toString('hex'),
    );
  }
  for (const length of [0, 1, 2, 3, 4, 127, 255, 256, 4097, 65536]) {
    const source = Uint8Array.from({ length: length + 4 }, (_, i) => (197 * i + 37) & 255).subarray(
      2,
      length + 2,
    );
    const expected = Buffer.from(source).toString('base64url');
    const b = Local.from(source);
    assert.equal(b.toString('BASE64URL'), expected);
    assert.equal(Local.byteLength(expected, 'base64url'), length);
    assert.deepEqual(Uint8Array.from(Local.from(expected, 'Base64Url')), source);
  }
  for (const str of ['\ufeff☕', 'a\ud800\ud800', '\ud800\udc00', '\udc00', '🍵☕a']) {
    assert.equal(Local.byteLength(str), Buffer.byteLength(str));
    for (let size = 0; size <= 8; size++) {
      const write = (B) => {
        const out = B.alloc(12, 0x2a);
        return [out.write(str, 2, size), out.toString('hex')];
      };
      assert.deepEqual(write(Local), write(Buffer));
    }
  }
  for (const lead of [0xc2, 0xe0, 0xe2, 0xed, 0xf0, 0xf4]) {
    for (let i = 0; i < 256; i++) {
      const bytes = [lead, i, 0x80, 0x80];
      for (let end = 1; end <= 4; end++) {
        assert.equal(
          Local.from(bytes).toString('utf8', 0, end),
          Buffer.from(bytes).toString('utf8', 0, end),
        );
      }
    }
  }
});
