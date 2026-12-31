import { Writable } from 'node:stream';

import { callable, taskModule, type File } from './files.js';
import { copy } from './queue.js';

type Callback = (err?: Error | null) => void;

// Forward backpressure and finish to a job's actual writable stream. There
// is no shared buffer or Atomics.wait, so synchronous flush isn't available.
export class ThreadStream extends Writable {
  #destination?: Writable;
  #pending = new Set<Callback>();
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
      .then((dest: Writable) => {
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
    this.#destination!.write(chunk, encoding, (error) => {
      done(error);
      if (!this.writableLength || error) this.finishFlush(error);
    });
  }
  flush(callback: Callback) {
    if (!this.writableLength) queueMicrotask(() => callback());
    else this.#pending.add(callback);
  }
  flushSync() {
    if (this.writableLength) throw new Error('Use flush(callback) in a Worker');
  }
  private finishFlush(error?: Error | null) {
    for (const cb of this.#pending) cb(error);
    this.#pending.clear();
  }
  override _final(done: Callback) {
    this.#destination!.end(done);
  }
  override _destroy(error: Error | null, done: Callback) {
    this.finishFlush(error);
    if (!this.#destination?.writableFinished) this.#destination?.destroy();
    done(error);
  }
}
