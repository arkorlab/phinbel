import {
  broadcastProtocol,
  drainableProtocol,
  pull,
  type Transform,
  type PullOptions,
} from 'new-streams';

import { range } from '../validation.js';
import { pipeTo } from './pipe.js';
import { ByteQueue, type Cursor, sizeOf } from './queue.js';
import { from, mark } from './source.js';

export type Policy = 'strict' | 'unbounded' | 'drop-oldest' | 'drop-newest';
interface Operation {
  signal?: AbortSignal;
}
export interface ChannelOptions extends Operation {
  budget?: number;
  backpressure?: Policy;
}

export function settings(
  { budget, backpressure = 'strict', signal }: ChannelOptions,
  defaultBudget: number,
) {
  if (!['strict', 'unbounded', 'drop-oldest', 'drop-newest'].includes(backpressure))
    throw Object.assign(new TypeError('Invalid backpressure policy'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  return {
    signal,
    backpressure,
    budget: range('budget', Math.trunc(budget ?? defaultBudget), 1, Number.MAX_SAFE_INTEGER),
  };
}

function invalidState(message: string) {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_STATE' });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const encode = new TextEncoder();
type Chunk = Uint8Array | string;
function convert(chunks: Iterable<Chunk>) {
  return Array.from(chunks, (chunk) =>
    chunk instanceof Uint8Array ? chunk : encode.encode(String(chunk)),
  ).filter((chunk) => chunk.byteLength);
}

type Pending = ReturnType<typeof deferred<void>> & { chunks: Uint8Array[] };
type Read = IteratorResult<Uint8Array[], void>;
const done: Read = { done: true, value: undefined };

// new-streams counts writes. Node counts buffered bytes and drains the
// entire buffer in one batch. Keep that state at the producer boundary,
// leaving transforms and consumer normalization to new-streams.
class Channel {
  #queue = new ByteQueue();
  #total = 0;
  #writes: Pending[] = [];
  #reads: (ReturnType<typeof deferred<Read>> & { cursor?: Cursor })[] = [];
  #drain?: ReturnType<typeof deferred<boolean>>;
  #end?: ReturnType<typeof deferred<number>>;
  #state: 'open' | 'closing' | 'closed' | 'failed' = 'open';
  #error: unknown;
  #abort = () => this.fail(this.options.signal?.reason);

  constructor(
    private options: ReturnType<typeof settings>,
    private multi = false,
  ) {
    const { signal } = options;
    if (signal?.aborted) this.#abort();
    else signal?.addEventListener('abort', this.#abort, { once: true });
  }

  get canWrite() {
    return this.#state === 'open' ? this.#queue.size < this.options.budget : null;
  }

  [drainableProtocol]() {
    if (this.canWrite === null) return null;
    if (this.canWrite) return Promise.resolve(true);
    return (this.#drain ??= deferred<boolean>()).promise;
  }

  #accept(chunks: Uint8Array[]) {
    if (this.#state !== 'open') return false;
    if (!chunks.length) return true;
    const size = sizeOf(chunks);
    if (!this.canWrite) {
      switch (this.options.backpressure) {
        case 'drop-newest':
          this.#total += size;
          return true;
        case 'drop-oldest':
          while (!this.canWrite) this.#queue.drop();
          break;
        default:
          // Both policies cap buffered bytes. Only the async pending-write
          // queue is unbounded, so the synchronous fast path still blocks.
          return false;
      }
    }
    this.#put(chunks, size);
    return true;
  }

  #put(chunks: Uint8Array[], size: number) {
    this.#total += size;
    this.#queue.append(chunks, size);
    for (const reader of this.#reads.splice(0)) {
      const value = this.#queue.take(reader.cursor);
      if (value) reader.resolve({ done: false, value });
      else this.#reads.push(reader);
    }
  }

  writeSync(chunk: Chunk) {
    return this.writevSync([chunk]);
  }
  writevSync(chunks: Iterable<Chunk>) {
    return this.#accept(convert(chunks));
  }
  write(chunk: Chunk, options?: Operation) {
    return this.writev([chunk], options);
  }
  async writev(input: Iterable<Chunk>, options?: Operation) {
    const { signal } = options ?? {};
    const chunks = convert(input);
    signal?.throwIfAborted();
    if (this.#accept(chunks)) return;
    if (this.#state !== 'open') throw invalidState('Writer is closed');
    if (this.options.backpressure === 'strict' && this.#writes.length)
      throw invalidState('Await the previous write before writing more data');
    const pending = { chunks, ...deferred<void>() };
    const abort = () => {
      const index = this.#writes.indexOf(pending);
      if (index >= 0) this.#writes.splice(index, 1);
      pending.reject(signal?.reason);
      if (this.multi && this.#state === 'closing') this.#closeReaders();
    };
    this.#writes.push(pending);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await pending.promise;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  #finish() {
    this.#state = 'closed';
    this.options.signal?.removeEventListener('abort', this.#abort);
    this.#end?.resolve(this.#total);
    for (const reader of this.#reads.splice(0)) reader.resolve(done);
  }

  endSync() {
    if (this.#state === 'open') {
      this.#state = 'closing';
      this.#drain?.resolve(false);
    }
    if (this.#state === 'closing') {
      if (this.multi) this.#closeReaders();
      else if (!this.#queue.size) this.#finish();
    }
    return this.#state === 'closed' ? this.#total : -1;
  }

  end(options?: Operation) {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#state === 'failed') return Promise.reject(this.#error);
    if (!this.#end) {
      this.#end = deferred<number>();
      const n = this.endSync();
      if (n >= 0) this.#end.resolve(n);
    }
    if (!signal) return this.#end.promise;
    const current = deferred<number>();
    const abort = () => current.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    this.#end.promise.then(current.resolve, current.reject);
    return current.promise.finally(() => signal.removeEventListener('abort', abort));
  }

  fail(reason?: unknown) {
    if (this.#state === 'closed' || this.#state === 'failed') return;
    this.options.signal?.removeEventListener('abort', this.#abort);
    this.#state = 'failed';
    this.#error = reason;
    this.#queue.clear();
    this.#queue.readers.clear();
    for (const reader of this.#reads.splice(0)) reader.reject(reason);
    for (const write of this.#writes.splice(0)) write.reject(reason);
    this.#end?.reject(reason);
    this.#drain?.reject(reason);
  }
  [Symbol.dispose]() {
    if (this.#state === 'open') this.fail();
  }
  async [Symbol.asyncDispose]() {
    if (this.#state === 'closing') await this.end();
    else this[Symbol.dispose]();
  }

  #flush() {
    while (this.#queue.size < this.options.budget && this.#writes.length) {
      const write = this.#writes.shift()!;
      this.#put(write.chunks, sizeOf(write.chunks));
      write.resolve();
    }
    if (this.canWrite) {
      this.#drain?.resolve(true);
      this.#drain = undefined;
    }
    if (this.multi && this.#state === 'closing') this.#closeReaders();
  }

  #closeReaders() {
    // A reader caught up with the queue must still receive pending writes.
    if (this.#writes.length) return;
    for (const reader of this.#reads.splice(0)) {
      if (reader.cursor) this.#queue.detach(reader.cursor);
      reader.resolve(done);
    }
    if (!this.#queue.readers.size) this.#finish();
  }

  #detach(cursor: Cursor) {
    this.#queue.detach(cursor);
    this.#reads = this.#reads.filter((read) => {
      if (read.cursor !== cursor) return true;
      read.resolve(done);
      return false;
    });
    this.#flush();
  }

  #next(cursor?: Cursor): Promise<Read> {
    if (this.#state === 'failed') return Promise.reject(this.#error);
    if (cursor && !this.#queue.readers.has(cursor)) return Promise.resolve(done);
    const value = this.#queue.take(cursor);
    if (value) {
      this.#flush();
      return Promise.resolve({ done: false, value });
    }
    if (this.#state !== 'open' && !this.#writes.length) {
      if (cursor) this.#detach(cursor);
      else if (this.#state === 'closing') this.#finish();
      return Promise.resolve(done);
    }
    const reader = deferred<Read>();
    this.#reads.push({ ...reader, cursor });
    return reader.promise;
  }

  source() {
    const channel = this;
    const cursor = this.multi && this.#state !== 'failed' ? this.#queue.attach() : undefined;
    const close = (reason: unknown) => {
      if (cursor) channel.#detach(cursor);
      else channel.fail(reason);
    };
    return {
      [Symbol.asyncIterator]() {
        let active = true;
        return {
          next: () => (active ? channel.#next(cursor) : Promise.resolve(done)),
          async return() {
            active = false;
            close(invalidState('Stream closed by consumer'));
            return done;
          },
          async throw(reason: unknown) {
            active = false;
            close(reason);
            throw reason;
          },
        };
      },
    };
  }

  broadcast() {
    const channel = this;
    const cancel = (reason?: unknown) => {
      if (reason !== undefined) return channel.fail(reason);
      channel.#queue.readers.clear();
      for (const write of channel.#writes.splice(0)) write.reject(invalidState('Channel canceled'));
      channel.endSync();
    };
    return {
      cancel,
      [Symbol.dispose]: cancel,
      get consumerCount() {
        return channel.#queue.readers.size;
      },
      push(...args: (Transform | PullOptions)[]) {
        const source = mark(channel.source());
        return args.length ? mark(pull(source, ...args)) : source;
      },
    };
  }
}

export function push(...args: (Transform | ChannelOptions)[]) {
  const last = args.at(-1);
  const opts =
    last && typeof last === 'object' && !('transform' in last)
      ? (args.pop() as ChannelOptions)
      : {};
  const writer = new Channel(settings(opts, 16384));
  const source = mark(writer.source());
  const readable = args.length
    ? pull(source, ...(args as Transform[]), { signal: opts.signal })
    : source;
  return { writer, readable };
}

export function duplex(options: ChannelOptions & { a?: ChannelOptions; b?: ChannelOptions } = {}) {
  const a = push({ ...options, ...options.a });
  const b = push({ ...options, ...options.b });
  function side(writer: Channel, readable: ReturnType<typeof push>['readable']) {
    const close = async () => {
      await writer.end();
    };
    return { writer, readable, close, [Symbol.asyncDispose]: close };
  }
  return [side(a.writer, b.readable), side(b.writer, a.readable)] as const;
}

export function broadcast(options: ChannelOptions = {}) {
  const writer = new Channel(settings(options, 65536), true);
  return { writer, broadcast: writer.broadcast() };
}

type Broadcastable = { [broadcastProtocol](options?: ChannelOptions): unknown };
export const Broadcast = {
  from(input: Parameters<typeof from>[0] | Broadcastable, options?: ChannelOptions) {
    if (input && typeof input === 'object' && broadcastProtocol in input)
      return input[broadcastProtocol](options);
    const result = broadcast(options);
    void pipeTo(input, result.writer, { signal: options?.signal }).catch(() => {
      // pipeTo has already failed the writer and notified all subscribers.
    });
    return result;
  },
};
