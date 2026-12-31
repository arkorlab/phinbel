import { EventEmitter } from 'node:events';

type Job = { start: () => void; cancel: (error: unknown) => void };
interface Options {
  signal?: AbortSignal;
  timeout?: number;
}
export function copy<T>(value: T, transfer?: Transferable[]): T {
  return transfer?.length ? structuredClone(value, { transfer }) : structuredClone(value);
}

// Concurrent awaits can overlap, CPU execution cannot. In particular, an
// abort can stop queued work but cannot interrupt synchronous user code.
export class Queue extends EventEmitter {
  readonly #waiting: Job[] = [];
  readonly #running = new Set<Job>();
  #closed = false;
  #finish?: () => void;
  #closing?: Promise<void>;
  completed = 0;
  constructor(
    readonly concurrency = 1,
    readonly maxQueue = Infinity,
  ) {
    super();
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw new RangeError('Expected a positive concurrency');
  }
  get queueSize() {
    return this.#waiting.length;
  }
  get active() {
    return this.#running.size;
  }
  get closed() {
    return this.#closed;
  }

  private pump() {
    while (this.#running.size < this.concurrency && this.#waiting.length) {
      const job = this.#waiting.shift()!;
      this.#running.add(job);
      queueMicrotask(job.start);
    }
    if (!this.active && !this.queueSize) {
      this.#finish?.();
      this.emit('drain');
    }
  }

  submit<T>(action: () => T | PromiseLike<T>, options: Options = {}) {
    return new Promise<T>((resolve, reject) => {
      if (this.#closed) throw new Error('Pool is closed');
      if (options.signal?.aborted) throw options.signal.reason;
      if (this.active >= this.concurrency && this.queueSize >= this.maxQueue)
        throw new Error('Task queue is full');
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => job.cancel(options.signal?.reason);
      function cleanup() {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      }
      const job: Job = {
        cancel: (error) => {
          if (cancelled) return;
          cancelled = true;
          cleanup();
          const index = this.#waiting.indexOf(job);
          if (index >= 0) this.#waiting.splice(index, 1);
          reject(error);
        },
        start: async () => {
          try {
            if (!cancelled) {
              const result = await action();
              if (!cancelled) resolve(result);
            }
          } catch (error) {
            reject(error);
          } finally {
            cleanup();
            this.#running.delete(job);
            this.completed++;
            this.pump();
          }
        },
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.timeout && options.timeout > 0)
        timer = setTimeout(
          () => job.cancel(new DOMException('Task timed out', 'TimeoutError')),
          options.timeout,
        );
      this.#waiting.push(job);
      this.pump();
    });
  }

  close(force: boolean | { force?: boolean } = false) {
    if (!this.#closing)
      this.#closing = new Promise<void>((resolve) => {
        this.#finish = resolve;
      });
    this.#closed = true;
    if (typeof force === 'boolean' ? force : force.force) {
      const error = new Error('Pool terminated');
      for (const job of [...this.#waiting, ...this.#running]) job.cancel(error);
    }
    if (!this.active && !this.queueSize) this.#finish?.();
    return this.#closing;
  }
  destroy() {
    return this.close(true);
  }
}
