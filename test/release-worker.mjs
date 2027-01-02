// Run the same assertions on plain Workers and Workers with Node compatibility.
// Only the stream test needs Node modules, so load them inside that test.
function equal(value, expected) {
  if (value !== expected) throw new Error('Expected ' + expected + ', got ' + value);
}

function throws(fn, type = Error) {
  try {
    fn();
  } catch (error) {
    if (error instanceof type) return;
    throw error;
  }
  throw new Error('Expected ' + type.name);
}

const Bytes = globalThis.Buffer ?? Uint8Array;
const encoder = new TextEncoder();
// Plain Workers use our Node 26.15 shim. Native Workers retain their own Buffer.
const malformed = 'a\ud83db';
const decoded = globalThis.Buffer?.from(malformed, 'base64').toString('hex') ?? '69';

async function exercise(name, version, entry, api) {
  const data = Bytes.from(encoder.encode('123456789'));
  switch (name) {
    case 'bcrypt': {
      const salt = api.genSaltSync(4);
      const digest = await api.hash(data, salt);
      equal(api.compareSync(data, digest), true);
      equal(await api.compare('different', digest), false);
      break;
    }
    case '@node-rs/bcrypt': {
      const digest = api.hashSync(data, { cost: 4 });
      equal(await api.verify(data, digest), true);
      equal(api.parseOptions(digest).cost, 4);
      break;
    }
    case 'argon2':
    case '@node-rs/argon2': {
      const digest = await api.hash(data, { memoryCost: 32, timeCost: 2, parallelism: 1 });
      equal(await api.verify(digest, data), true);
      equal(await api.verify(digest, 'different'), false);
      break;
    }
    case '@node-rs/xxhash':
      equal(api.xxh32('hello'), 0xfb0077f9);
      equal(new api.Xxh64().update('hello').digest(), 0x26c7827d889f6da3n);
      break;
    case 'better-sqlite3':
    case 'libsql': {
      const db = new api(':memory:');
      equal(db.prepare('SELECT ? + 1 AS n').get(41).n, 42);
      db.close();
      break;
    }
    case 'sql.js': {
      const SQL = await api();
      const db = new SQL.Database();
      equal(db.exec('SELECT 42 AS n')[0].values[0][0], 42);
      db.close();
      break;
    }
    case 'sharp': {
      const encoded = await api({ create: { width: 4, height: 3, channels: 3, background: 'red' } })
        .resize(2, 2)
        .png()
        .toBuffer();
      const info = await api(encoded).metadata();
      equal(info.width, 2);
      equal(info.height, 2);
      break;
    }
    case 'zlib-sync': {
      const inflater = new api.Inflate();
      inflater.push(Bytes.from([120, 156, 243, 200, 4, 0, 0, 251, 0, 178]), true);
      equal(inflater.result.toString(), 'Hi');
      break;
    }
    case 'snappy':
      equal((await api.uncompress(api.compressSync(data))).toString(), '123456789');
      break;
    case 'lzma':
      equal(api.decompress(api.compress('hello', 1)), 'hello');
      break;
    case 'lzma-native':
      equal((await api.decompress(await api.compress(data))).toString(), '123456789');
      break;
    case '@napi-rs/lzma': {
      const codec = api.xz ?? api;
      equal(codec.decompressSync(codec.compressSync(data)).toString(), '123456789');
      break;
    }
    case 'd3-dsv':
      equal(api.csvParse('a,b\nx,y')[0].b, 'y');
      break;
    case 'safe-buffer':
    case 'safer-buffer': {
      const { Buffer: Local } = api;
      equal(Local.from('☕').toString('hex'), 'e29895');
      equal(Local.from('ddfX', 'hex').toString('hex'), 'dd');
      equal(Local.from(malformed, 'base64').toString('hex'), decoded);
      equal(Local.alloc(3).toString('hex'), '000000');
      equal(Local.isBuffer(Local.from(data)), true);
      throws(() => Local.from(3), TypeError);
      if (name === 'safer-buffer') {
        equal(typeof Local, 'object');
        equal(api.SlowBuffer, undefined);
        equal(Local.allocUnsafe, undefined);
        equal(Local.allocUnsafeSlow, undefined);
        equal(api.constants.MAX_LENGTH, api.kMaxLength);
      } else {
        equal(Local.allocUnsafe(3).length, 3);
        equal(Local.allocUnsafeSlow(4).length, 4);
        equal(Local.isBuffer(new api.SlowBuffer(5)), true);
        if (globalThis.Buffer) equal(Local, globalThis.Buffer);
      }
      break;
    }
    case 'uncrypto':
      equal(api.default.subtle, crypto.subtle);
      equal(api.getRandomValues(data), data);
      equal(api.randomUUID()[14], '4');
      break;
    case 'bcryptjs': {
      const bcrypt = api.default ?? api;
      equal(bcrypt.genSaltSync().length, 29);
      equal((await bcrypt.genSalt()).length, 29);
      break;
    }
    case 'crypto-random-string': {
      const generate = api.default ?? api;
      const legacy = /^[12]\./.test(version);
      equal(/^[0-9a-f]{9}$/.test(generate(legacy ? 9 : { length: 9 })), true);
      if (!legacy) equal(generate({ length: 5, characters: 'x' }), 'xxxxx');
      if (/^(3\.3|[45]\.)/.test(version)) {
        const asyncGenerate = api.cryptoRandomStringAsync ?? generate.async;
        const result = asyncGenerate({ length: 7, type: 'base64' });
        equal(typeof result.then, 'function');
        equal((await result).length, 7);
        equal(await asyncGenerate({ length: 3, characters: 'x' }), 'xxx');
      }
      break;
    }
    case 'ulid':
    case 'ulidx': {
      const id = api.ulid(123456789);
      if (name === 'ulid' && version.startsWith('2.')) {
        equal(id.length, 26);
        equal(typeof api.detectPrng(false)(), 'number');
      } else equal(api.isValid(id), true);
      equal(api.decodeTime(id), 123456789);
      const next = api.monotonicFactory(() => 0);
      equal(next(1) < next(1), true);
      break;
    }
    case '@smithy/uuid':
      equal(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(api.v4()),
        true,
      );
      break;
    case 'randombytes':
      equal(api(17).toString('hex').length, 34);
      equal((await new Promise((resolve) => api(5, (_, bytes) => resolve(bytes)))).length, 5);
      break;
    case 'randomfill': {
      const array = new Uint8Array(8);
      equal(api.randomFillSync(array, 1, 6), array);
      equal(
        await new Promise((resolve) => api.randomFill(array, 1, 6, (_, view) => resolve(view))),
        array,
      );
      equal(array[0] + array[7], 0);
      throws(() => api.randomFillSync(array, 7, 2), RangeError);
      break;
    }
    case 'random-bytes':
      equal((await api(5)).length, 5);
      equal(api.sync(17).toString('hex').length, 34);
      break;
    case 'uid-safe':
      equal(/^[A-Za-z0-9_-]{23}$/.test(await api(17)), true);
      equal(api.sync(1).length, 2);
      break;
    case 'secure-random':
      equal(Array.isArray(api(1)), true);
      equal(api.randomUint8Array(4).constructor, Uint8Array);
      equal(api.randomBuffer(8).toString('hex').length, 16);
      break;
    case 'atob':
      equal(api('AP8='), '\x00\xff');
      if (entry === 'node-atob.js') equal(api.atob, api);
      break;
    case 'btoa':
      equal(api('\x00\xff'), 'AP8=');
      break;
    case 'base64url':
      equal(api, api.encode);
      equal(api('fbff', 'hex'), '-_8');
      equal(api.toBuffer('-_8').toString('hex'), 'fbff');
      equal(api.toBase64('漢'), '\ufffd===');
      equal(api.decode('-_8', 'base64url'), '-_8');
      equal(api.decode(api('☕')), '☕');
      break;
    case 'base64-url':
      equal(api.encode('fbff', 'hex'), '-_8');
      equal(api.decode('-_8', 'hex'), 'fbff');
      equal(api.unescape('-_8'), '+/8=');
      equal(api.unescape('漢'), '漢===');
      if (version.startsWith('3.')) {
        equal(api.default.decodeStrict('4piV'), '☕');
        equal(api.decodeBytes('-_8').join(','), '251,255');
        throws(() => api.decodeStrict('Zh'), SyntaxError);
      }
      break;
    case 'buffer-from':
    case '@aws-sdk/util-buffer-from':
    case '@smithy/util-buffer-from': {
      const bytes = (api.fromString ?? api)('e29895', 'hex');
      equal(bytes.toString(), '☕');
      equal((api.fromString ?? api)('1g', 'hex').length, 0);
      equal((api.fromString ?? api)(malformed, 'base64').toString('hex'), '69');
      equal((api.fromString ?? api)('-_8', 'base64url').toString('hex'), 'fbff');
      const part = (api.fromArrayBuffer ?? api)(bytes.buffer, bytes.byteOffset + 1, 2);
      equal(part.toString('hex'), '9895');
      bytes[1] = 0;
      equal(part[0], name === 'buffer-from' ? 0x98 : 0);
      if (globalThis.Buffer) equal(Buffer.isBuffer(part), true);
      break;
    }
    case 'buffer-crc32': {
      const crc = api.default ?? api;
      equal(crc('56789', crc('1234')).toString('hex'), 'cbf43926');
      equal(crc.unsigned('123456789'), 0xcbf43926);
      equal(crc.signed('123456789'), 0xcbf43926 | 0);
      break;
    }
    case '@mongodb-js/zstd': {
      const frame = await api.compress(data, 3);
      equal(frame.toString('hex', 0, 4), '28b52ffd');
      equal((await api.decompress(frame)).toString(), '123456789');
      break;
    }
    case 'ssh2': {
      if (entry === 'lib/protocol/zlib.js') {
        const reader = new api.ZlibPacketReader();
        const writer = new api.ZlibPacketWriter({
          _cipher: { allocPacket: (size) => Buffer.alloc(size + 5) },
        });
        // Keep the compression dictionary across packets. Include data larger
        // than ssh2's output buffer so the reader has to drain it twice.
        for (const packet of [data, Buffer.alloc(33000, 65), data]) {
          const payload = writer.finalize(packet).subarray(5);
          equal(reader.read(payload).equals(packet), true);
        }
        writer.cleanup();
        reader.cleanup();
        break;
      }
      const Client = api.Client ?? api;
      equal(typeof new Client().connect, 'function');
      break;
    }
    case 'ssh2-streams':
      equal(typeof api.SFTPStream, 'function');
      break;
    case 'ssh2-sftp-client':
      equal(new api.default().version, version);
      break;
    case '@upstash/qstash':
      equal(typeof new api.Client({ token: 'test' }).publish, 'function');
      break;
    case 'node-liblzma': {
      await api.ensureInlineInit?.();
      if (entry.endsWith('lzma.js') || entry.endsWith('XzStream.js')) {
        equal(api.hasThreads(), false);
        const compressed = api.xzSync('abc');
        equal(
          globalThis.Buffer ? Buffer.isBuffer(compressed) : compressed instanceof Uint8Array,
          true,
        );
        equal(compressed[7], 0);
        equal(api.unxzSync(compressed).toString(), 'abc');
        throws(() => api.unxzSync(compressed, { memlimit: 1 }));
      }
      const callback = (fn, input) =>
        new Promise((resolve, reject) =>
          fn(input, (error, bytes) => (error ? reject(error) : resolve(bytes))),
        );
      const bytes = await callback(api.unxz, await callback(api.xz, 'abc'));
      equal(new TextDecoder().decode(bytes), 'abc');
      if (/^[01]\./.test(version)) {
        equal('xzAsync' in api, false);
        equal('unxzAsync' in api, false);
      } else {
        const compressed = await api.xzAsync('abc', { check: 4 });
        equal(compressed[7], 4);
        equal(new TextDecoder().decode(await api.unxzAsync(compressed)), 'abc');
        equal(
          await api.unxzAsync(compressed, { memlimit: 1 }).then(
            () => undefined,
            (error) => error.errno,
          ),
          6,
        );
      }
      break;
    }
    case 'fast-crc32c':
    case '@chainsafe/fast-crc32c':
    case '@owncoral/fast-crc32c':
      equal(api.calculate('123456789'), 0xe3069283);
      equal(api.calculate(data.subarray(4), api.calculate(data.subarray(0, 4))), 0xe3069283);
      break;
    case 'bufferutil':
    case '@audc/bufferutil': {
      const mask = api.BufferUtil ?? api;
      const key = Bytes.from([1, 2, 3, 4]);
      const out = Bytes.from(new Uint8Array(10));
      mask.mask(data, key, out, 1, data.length);
      equal(out.join(','), '0,48,48,48,48,52,52,52,60,56');
      mask.unmask(out.subarray(1), key);
      equal(out.subarray(1).join(','), data.join(','));
      break;
    }
    case 'utf-8-validate': {
      const valid = api.Validation?.isValidUTF8 ?? api;
      equal(valid(Bytes.from(encoder.encode('☕'))), true);
      equal(valid(Bytes.from([0xc0, 0x80])), false);
      break;
    }
    case 'crc-native':
    case 'crc-universal':
    case 'crc32-universal': {
      const crc = api.crc32 ?? api;
      equal(crc(data), 0xcbf43926);
      equal(crc(Uint8Array.from({ length: 300 }, (_, i) => i)), 0x3abcfcee);
      break;
    }
    case '@node-rs/crc32':
      equal(api.crc32(data), 0xcbf43926);
      equal(api.crc32c(data.subarray(3), api.crc32c(data.subarray(0, 3))), 0xe3069283);
      break;
    case 'sse4_crc32': {
      const expected = version.startsWith('1.') ? 1491335712 : 0xe3069283;
      equal(api.calculate(data), expected);
      if (parseInt(version) < 6) {
        const sum = new api.CRC32('123');
        const result = sum.update('456789');
        equal(result, version === '1.0.0' ? undefined : parseInt(version) < 3 ? expected : sum);
        equal(sum.crc(), expected);
      } else {
        const { Readable } = require('node:stream');
        const { once } = require('node:events');
        equal(api.calculate(), 0);
        equal(api.calculate('abc', 1), 2466950601);
        throws(() => api.calculate(data, undefined), TypeError);
        throws(() => api.calculate(data, null), TypeError);
        throws(() => api.calculate(data, 0, 1), TypeError);
        const sink = api.fromStream(Readable.from(['123', '456789']));
        await once(sink, 'finish');
        equal(sink.crc, expected);
      }
      break;
    }
    case 'keccak':
      equal(
        api('keccak256').update('Hello world!').digest('hex'),
        'ecd0e108a98e192af1d2c25055f4e3bed784b5c877204e73219a5203251feaab',
      );
      break;
    case 'bigint-buffer':
    case '@trufflesuite/bigint-buffer':
    case '@vekexasia/bigint-buffer2': {
      const le = api.toBufferLE ?? api.ToLEBuffer;
      const be = api.toBufferBE ?? api.ToBEBuffer;
      equal(be(0x12345n, 2).join(','), '35,69');
      equal(le(0x12345n, 2).join(','), '69,35');
      equal(be(-0x12345n, 1)[0], name === '@vekexasia/bigint-buffer2' ? 187 : 69);
      const bytes = le(0x1234n, 4);
      equal(bytes.join(','), '52,18,0,0');
      if (name !== '@vekexasia/bigint-buffer2') equal(bytes.toString('hex'), '34120000');
      equal((api.toBigIntLE ?? api.LEToBigInt)(bytes), 0x1234n);
      break;
    }
    case '@lukeed/csprng': {
      const bytes = api.random(17);
      equal(bytes.byteLength, 17);
      equal(/^[0-9a-f]{34}$/.test(bytes.toString('hex')), true);
      if (globalThis.Buffer) equal(Buffer.isBuffer(bytes), true);
      equal(api.random(65537).byteLength, 65537);
      throws(() => api.random(-1), RangeError);
      break;
    }
    case 'get-random-values': {
      const view = new Uint8Array(32);
      const result = api(view);
      equal(result, /^1\.[01]\./.test(version) ? undefined : view);
      throws(() => api(new Uint8Array(65537)));
      break;
    }
    case 'nanoid':
      if (parseInt(version) < 3) {
        const length = version.startsWith('0.') ? 22 : 21;
        equal(api().length, length);
        equal(api(0).length, length);
        const id = api(17);
        equal(id.length, version.startsWith('0.1.') ? 22 : 17);
        equal((version.startsWith('2.') ? /^[a-zA-Z0-9_-]+$/ : /^[a-zA-Z0-9_~]+$/).test(id), true);
        break;
      }
      equal(api.nanoid(17).length, 17);
      equal(/^[abc]{8}$/.test(api.customAlphabet('abc', 8)()), true);
      if (version.startsWith('3.')) {
        const [, minor, patch] = version.split('.').map(Number);
        const fixed = minor < 3;
        const original =
          (minor === 0 || (minor === 1 && patch < 8)) && entry !== 'index.browser.js';
        const optimized = minor === 0 || (minor === 1 && patch < 30);
        equal(api.urlAlphabet.slice(0, 6), original ? '_-0123' : optimized ? 'Module' : 'useand');
        const source = (n) => Uint8Array.from({ length: n }, (_, i) => (i % 8) + 1);
        equal(api.customRandom('abcdef', 8, source)(5), fixed ? 'fedcbafe' : 'fedcb');
        equal(api.customAlphabet('x', 8)(5), fixed ? 'xxxxxxxx' : 'xxxxx');
      }
      if (parseInt(version) < 5 || /^5\.(?:0\.|1\.[0-7]$)/.test(version)) {
        // Integral step sizes distinguish the Node and browser samplers.
        const browser = entry.includes('.browser.');
        const generate = api.customRandom('0123456789', 10, (n) => {
          equal(n, browser ? 25 : 24);
          return Uint8Array.from({ length: n }, (_, i) => i % 10);
        });
        equal(generate(), browser ? '4321098765' : '3210987654');
      }
      equal(api.random(5).length, 5);
      break;
    case 'uuid':
      equal(api.v4()[14], '4');
      if (parseInt(version) < 7) {
        equal(api, api.v4);
        const bytes = api('binary');
        equal(bytes.length, 16);
        equal(bytes[6] >> 4, 4);
        equal(
          api.v1({ msecs: 12345, nsecs: 567, clockseq: 0x1234, node: [0, 1, 2, 3, 4, 5] }),
          '1adcf4c7-1dd2-11b2-9234-000102030405',
        );
        if (version.startsWith('1.')) {
          equal(api.BufferClass, version === '1.4.2' ? Array : (globalThis.Buffer ?? Array));
          equal(bytes.constructor, api.BufferClass);
        } else equal(Array.isArray(bytes), true);
        if (parseInt(version) < 3) {
          const id = api();
          equal(api.unparse(api.parse(id)), id);
        }
        break;
      }
      equal(api.v5('cloudflare.com', api.v5.DNS), '9c48b9a3-111b-562f-9a58-f48abcaef99e');
      break;
    case '@aws-sdk/util-utf8-node':
    case '@aws-sdk/util-utf8':
    case '@smithy/util-utf8': {
      // The CLI uses the browser platform. Older SDKs map only the ESM
      // decoder, while Smithy 4.3+ uses a browser export for both formats.
      const serde = name === '@smithy/util-utf8' && /^4\.[345]\./.test(version);
      const browser = serde || (name !== '@aws-sdk/util-utf8-node' && entry === 'dist-es/index.js');
      equal(api.toUtf8(api.fromUtf8('\ufeff☕')), browser ? '☕' : '\ufeff☕');
      if (name !== '@aws-sdk/util-utf8-node') {
        equal(api.toUint8Array('☕').join(','), '226,152,149');
        equal(api.toUint8Array(data) === data, serde);
      }
      break;
    }
    case '@aws-sdk/util-base64-node':
    case '@aws-sdk/util-base64':
    case '@smithy/util-base64':
      equal(api.toBase64(data.subarray(2, 5)), 'MzQ1');
      equal(api.fromBase64('ZA==')[0], 100);
      if (
        name === '@aws-sdk/util-base64-node' &&
        (parseInt(version) < 3 || parseInt(version.split('.')[1]) < 32)
      ) {
        equal(api.fromBase64('ZA')[0], 100);
        equal(api.fromBase64(malformed).join(','), '105');
      } else {
        throws(() => api.fromBase64('ZA'), TypeError);
      }
      break;
    default:
      throw new Error('Missing release test for ' + name);
  }
}

export function worker(cases) {
  return {
    async fetch() {
      for (const [{ name, version, entry, names }, api] of cases) {
        try {
          // Verify the split-import export list against the real CommonJS
          // object, including properties added indirectly by a dependency.
          if (names) equal(Object.keys(api).sort().join(), names.sort().join());
          await exercise(name, version, entry, api);
        } catch (error) {
          return new Response(name + '@' + version + '/' + entry + ' ' + error.stack, {
            status: 500,
          });
        }
      }
      return new Response(String(cases.length));
    },
  };
}
