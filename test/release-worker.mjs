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

async function exercise(name, version, entry, api) {
  const data = Bytes.from(encoder.encode('123456789'));
  switch (name) {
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
        equal(Buffer.isBuffer(compressed), true);
        equal(compressed[7], 0);
        equal(api.unxzSync(compressed).toString(), 'abc');
      }
      const callback = (fn, input) =>
        new Promise((resolve, reject) =>
          fn(input, (error, bytes) => (error ? reject(error) : resolve(bytes))),
        );
      const bytes = await callback(api.unxz, await callback(api.xz, 'abc'));
      equal(new TextDecoder().decode(bytes), 'abc');
      if (api.xzAsync) {
        const compressed = await api.xzAsync('abc', { check: 4 });
        equal(compressed[7], 4);
        equal(new TextDecoder().decode(await api.unxzAsync(compressed)), 'abc');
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
      for (const [{ name, version, entry }, api] of cases) {
        try {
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
