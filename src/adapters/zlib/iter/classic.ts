import { Readable, Writable } from 'node:stream';

import { drainableProtocol, type ByteStreamReadable } from 'new-streams';

import { invalid } from '../validation.js';
import { from } from './source.js';

type WriteOptions = { signal?: AbortSignal };
type Writer = {
  write(chunk: Uint8Array, options?: WriteOptions): unknown;
  writeSync?(chunk: Uint8Array): boolean;
  writev?(chunks: Uint8Array[], options?: WriteOptions): unknown;
  writevSync?(chunks: Uint8Array[]): boolean;
  end?(options?: WriteOptions): unknown;
  endSync?(): number;
  fail?(reason: unknown): unknown;
};

const sources = new WeakMap<Readable, ByteStreamReadable>();

export function fromReadable(readable: Readable) {
  const cached = sources.get(readable);
  if (cached) return cached;
  if (!readable || typeof readable[Symbol.asyncIterator] !== 'function')
    throw invalid('Expected a readable');
  const source = from({ [Symbol.asyncIterator]: () => readable[Symbol.asyncIterator]() });
  sources.set(readable, source);
  return source;
}

export function toReadable(
  source: AsyncIterable<Uint8Array[]> | Iterable<Uint8Array[]>,
  { highWaterMark = 65536, signal }: WriteOptions & { highWaterMark?: number } = {},
) {
  async function* flatten() {
    for await (const chunks of source) yield* chunks;
  }
  return Readable.from(flatten(), { objectMode: false, highWaterMark, signal });
}

export function toReadableSync(source: Iterable<Uint8Array[]>, { highWaterMark = 65536 } = {}) {
  function* flatten() {
    for (const chunks of source) yield* chunks;
  }
  const iterator = flatten();
  return new Readable({
    highWaterMark,
    read() {
      try {
        for (let next = iterator.next(); ; next = iterator.next()) {
          if (next.done) {
            this.push(null);
            return;
          }
          if (!this.push(next.value)) return;
        }
      } catch (error) {
        this.destroy(asError(error));
      }
    },
    destroy(error, done) {
      try {
        iterator.return();
      } catch (cause) {
        done(asError(cause));
        return;
      }
      done(error);
    },
  });
}

function asError(reason: unknown) {
  if (reason instanceof Error) return reason;
  return Object.assign(new Error('Stream operation failed'), {
    code: reason ? 'ERR_OPERATION_FAILED' : 'ERR_FALSY_VALUE_REJECTION',
    reason,
  });
}

export function toWritable(writer: Writer) {
  if (typeof writer?.write !== 'function') throw invalid('Expected a writer');
  let finished = false;
  const write = async (chunk: Uint8Array) => {
    if (!writer.writeSync?.(chunk)) await writer.write(chunk);
  };
  const writev = async (chunks: Uint8Array[]) => {
    if (writer.writevSync?.(chunks)) return;
    if (writer.writev) await writer.writev(chunks);
    else for (const chunk of chunks) await write(chunk);
  };
  return new Writable({
    write(chunk, _encoding, callback) {
      write(chunk).then(
        () => callback(),
        (error) => callback(asError(error)),
      );
    },
    writev(chunks, callback) {
      writev(chunks.map((c) => c.chunk)).then(
        () => callback(),
        (error) => callback(asError(error)),
      );
    },
    final(callback) {
      Promise.resolve()
        .then(async () => {
          if ((writer.endSync?.() ?? -1) < 0) await writer.end?.();
          finished = true;
        })
        .then(
          () => callback(),
          (error) => callback(asError(error)),
        );
    },
    destroy(error, done) {
      if (finished) return done(error);
      Promise.resolve()
        .then(() => writer.fail?.(error))
        .then(
          () => done(error),
          (cause) => done(asError(cause)),
        );
    },
  });
}

type Backpressure = 'strict' | 'unbounded' | 'drop-newest';
const sinks = new WeakMap<Writable, Map<Backpressure, ClassicWriter>>();

class ClassicWriter {
  #total = 0;
  #tail = Promise.resolve();
  #waiting = 0;
  #closing?: Promise<number>;
  constructor(
    private sink: Writable,
    private policy: Backpressure,
  ) {}

  get canWrite() {
    if (this.#closing || this.sink.destroyed || this.sink.writableEnded) return null;
    return !this.sink.writableNeedDrain;
  }

  [drainableProtocol]() {
    if (this.canWrite === null) return null;
    if (this.canWrite) return Promise.resolve(true);
    return this.#tail.then(() => this.canWrite === true);
  }

  writeSync() {
    return false;
  }
  writevSync() {
    return false;
  }
  endSync() {
    return -1;
  }

  write(chunk: Uint8Array | string, options?: WriteOptions) {
    return this.writev([chunk], options);
  }

  async writev(chunks: Iterable<Uint8Array | string>, { signal }: WriteOptions = {}) {
    signal?.throwIfAborted();
    if (this.canWrite === null) throw invalid('Writer is closed');
    if (!this.canWrite || this.#waiting) {
      if (this.policy === 'drop-newest') return;
      if (this.policy === 'strict' && this.#waiting > 1) throw invalid('Writable backpressure');
    }
    const batch = Array.from(chunks);
    this.#waiting++;
    const operation = this.#tail
      .then(async () => {
        for (const chunk of batch) {
          signal?.throwIfAborted();
          const data = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
          await this.#call((done) => this.sink.write(data, done));
          this.#total += data.byteLength;
        }
      })
      .finally(() => {
        this.#waiting--;
      });
    this.#tail = operation.catch(() => {});
    return operation;
  }

  #call(fn: (callback: (error?: Error | null) => void) => void) {
    return new Promise<void>((resolve, reject) => {
      const done = (err?: Error | null) => {
        // A failed write invokes both the callback and an error event.
        if (!err) this.sink.removeListener('error', done);
        if (err) reject(err);
        else resolve();
      };
      this.sink.once('error', done);
      fn(done);
    });
  }

  end({ signal }: WriteOptions = {}) {
    return (this.#closing ??= this.#tail.then(async () => {
      signal?.throwIfAborted();
      await this.#call((done) => this.sink.end(done));
      return this.#total;
    }));
  }

  fail(reason: unknown) {
    if (!this.sink.destroyed) {
      this.sink.once('error', () => {});
      this.sink.destroy(asError(reason));
    }
  }
  async [Symbol.asyncDispose]() {
    if (this.#closing) await this.#closing;
    else this.fail(undefined);
  }
}

export function fromWritable(
  writable: Writable,
  { backpressure = 'strict' }: { backpressure?: Backpressure } = {},
) {
  if (!writable || typeof writable.write !== 'function' || writable.writableObjectMode)
    throw invalid('Expected a byte-mode writable');
  if (!['strict', 'unbounded', 'drop-newest'].includes(backpressure)) {
    throw Object.assign(new TypeError('Unsupported backpressure'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  }
  const policies = sinks.get(writable) ?? new Map<Backpressure, ClassicWriter>();
  sinks.set(writable, policies);
  const writer = policies.get(backpressure) ?? new ClassicWriter(writable, backpressure);
  policies.set(backpressure, writer);
  return writer;
}
