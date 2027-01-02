import Bytes = require('../buffer.cjs');
import crc = require('../crc.cjs');

const codec: {
  compress(bytes: Uint8Array): Uint8Array;
  uncompress(bytes: Uint8Array, maxLength: number): Uint8Array;
} = require('snappyjs');

type Input = string | Uint8Array;
type Options = { copyOutputData?: boolean; asBuffer?: boolean } | null;
function data(input: Input) {
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (!(input instanceof Uint8Array)) throw new TypeError('Expected a string or byte array');
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function compressSync(input: Input, _options?: Options) {
  return Bytes.from(codec.compress(data(input)));
}
function uncompressSync(input: Input, options?: Options) {
  const bytes = Bytes.from(codec.uncompress(data(input), 64 * 1024 * 1024));
  return options?.asBuffer === false ? bytes.toString() : bytes;
}
async function compress(input: Input, options?: Options, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  return compressSync(input, options);
}
async function uncompress(input: Input, options?: Options, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  return uncompressSync(input, options);
}

// The one-shot API uses raw Snappy. The class and stream APIs use the
// Snappy framing format, including a masked CRC32C of every plaintext chunk.
const id = Bytes.from([0xff, 6, 0, 0, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59]);
const block = 65536;
function checksum(bytes: Uint8Array) {
  const hash = crc.crc32c(bytes);
  return (((hash >>> 15) | (hash << 17)) + 0xa282ead8) >>> 0;
}

class Compressor {
  private started = false;
  private done = false;
  update(input: Input) {
    if (this.done) throw new Error('Snappy stream is already finished');
    const src = data(input);
    const chunks: Uint8Array[] = [];
    if (!this.started && src.length) {
      chunks.push(id);
      this.started = true;
    }
    for (let offset = 0; offset < src.length; offset += block) {
      const raw = src.subarray(offset, offset + block);
      const compressed = codec.compress(raw);
      const keep = compressed.length < raw.length;
      const bytes = keep ? compressed : raw;
      const header = Bytes.alloc(8);
      header[0] = keep ? 0 : 1;
      header.writeUIntLE(bytes.length + 4, 1, 3);
      header.writeUInt32LE(checksum(raw), 4);
      chunks.push(header, bytes);
    }
    return Bytes.concat(chunks);
  }
  async finish() {
    if (this.done) throw new Error('Snappy stream is already finished');
    this.done = true;
    return Bytes.alloc(0);
  }
}

class Decompressor {
  private pending = Bytes.alloc(0);
  private done = false;
  private started = false;
  update(input: Uint8Array) {
    if (this.done) throw new Error('Snappy stream is already finished');
    const src = Bytes.concat([this.pending, data(input)]);
    const chunks: Uint8Array[] = [];
    let at = 0;
    while (src.length - at >= 4) {
      const type = src[at];
      const end = at + 4 + src.readUIntLE(at + 1, 3);
      if (end > src.length) break;
      if (type === 255) {
        if (!src.subarray(at, end).equals(id)) throw new Error('Invalid Snappy stream identifier');
        this.started = true;
      } else if (!this.started) throw new Error('Missing Snappy stream identifier');
      else if (type < 2) {
        if (end - at < 8) throw new Error('Truncated Snappy block');
        const bytes = src.subarray(at + 8, end);
        const raw = type === 0 ? codec.uncompress(data(bytes), block) : bytes;
        if (raw.length > block || checksum(raw) !== src.readUInt32LE(at + 4))
          throw new Error('Invalid Snappy block or checksum');
        chunks.push(raw);
      } else if (type < 128) throw new Error('Unsupported Snappy chunk');
      at = end;
    }
    this.pending = Bytes.from(src.subarray(at));
    return Bytes.concat(chunks);
  }
  async finish() {
    if (this.done) throw new Error('Snappy stream is already finished');
    this.done = true;
    if (this.pending.length) throw new Error('Incomplete Snappy frame');
    return Bytes.alloc(0);
  }
}

export = { compressSync, uncompressSync, compress, uncompress, Compressor, Decompressor };
