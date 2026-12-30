import {
  pull as pipeline,
  pullSync as pipelineSync,
  shareProtocol,
  shareSyncProtocol,
  type PullOptions,
  type SyncTransform,
  type Transform,
} from 'new-streams';

import { range } from '../validation.js';
import { settings, type ChannelOptions } from './channel.js';
import { ByteQueue, type Batch, type Cursor } from './queue.js';
import { from, fromSync, mark } from './source.js';
import { deferred } from './write.js';

type Read = IteratorResult<Batch, void>;
const done: Read = { done: true, value: undefined };
type Input = Parameters<typeof from>[0];
type SyncInput = Parameters<typeof fromSync>[0];

// Eviction must retain the newest chunks even if a producer returns a
// single batch larger than the budget. Individual chunks stay intact.
function* split(batch: Batch, budget: number) {
  let bytes = 0;
  let start = 0;
  for (let i = 0; i < batch.length; i++) {
    if (i > start && bytes + batch[i].byteLength >= budget) {
      yield batch.slice(start, i);
      start = i;
      bytes = 0;
    }
    bytes += batch[i].byteLength;
  }
  if (start < batch.length) yield start ? batch.slice(start) : batch;
}

class Shared {
  readonly queue = new ByteQueue();
  readonly options: ReturnType<typeof settings>;
  #finished = false;
  #failure?: { reason: unknown };
  #parts?: Generator<Batch>;
  #changed?: ReturnType<typeof deferred<void>>;
  #reading = false;
  #dropped = false;
  #abort = () => this.cancel(this.options.signal?.reason);

  constructor(
    private iterator: Iterator<Batch> | AsyncIterator<Batch>,
    options: ChannelOptions,
  ) {
    this.options = settings(options, 65536);
    const { signal } = this.options;
    if (signal?.aborted) this.#abort();
    else signal?.addEventListener('abort', this.#abort, { once: true });
  }

  get consumerCount() {
    return this.queue.readers.size;
  }

  #notify() {
    this.#changed?.resolve();
    this.#changed = undefined;
  }

  cancel(reason?: unknown) {
    if (reason !== undefined) this.#failure = { reason };
    this.queue.clear();
    this.queue.readers.clear();
    this.#parts = undefined;
    if (!this.#finished) {
      this.#finish();
      const pending = this.iterator.return?.();
      if (pending instanceof Promise) pending.catch(() => {});
    }
  }
  #finish() {
    this.#finished = true;
    this.options.signal?.removeEventListener('abort', this.#abort);
    this.#notify();
  }

  detach(cursor: Cursor) {
    this.queue.detach(cursor);
    this.#notify();
    return done;
  }

  #take(cursor: Cursor): Read | undefined {
    if (this.#failure) {
      this.detach(cursor);
      throw this.#failure.reason;
    }
    if (!this.queue.readers.has(cursor)) return done;
    const value = this.queue.take(cursor);
    if (value) {
      this.#notify();
      return { done: false, value };
    }
    if (this.#finished) return this.detach(cursor);
    const { budget, backpressure } = this.options;
    if (this.queue.size >= budget) {
      if (backpressure === 'strict') {
        const size = this.queue.size;
        this.detach(cursor);
        range('buffered bytes', size, 0, budget - 1);
      } else if (backpressure === 'drop-oldest') {
        while (this.queue.size >= budget) this.queue.drop();
      }
    }
    if (this.#parts) {
      const part = this.#parts.next();
      if (!part.done) {
        this.queue.append(part.value);
        return this.#take(cursor);
      }
      this.#parts = undefined;
    }
  }

  #accept(result: IteratorResult<Batch>, discard = false) {
    if (this.#finished) return;
    if (result.done) this.#finish();
    else if (discard) this.#dropped = true;
    else if (this.options.backpressure === 'drop-oldest')
      this.#parts = split(result.value, this.options.budget);
    else this.queue.append(result.value);
  }

  nextSync(cursor: Cursor): Read {
    for (;;) {
      const result = this.#take(cursor);
      if (result) return result;
      try {
        this.#accept((this.iterator as Iterator<Batch>).next());
      } catch (reason) {
        this.cancel(reason);
        throw reason;
      }
    }
  }

  async #advance(discard: boolean) {
    this.#reading = true;
    try {
      this.#accept(await this.iterator.next(), discard);
    } catch (reason) {
      if (!this.#finished) this.cancel(reason);
    } finally {
      this.#reading = false;
      this.#notify();
    }
  }

  async next(cursor: Cursor): Promise<Read> {
    for (;;) {
      const result = this.#take(cursor);
      if (result) return result;
      // Concurrent readers share one pending next(). A cancellation or
      // another reader draining the queue can wake us before it resolves.
      const change = (this.#changed ??= deferred<void>());
      if (!this.#reading) {
        if (this.queue.size < this.options.budget) {
          this.#dropped = false;
          void this.#advance(false);
        } else if (this.options.backpressure === 'drop-newest' && !this.#dropped)
          void this.#advance(true);
      }
      await change.promise;
    }
  }
}

export function share(source: Input, options: ChannelOptions = {}) {
  const state = new Shared(from(source)[Symbol.asyncIterator](), options);
  return {
    get consumerCount() {
      return state.consumerCount;
    },
    cancel: (reason?: unknown) => state.cancel(reason),
    [Symbol.dispose]: () => state.cancel(),
    pull(...args: (Transform | PullOptions)[]) {
      const cursor = state.queue.attach();
      const stream = mark({
        [Symbol.asyncIterator]() {
          return {
            next: () => state.next(cursor),
            return: async () => state.detach(cursor),
          };
        },
      });
      return args.length ? mark(pipeline(stream, ...args)) : stream;
    },
  };
}

export function shareSync(source: SyncInput, options: ChannelOptions = {}) {
  if (options.backpressure === 'unbounded' || options.backpressure === 'drop-newest')
    throw Object.assign(new TypeError('Unsupported synchronous backpressure'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  const state = new Shared(fromSync(source)[Symbol.iterator](), options);
  return {
    get consumerCount() {
      return state.consumerCount;
    },
    cancel: (reason?: unknown) => state.cancel(reason),
    [Symbol.dispose]: () => state.cancel(),
    pull(...args: SyncTransform[]) {
      const cursor = state.queue.attach();
      const stream = {
        [Symbol.iterator]() {
          return {
            next: () => state.nextSync(cursor),
            return: () => state.detach(cursor),
          };
        },
      };
      return args.length ? pipelineSync(stream, ...args) : stream;
    },
  };
}

export const Share = {
  from(
    input: Input | { [shareProtocol](options?: ChannelOptions): unknown },
    options?: ChannelOptions,
  ) {
    if (input && typeof input === 'object' && shareProtocol in input)
      return input[shareProtocol](options);
    return share(input, options);
  },
};
export const SyncShare = {
  fromSync(
    input: SyncInput | { [shareSyncProtocol](options?: ChannelOptions): unknown },
    options?: ChannelOptions,
  ) {
    if (input && typeof input === 'object' && shareSyncProtocol in input)
      return input[shareSyncProtocol](options);
    return shareSync(input, options);
  },
};
