import type { TransformCallback, TransformOptions } from 'node:stream';

import type { Options } from './core.js';
import runtime = require('../node/builtin.js');
import portable = require('../zlib/stream.js');
import xz = require('./core.js');
import metadata = require('./metadata.js');

// The 0.x and 1.x CoffeeScript wrappers expose a Node-style API. Use the
// host constructors when available without requiring a Node import on a
// plain Worker. The portable stream and Buffer are already shipped for zlib.
const { Transform } = runtime.builtin('node:stream') ?? portable;
const Bytes = globalThis.Buffer ?? portable.Buffer;
type Settings = Options & { chunkSize?: number };
type Callback = (error: Error | null, output?: Buffer) => void;
type Codec = (input: Uint8Array, options: Options) => Uint8Array;

function settings(options: Settings = {}) {
  const { chunkSize = 65536, filters } = options;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new RangeError('Invalid chunkSize');
  if (filters != null && !Array.isArray(filters))
    throw new TypeError('Expected an array of filters');
  // These releases default to no integrity check, unlike the Web API.
  return { ...options, check: options.check ?? metadata.check.NONE, chunkSize };
}

function sync(codec: Codec) {
  return (input: string | Buffer, options?: Settings) => {
    if (typeof input === 'string') input = Bytes.from(input);
    if (!Bytes.isBuffer(input)) throw new TypeError('Not a string or buffer');
    return Bytes.from(codec(input, settings(options)));
  };
}

function asyncCodec(codec: Codec) {
  return (input: string | Uint8Array, options: Settings | Callback, callback?: Callback) => {
    const done = typeof options === 'function' ? options : callback;
    if (typeof done !== 'function') throw new TypeError('Expected a callback');
    if (typeof input !== 'string' && !(input instanceof Uint8Array))
      throw new TypeError('Not a string or buffer');
    const config = settings(typeof options === 'function' ? undefined : options);
    const bytes = typeof input === 'string' ? Bytes.from(input) : new Uint8Array(input);
    queueMicrotask(() => {
      let result;
      try {
        result = Bytes.from(codec(bytes, config));
      } catch (error) {
        done(error as Error);
        return;
      }
      done(null, result);
    });
  };
}

class XzStream extends Transform {
  private input = new xz.Input();
  private config: ReturnType<typeof settings>;

  constructor(
    private codec: Codec,
    options?: Settings,
    stream?: TransformOptions,
  ) {
    super(stream);
    this.config = settings(options);
  }

  _transform(chunk: Uint8Array | string, encoding: BufferEncoding, done: TransformCallback) {
    this.input.write(typeof chunk === 'string' ? Bytes.from(chunk, encoding) : chunk);
    done();
  }

  _flush(done: TransformCallback) {
    try {
      const output = Bytes.from(this.codec(this.input.take(), this.config));
      const size = this.config.chunkSize;
      for (let i = 0; i < output.length; i += size) this.push(output.subarray(i, i + size));
    } catch (error) {
      done(error as Error);
      return;
    }
    done();
  }

  // Like the existing XZ binding, drain queued writes but produce the
  // complete XZ document only when the input finishes.
  flush(kind?: number | (() => void), callback?: () => void) {
    const done = typeof kind === 'function' ? kind : callback;
    if (!this.writableEnded && !this.destroyed) this.write(Bytes.alloc(0), done);
    else if (done) queueMicrotask(done);
  }

  close(callback?: () => void) {
    this.destroy();
    if (callback) queueMicrotask(callback);
  }
}

class Xz extends XzStream {
  constructor(options?: Settings, stream?: TransformOptions) {
    super(xz.compress, options, stream);
  }
}

class Unxz extends XzStream {
  constructor(options?: Settings, stream?: TransformOptions) {
    super(xz.decompress, options, stream);
  }
}

export = {
  Xz,
  Unxz,
  hasThreads: () => false,
  messages: [
    'Operation completed successfully',
    'End of stream was reached',
    'Input stream has no integrity check',
    'Cannot calculate the integrity check',
    'Integrity check type is not available',
    'Cannot allocate memory',
    'Memory usage limit was reached',
    'File format not recognized',
    'Invalid or unsupported options',
    'Data is corrupt',
    'No progress is possible',
    'Programming error',
  ],
  check: { ...metadata.check },
  preset: { ...metadata.preset },
  flag: { TELL_NO_CHECK: 1, TELL_UNSUPPORTED_CHECK: 2, TELL_ANY_CHECK: 4, CONCATENATED: 8 },
  filter: { ...metadata.filter },
  mode: { FAST: 1, NORMAL: 2 },
  createXz: (options?: Settings, stream?: TransformOptions) => new Xz(options, stream),
  createUnxz: (options?: Settings, stream?: TransformOptions) => new Unxz(options, stream),
  unxz: asyncCodec(xz.decompress),
  unxzSync: sync(xz.decompress),
  xz: asyncCodec(xz.compress),
  xzSync: sync(xz.compress),
};
