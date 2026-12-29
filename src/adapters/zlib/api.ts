import type { TransformCallback } from 'node:stream';

import crc from 'crc-32';
import castagnoli from 'crc-32/crc32c.js';

import {
  Bytes,
  bytes,
  codec,
  zlibWriter,
  brotliWriter,
  zstdWriter,
  type Writer,
  invalid,
  range,
  tooLarge,
  type Format,
  type Input,
  type Options,
} from './codec.js';
import { Buffer as StreamBuffer, Transform } from './stream.js';

export * from './constants.js';

function checksum(fn: typeof crc.buf, data: string | ArrayBufferView, value: number) {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data))
    throw invalid('Expected a string or ArrayBuffer view');
  return fn(bytes(data), range('value', value, 0, 0xffffffff)) >>> 0;
}

export function crc32(data: string | ArrayBufferView, value = 0) {
  return checksum(crc.buf, data, value);
}

export function crc32c(data: string | ArrayBufferView, value = 0) {
  return checksum(castagnoli.buf, data, value);
}

const operation = Symbol('flush');
type Chunk = Uint8Array & { [operation]?: number };
type Done = () => void;
const empty = new Uint8Array();

class Engine extends Transform {
  bytesWritten = 0;
  private writer: Writer;
  private format: Format;
  private options: Options;
  private codec: ReturnType<typeof codec>;

  constructor(writer: Writer, format: Format, options: Options = {}) {
    // zlib's flush is a numeric operation, not a Transform callback.
    const { flush, ...stream } = options;
    super({
      ...stream,
      autoDestroy: true,
      objectMode: false,
      decodeStrings: true,
      transform: undefined,
    });
    this.writer = writer;
    this.format = format;
    this.options = options;
    this.codec = codec(writer, format, options);
  }

  get bytesRead() {
    return this.bytesWritten;
  }

  reset() {
    this.codec = codec(this.writer, this.format, this.options);
  }

  close(callback?: Done) {
    if (callback) {
      if (this.closed) queueMicrotask(callback);
      else this.once('close', callback);
    }
    this.destroy();
  }

  flush(kind?: number | Done, callback?: Done) {
    if (typeof kind === 'function') callback = kind;
    if (this.writableEnded) {
      if (callback) queueMicrotask(callback);
      return;
    }
    // Queue a marker behind any pending writes so the callback observes
    // exactly the preceding data, including when a consumer applies backpressure.
    const op = typeof kind === 'number' ? kind : this.codec.maxFlush === 5 ? 3 : 1;
    const marker = Object.assign(StreamBuffer.alloc(0), {
      [operation]: range('flush', op, 0, this.codec.maxFlush),
    });
    this.write(marker, callback);
  }

  private processChunk(input: Uint8Array, op: number, done: TransformCallback) {
    try {
      this.bytesWritten += this.codec.write(input, op, (chunk) => {
        for (let i = 0; i < chunk.length; i += this.codec.chunkSize) {
          this.push(Bytes.from(chunk.subarray(i, i + this.codec.chunkSize)));
        }
      });
    } catch (error) {
      done(error as Error);
      return;
    }
    done();
  }

  override _transform(input: Chunk, _encoding: BufferEncoding, done: TransformCallback) {
    this.processChunk(input, input[operation] ?? this.codec.flush, done);
  }

  override _flush(done: TransformCallback) {
    this.processChunk(empty, this.codec.finish, done);
  }

  run(data: Uint8Array): Buffer | { buffer: Buffer; engine: Engine } {
    const chunks: Buffer[] = [];
    let length = 0;
    const { write, finish, limit } = this.codec;
    this.bytesWritten = write(data, finish, (chunk) => {
      length += chunk.length;
      if (length > limit) throw tooLarge(limit);
      // A streaming codec reuses its output storage on the next call.
      chunks.push(Bytes.from(chunk));
    });
    const buffer = chunks.length === 1 ? chunks[0] : Bytes.concat(chunks, length);
    return this.options.info ? { buffer, engine: this } : buffer;
  }
}

type Result = ReturnType<Engine['run']>;
type Callback = (err: Error | null, result?: Result) => void;
type Constructor = new (options?: Options) => Engine;

// Separate factories allow a named gzip import to drop the Brotli dictionary
// and the Zstandard implementation from a Worker bundle.
/* @__NO_SIDE_EFFECTS__ */
function engine(format: Format, writer: Writer) {
  const Stream: Constructor = class extends Engine {
    constructor(options?: Options) {
      super(writer, format, options);
    }
  };
  Object.defineProperty(Stream, 'name', { value: format });
  // Older Node consumers also call the original zlib constructors without
  // new. Zstandard has always required construction.
  if (format.startsWith('Zstd')) return Stream;
  return new Proxy(Stream, { apply: (_target, _self, args) => new Stream(args[0]) });
}

