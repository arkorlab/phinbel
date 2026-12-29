import { Readable, Writable } from 'node:stream';

import { drainableProtocol, type ByteStreamReadable } from 'new-streams';

import { invalid } from '../validation.js';
import { sizeOf } from './queue.js';
import { from } from './source.js';
import { convert, deferred, enqueue, invalidState, type Chunk, type Pending } from './write.js';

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
  #blocked = false;
  #pending: Pending[] = [];
  #drain?: ReturnType<typeof deferred<boolean>>;
  #closing?: ReturnType<typeof deferred<number>>;
  #ending = false;
  #finished = false;
  #failure?: { reason: unknown };

  constructor(
    private sink: Writable,
    private policy: Backpressure,
  ) {
    this.#blocked = !!sink.writableNeedDrain;
    sink.on('drain', this.#flush);
    sink.on('finish', this.#finish);
    sink.on('close', this.#close);
    sink.on('error', this.#error);
  }

  get canWrite() {
    if (
      this.#failure ||
      this.#closing ||
      this.#finished ||
      this.sink.destroyed ||
      this.sink.writableEnded
    )
      return null;
    return !(this.#blocked || this.sink.writableNeedDrain);
  }

  [drainableProtocol]() {
    if (this.canWrite === null) return null;
    if (this.canWrite) return Promise.resolve(true);
    return (this.#drain ??= deferred<boolean>()).promise;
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

  write(chunk: Chunk, options?: WriteOptions) {
    return this.writev([chunk], options);
  }

  async writev(input: Iterable<Chunk>, { signal }: WriteOptions = {}) {
    const chunks = convert(input);
    signal?.throwIfAborted();
    if (this.#failure) throw this.#failure.reason;
    if (this.canWrite === null) throw invalidState('Writer is closed');
    if (!chunks.length) return;
    if (this.canWrite) return this.#send(chunks);
    if (this.policy === 'drop-newest') {
      this.#total += sizeOf(chunks);
      return;
    }
    if (this.policy === 'strict' && this.#pending.length)
      throw invalidState('Await the previous write before writing more data');
    return enqueue(this.#pending, chunks, signal, () => this.#maybeEnd());
  }

  // A false return still accepts this write. Only subsequent batches must
  // wait for drain. The classic stream owns its queue and high-water mark.
  #send(chunks: Uint8Array[]) {
    for (const chunk of chunks) {
      if (this.sink.write(chunk) === false) this.#blocked = true;
      this.#total += chunk.byteLength;
    }
  }

  #flush = () => {
    this.#blocked = false;
    while (!this.#blocked && this.#pending.length) {
      const pending = this.#pending.shift()!;
      try {
        this.#send(pending.chunks);
        pending.resolve();
      } catch (cause) {
        pending.reject(cause);
        this.fail(cause);
        return;
      }
    }
    if (this.canWrite) {
      this.#drain?.resolve(true);
      this.#drain = undefined;
    }
    this.#maybeEnd();
  };

  #error = (reason: unknown) => {
    if (this.#failure || this.#finished) return;
    this.#failure = { reason };
    for (const pending of this.#pending.splice(0)) pending.reject(reason);
    this.#drain?.reject(reason);
    this.#closing?.reject(reason);
  };

  #close = () => {
    if (!this.#finished) this.#error(invalidState('Writable closed before finishing'));
    this.sink.removeListener('drain', this.#flush);
    this.sink.removeListener('finish', this.#finish);
    this.sink.removeListener('close', this.#close);
    this.sink.removeListener('error', this.#error);
  };

  #finish = () => {
    if (this.#pending.length) this.#error(invalidState('Writable ended with pending writes'));
    this.#finished = true;
    this.#drain?.resolve(false);
    this.#closing?.resolve(this.#total);
    this.#close();
  };

  #maybeEnd() {
    if (!this.#closing || this.#pending.length || this.#ending || this.#failure) return;
    this.#ending = true;
    try {
      this.sink.end((err?: Error | null) => {
        if (err) this.#error(err);
        else if (!this.#finished) this.#finish();
      });
    } catch (reason) {
      this.#error(reason);
    }
  }

  end({ signal }: WriteOptions = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#failure) return Promise.reject(this.#failure.reason);
    if (this.#closing) return this.#closing.promise;
    if (this.#finished) return Promise.resolve(this.#total);
    this.#closing = deferred<number>();
    this.#drain?.resolve(false);
    this.#maybeEnd();
    return this.#closing.promise;
  }

  fail(reason: unknown) {
    if (this.#failure || this.#finished) return;
    this.#error(reason);
    this.sink.destroy(asError(reason));
  }
  async [Symbol.asyncDispose]() {
    if (this.#closing) await this.#closing.promise;
    else this.fail(undefined);
  }
}

export function fromWritable(
  writable: Writable,
  { backpressure = 'strict' }: { backpressure?: Backpressure } = {},
) {
  if (
    !writable ||
    writable.writableObjectMode ||
    typeof writable.write !== 'function' ||
    typeof writable.end !== 'function' ||
    typeof writable.destroy !== 'function' ||
    typeof writable.on !== 'function' ||
    typeof writable.removeListener !== 'function'
  )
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
