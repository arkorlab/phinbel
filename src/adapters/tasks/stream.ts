import { Buffer } from 'node:buffer';
import { Writable } from 'node:stream';

import { callable, taskModule, type File } from './files.js';
import { copy } from './queue.js';

type Callback = (err?: Error | null) => void;
type Destination = Writable & {
  flush?: (done?: Callback) => void | PromiseLike<void>;
  flushSync?: () => void;
};

function flushDestination(dest: Destination) {
  return new Promise<void>((resolve, reject) => {
    if (typeof dest.flush === 'function') {
      const callback = dest.flush.length > 0;
      const result = callback ? dest.flush((e) => (e ? reject(e) : resolve())) : dest.flush();
      if (result && typeof result.then === 'function') result.then(resolve, reject);
      else if (!callback) resolve();
    } else {
      dest.flushSync?.();
      resolve();
    }
  });
}

// Forward backpressure and finish to a job's actual writable stream. There
// is no shared buffer or Atomics.wait, so synchronous flush isn't available.
export class ThreadStream extends Writable {
  #destination?: Destination;
  // Queue a private zero-length write for each flush. Writable orders it
  // after construction and preceding writes, and before end or later data.
  readonly #flush = Buffer.alloc(0);
  ready = false;

  constructor(
    readonly options: { filename: File; workerData?: unknown; sync?: boolean; bufferSize?: number },
  ) {
    super({ highWaterMark: options.bufferSize });
    if (options.sync) throw new Error('Synchronous thread streams require a separate thread');
  }
  override _construct(done: Callback) {
    const { filename, workerData } = this.options;
    Promise.resolve()
      .then(() => callable(taskModule(filename, workerData))(copy(workerData)))
      .then((dest: Destination) => {
        if (!dest || typeof dest.write !== 'function')
          throw new TypeError('Expected a writable stream');
        this.#destination = dest;
        dest.on('error', (e) => this.destroy(e));
        this.ready = true;
        done();
        this.emit('ready');
      })
      .catch(done);
  }
  override _write(chunk: any, encoding: BufferEncoding, done: Callback) {
    if (chunk === this.#flush) flushDestination(this.#destination!).then(() => done(), done);
    else this.#destination!.write(chunk, encoding, done);
  }
  flush(callback?: Callback) {
    if (this.destroyed || this.writableEnded) {
      queueMicrotask(() => callback?.(new Error('the worker has exited')));
      return;
    }
    this.write(this.#flush, callback);
  }
  flushSync() {
    if (this.writableLength) throw new Error('Use flush(callback) in a Worker');
  }
  override _final(done: Callback) {
    this.#destination!.end(done);
  }
  override _destroy(error: Error | null, done: Callback) {
    if (!this.#destination?.writableFinished) this.#destination?.destroy();
    done(error);
  }
}