type Arguments = [input: Input, options: Options | Callback, callback?: Callback];
function schedule(create: (options?: Options) => Engine, ...[input, options, callback]: Arguments) {
  const cb = typeof options === 'function' ? options : callback;
  if (typeof cb !== 'function') throw invalid('Expected a callback');
  const stream = create(typeof options === 'function' ? undefined : options);
  const data = bytes(input);
  queueMicrotask(() => {
    let result;
    try {
      result = stream.run(data);
    } catch (error) {
      cb(error as Error);
      return;
    }
    cb(null, result);
  });
}

export const Gzip = engine('Gzip', zlibWriter);
export const createGzip = (options?: Options) => new Gzip(options);
export const gzipSync = (input: Input, options?: Options) => createGzip(options).run(bytes(input));
export const gzip = (...args: Arguments) => schedule(createGzip, ...args);

export const Gunzip = engine('Gunzip', zlibWriter);
export const createGunzip = (options?: Options) => new Gunzip(options);
export const gunzipSync = (input: Input, options?: Options) =>
  createGunzip(options).run(bytes(input));
export const gunzip = (...args: Arguments) => schedule(createGunzip, ...args);

export const Unzip = engine('Unzip', zlibWriter);
export const createUnzip = (options?: Options) => new Unzip(options);
export const unzipSync = (input: Input, options?: Options) =>
  createUnzip(options).run(bytes(input));
export const unzip = (...args: Arguments) => schedule(createUnzip, ...args);

export const Deflate = engine('Deflate', zlibWriter);
export const createDeflate = (options?: Options) => new Deflate(options);
export const deflateSync = (input: Input, options?: Options) =>
  createDeflate(options).run(bytes(input));
export const deflate = (...args: Arguments) => schedule(createDeflate, ...args);

export const DeflateRaw = engine('DeflateRaw', zlibWriter);
export const createDeflateRaw = (options?: Options) => new DeflateRaw(options);
export const deflateRawSync = (input: Input, options?: Options) =>
  createDeflateRaw(options).run(bytes(input));
export const deflateRaw = (...args: Arguments) => schedule(createDeflateRaw, ...args);

export const Inflate = engine('Inflate', zlibWriter);
export const createInflate = (options?: Options) => new Inflate(options);
export const inflateSync = (input: Input, options?: Options) =>
  createInflate(options).run(bytes(input));
export const inflate = (...args: Arguments) => schedule(createInflate, ...args);

export const InflateRaw = engine('InflateRaw', zlibWriter);
export const createInflateRaw = (options?: Options) => new InflateRaw(options);
export const inflateRawSync = (input: Input, options?: Options) =>
  createInflateRaw(options).run(bytes(input));
export const inflateRaw = (...args: Arguments) => schedule(createInflateRaw, ...args);

export const BrotliCompress = engine('BrotliCompress', brotliWriter);
export const createBrotliCompress = (options?: Options) => new BrotliCompress(options);
export const brotliCompressSync = (input: Input, options?: Options) =>
  createBrotliCompress(options).run(bytes(input));
export const brotliCompress = (...args: Arguments) => schedule(createBrotliCompress, ...args);

export const BrotliDecompress = engine('BrotliDecompress', brotliWriter);
export const createBrotliDecompress = (options?: Options) => new BrotliDecompress(options);
export const brotliDecompressSync = (input: Input, options?: Options) =>
  createBrotliDecompress(options).run(bytes(input));
export const brotliDecompress = (...args: Arguments) => schedule(createBrotliDecompress, ...args);

export const ZstdCompress = engine('ZstdCompress', zstdWriter);
export const createZstdCompress = (options?: Options) => new ZstdCompress(options);
export const zstdCompressSync = (input: Input, options?: Options) =>
  createZstdCompress(options).run(bytes(input));
export const zstdCompress = (...args: Arguments) => schedule(createZstdCompress, ...args);

export const ZstdDecompress = engine('ZstdDecompress', zstdWriter);
export const createZstdDecompress = (options?: Options) => new ZstdDecompress(options);
export const zstdDecompressSync = (input: Input, options?: Options) =>
  createZstdDecompress(options).run(bytes(input));
export const zstdDecompress = (...args: Arguments) => schedule(createZstdDecompress, ...args);
