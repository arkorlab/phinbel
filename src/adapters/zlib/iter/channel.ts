import { drainableProtocol, pull, type Transform } from 'new-streams';

import { range } from '../validation.js';
import { mark } from './source.js';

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

function deferred<T>() {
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
  #batches: Uint8Array[][] = [];
  #length = 0;
  #total = 0;
  #writes: Pending[] = [];
  #reads: ReturnType<typeof deferred<Read>>[] = [];
  #drain?: ReturnType<typeof deferred<boolean>>;
  #end?: ReturnType<typeof deferred<number>>;
  #state: 'open' | 'closing' | 'closed' | 'failed' = 'open';
  #error: unknown;
  #abort = () => this.fail(this.options.signal?.reason);

  constructor(private options: ReturnType<typeof settings>) {
    const { signal } = options;
    if (signal?.aborted) this.#abort();
    else signal?.addEventListener('abort', this.#abort, { once: true });
  }

  get canWrite() {
    return this.#state === 'open' ? this.#length < this.options.budget : null;
  }

  [drainableProtocol]() {
    if (this.canWrite === null) return null;
    if (this.canWrite) return Promise.resolve(true);
    return (this.#drain ??= deferred<boolean>()).promise;
  }

  #accept(chunks: Uint8Array[]) {
    if (this.#state !== 'open') return false;
    if (!chunks.length) return true;
    const size = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (!this.canWrite) {
      switch (this.options.backpressure) {
        case 'drop-newest':
          this.#total += size;
          return true;
        case 'drop-oldest':
          while (!this.canWrite)
            for (const chunk of this.#batches.shift()!) this.#length -= chunk.byteLength;
          break;
        default:
          return false;
      }
    }
    this.#put(chunks, size);
    return true;
  }

  #put(chunks: Uint8Array[], size: number) {
    this.#total += size;
    if (this.#reads.length) this.#reads.shift()!.resolve({ done: false, value: chunks });
    else {
      this.#length += size;
      this.#batches.push(chunks);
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
    if (this.#state === 'closing' && !this.#length) this.#finish();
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
    this.#length = this.#batches.length = 0;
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

  #next(): Promise<Read> {
    if (this.#state === 'failed') return Promise.reject(this.#error);
    if (this.#length) {
      const value = this.#batches.flat();
      this.#batches = [];
      this.#length = 0;
      while (this.#length < this.options.budget && this.#writes.length) {
        const write = this.#writes.shift()!;
        this.#put(
          write.chunks,
          write.chunks.reduce((sum, c) => sum + c.byteLength, 0),
        );
        write.resolve();
      }
      if (this.canWrite) {
        this.#drain?.resolve(true);
        this.#drain = undefined;
      }
      return Promise.resolve({ done: false, value });
    }
    if (this.#state === 'closing') this.#finish();
    if (this.#state === 'closed') return Promise.resolve(done);
    const reader = deferred<Read>();
    this.#reads.push(reader);
    return reader.promise;
  }

  source() {
    const channel = this;
    return {
      [Symbol.asyncIterator]() {
        let active = true;
        return {
          next: () => (active ? channel.#next() : Promise.resolve(done)),
          async return() {
            active = false;
            channel.fail(invalidState('Stream closed by consumer'));
            return done;
          },
          async throw(reason: unknown) {
            active = false;
            channel.fail(reason);
            throw reason;
          },
        };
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
