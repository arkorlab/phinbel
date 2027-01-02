import Bytes = require('../buffer.cjs');
import crc = require('../crc.cjs');
import codec = require('./lzma.cjs');

type Mode = 'encode' | 'xz' | 'auto' | 'alone';
type Handler = (
  chunk: Uint8Array | null,
  count: number | null,
  error: unknown,
  totalIn: number | null,
  totalOut: number | null,
) => void;

// Only replace the C++ binding. The package still owns stream backpressure,
// callbacks, progress notifications and the Promise-based one-shot API.
class Stream {
  bufferHandler!: Handler;
  private chunks: Uint8Array[] = [];
  private total = 0;
  private mode: Mode = 'auto';
  private preset = 6;
  private check = 1;
  private size = 65536;
  private limit?: number;
  easyEncoder_(preset: number, check: number) {
    this.mode = 'encode';
    this.preset = preset & 0x7fffffff;
    this.check = check;
  }
  streamEncoder_(filters: unknown[], check: number) {
    if (filters.length) throw new Error('Custom XZ filters are unavailable in Workers');
    this.easyEncoder_(6, check);
  }
  mtEncoder_() {
    throw new Error('Multithreaded XZ encoding is unavailable in Workers');
  }
  rawEncoder_() {
    throw new Error('Raw LZMA filters are unavailable in Workers');
  }
  rawDecoder_() {
    throw new Error('Raw LZMA filters are unavailable in Workers');
  }
  autoDecoder_(limit?: number) {
    this.mode = 'auto';
    this.memlimitSet(limit);
  }
  streamDecoder_(limit?: number) {
    this.mode = 'xz';
    this.memlimitSet(limit);
  }
  aloneDecoder_(limit?: number) {
    this.mode = 'alone';
    this.memlimitSet(limit);
  }
  setBufsize(size: number | null) {
    return (this.size = size ?? this.size);
  }
  memlimitSet(limit?: number | null) {
    if (limit != null && (!Number.isSafeInteger(limit) || limit < 1))
      throw new RangeError('Invalid decoder limit');
    this.limit = limit ?? undefined;
  }
  resetUnderlying() {
    this.chunks = [];
    this.total = 0;
  }
  code(chunk: Uint8Array | null) {
    if (chunk !== null) {
      this.chunks.push(Bytes.from(chunk));
      this.total += chunk.length;
      this.bufferHandler(null, 1, null, this.total, 0);
      return;
    }
    try {
      const input = Bytes.concat(this.chunks);
      this.chunks = [];
      const data =
        this.mode === 'encode'
          ? codec.encode('xz', input, { preset: this.preset, check: this.check })
          : codec.decode(
              this.mode === 'alone' || (this.mode === 'auto' && input[0] !== 253) ? 'alone' : 'xz',
              input,
              { memlimit: this.limit },
            );
      for (let at = 0; at < data.length; at += this.size)
        this.bufferHandler(data.subarray(at, at + this.size), null, null, null, null);
      this.bufferHandler(null, 1, null, this.total, data.length);
    } catch (error) {
      this.bufferHandler(null, null, error, null, null);
    }
  }
}

export = {
  Stream,
  crc32_: crc.crc32,
  PRESET_DEFAULT: 6,
  PRESET_EXTREME: 0x80000000,
  CHECK_NONE: 0,
  CHECK_CRC32: 1,
  CHECK_CRC64: 4,
  CHECK_SHA256: 10,
  CHECK_ID_MAX: 15,
  versionString: () => '0.2.1-js',
  versionNumber: () => 20010,
  checkIsSupported: (check: number) => [0, 1, 4, 10].includes(check),
};
