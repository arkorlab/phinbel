import Bytes = require('../buffer.cjs');

type Container = 'xz' | 'alone' | 'lzma2';
type Options = { preset?: number; dictSize?: number; check?: number; memlimit?: number };
type Input = string | Uint8Array;
type Output = { take(): Uint8Array };
const raw: {
  lzma: typeof import('@agntn/compressions/lzma').lzma;
  encoderFor: (input: Uint8Array, level: number) => unknown;
  LzmaEncoder: new (input: Uint8Array, dict: number, chain: number, nice: number) => unknown;
  SEARCH: [number, number][];
  Output: new (name: string, limit: number) => Output;
  encodeLzma2(input: Uint8Array, encoder: unknown): Uint8Array;
  decodeLzma2(input: Uint8Array, start: number, end: number, out: Output): number;
} = require('../portable/lzma.cjs');

const checks: Record<number, string> = { 0: 'none', 1: 'crc32', 4: 'crc64', 10: 'sha256' };
const maxBytes = 64 * 1024 * 1024;
function validate(options: Options) {
  const level = options.preset ?? 6;
  if (!Number.isInteger(level) || level < 0 || level > 9)
    throw new RangeError('Invalid LZMA preset');
  const dict = options.dictSize;
  if (dict !== undefined && (!Number.isInteger(dict) || dict < 4096 || dict > maxBytes))
    throw new RangeError('Invalid LZMA2 dictionary size');
  return level;
}

function bytes(input: Input) {
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (!(input instanceof Uint8Array)) throw new TypeError('Expected a string or Uint8Array');
  return input;
}

function encode(container: Container, input: Input, options: Options = {}) {
  const src = bytes(input);
  const level = validate(options);
  if (container === 'lzma2') {
    const encoder =
      options.dictSize === undefined
        ? raw.encoderFor(src, level)
        : new raw.LzmaEncoder(src, options.dictSize, ...raw.SEARCH[level]);
    return Bytes.from(raw.encodeLzma2(src, encoder));
  }
  const check = checks[options.check ?? 4];
  if (!check) throw new RangeError('Unsupported XZ check');
  return Bytes.from(
    raw.lzma.compress(src, container === 'xz' ? { container, level, check } : { container, level }),
  );
}

function decode(container: Container, input: Uint8Array, options: Options = {}) {
  const src = bytes(input);
  const limit = Math.min(options.memlimit ?? maxBytes, maxBytes);
  if (container === 'lzma2') {
    const output = new raw.Output('lzma2', limit);
    if (raw.decodeLzma2(src, 0, src.length, output) !== src.length)
      throw new Error('Trailing data after LZMA2 stream');
    return Bytes.from(output.take());
  }
  const result = raw.lzma.decompress(src, { container, limit });
  if (result.details.trailing) throw new Error('Trailing data after LZMA stream');
  return Bytes.from(result.bytes);
}

function api(container: Container) {
  const compressSync = (input: Input) => encode(container, input);
  const decompressSync = (input: Uint8Array) => decode(container, input);
  return {
    compressSync,
    decompressSync,
    async compress(input: Input, signal?: AbortSignal | null) {
      signal?.throwIfAborted();
      return compressSync(input);
    },
    async decompress(input: Uint8Array, signal?: AbortSignal | null) {
      signal?.throwIfAborted();
      return decompressSync(input);
    },
  };
}

// Like the package's Web Streams polyfill, buffer updates until finish.
// Copy each chunk before returning so callers may reuse their input memory.
function transform(
  container: Container,
  compress: boolean,
): new (options?: Options | null) => {
  update(chunk: Input): Uint8Array;
  finish(): Promise<Uint8Array>;
} {
  return class {
    private chunks: Uint8Array[] = [];
    private done = false;
    private readonly options: Options;
    constructor(options?: Options | null) {
      this.options = { ...options };
      validate(this.options);
    }
    update(chunk: Input) {
      if (this.done) throw new Error('LZMA stream is already finished');
      this.chunks.push(Bytes.from(bytes(chunk)));
      return Bytes.alloc(0);
    }
    async finish() {
      if (this.done) throw new Error('LZMA stream is already finished');
      this.done = true;
      const input = Bytes.concat(this.chunks);
      this.chunks = [];
      return compress
        ? encode(container, input, this.options)
        : decode(container, input, this.options);
    }
  };
}

export = {
  encode,
  decode,
  xz: api('xz'),
  lzma: api('alone'),
  lzma2: api('lzma2'),
  XzCompressor: transform('xz', true),
  XzDecompressor: transform('xz', false),
  LzmaCompressor: transform('alone', true),
  LzmaDecompressor: transform('alone', false),
  Lzma2Compressor: transform('lzma2', true),
  Lzma2Decompressor: transform('lzma2', false),
};
