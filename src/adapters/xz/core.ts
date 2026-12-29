import { decode, encode } from './codec.js';
import {
  LZMAOptionsError,
  LZMADataError,
  LZMABufferError,
  LZMAFormatError,
  LZMAMemoryLimitError,
} from './errors.js';
import { isXZ, parseFileIndex, filter } from './metadata.js';

export interface Options {
  preset?: number;
  check?: number;
  filters?: number[];
  memlimit?: number | bigint;
}

const methods = new Map([
  [0, 'none'],
  [1, 'crc32'],
  [4, 'crc64'],
  [10, 'sha256'],
]);

export function checkIsSupported(check: number) {
  return methods.has(check);
}

export function compress(input: Uint8Array, opts: Options) {
  const preset = opts.preset ?? 6;
  // EXTREME is a search-effort hint, not a different file format.
  const level = preset & 0x7fffffff;
  const method = methods.get(opts.check ?? 4);
  if (
    !Number.isInteger(preset) ||
    preset < -0x80000000 ||
    preset > 0xffffffff ||
    level > 9 ||
    !method ||
    (opts.filters && (opts.filters.length > 1 || opts.filters.some((f) => f !== filter.LZMA2)))
  )
    throw new LZMAOptionsError();
  return encode(input, level, method);
}

export function memoryLimit(limit: number | bigint) {
  if (
    (typeof limit !== 'bigint' && !Number.isSafeInteger(limit)) ||
    limit < 0 ||
    limit > 0xffffffffffffffffn
  ) {
    throw new LZMAOptionsError('Invalid XZ decoder memory limit');
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Number(limit));
}

export function decompress(input: Uint8Array, opts: Options) {
  if (input.length < 12) throw new LZMABufferError();
  if (!isXZ(input)) throw new LZMAFormatError();
  const limit = opts.memlimit === undefined ? undefined : memoryLimit(opts.memlimit);
  parseFileIndex(input, limit);
  let output;
  try {
    output = decode(input, limit);
  } catch {
    throw new LZMADataError();
  }
  if (!output) throw new LZMAMemoryLimitError();
  return output;
}

// The codec consumes a complete stream. Copy writes before returning control
// to the producer, which is then free to reuse its backing store.
export class Input {
  private chunks: Uint8Array[] = [];
  private length = 0;

  write(bytes: Uint8Array) {
    if (bytes.length) {
      this.chunks.push(new Uint8Array(bytes));
      this.length += bytes.length;
    }
  }

  take() {
    const result = this.chunks.length === 1 ? this.chunks[0] : new Uint8Array(this.length);
    if (this.chunks.length > 1) {
      let offset = 0;
      for (const chunk of this.chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
      }
    }
    this.chunks = [];
    this.length = 0;
    return result;
  }
}

// Report the JS codec's version rather than claiming a native liblzma build.
export function versionString() {
  return '0.2.1-js';
}
export function versionNumber() {
  return 20010;
}
