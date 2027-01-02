import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';

import { fromString } from '../modules/load.js';
import { execute, type File } from './files.js';
import { copy } from './queue.js';

class Port extends EventEmitter {
  closed = false;
  peer?: Port;
  postMessage(value: unknown, transfer?: Transferable[]) {
    const other = this.peer;
    if (!other || this.closed) return;
    const data = copy(value, transfer);
    queueMicrotask(() => {
      if (!other.closed) other.emit('message', data);
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
    this.removeAllListeners();
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  start() {}
}

class MessageChannel {
  port1 = new Port();
  port2 = new Port();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

interface WorkerOptions {
  workerData?: unknown;
  eval?: boolean;
  transferList?: Transferable[];
  resourceLimits?: object;
}

export class Worker extends Port {
  readonly #child = new Port();
  #exited = false;
  constructor(filename: File, options: WorkerOptions = {}) {
    super();
    if (options.resourceLimits)
      throw new Error('Resource isolation requires actual worker threads');
    this.#child.peer = this;
    this.peer = this.#child;
    const threads = {
      parentPort: this.#child,
      workerData: copy(options.workerData, options.transferList),
      isMainThread: false,
      MessageChannel,
      MessagePort: Port,
    };
    this.#child.once('close', () => this.exit(0));
    queueMicrotask(() => {
      if (this.#exited) return;
      this.emit('online');
      try {
        const bindings = {
          worker_threads: threads,
          'node:worker_threads': threads,
          bthreads: threads,
        };
        if (options.eval) fromString(String(filename), resolve('task.cjs'), { bindings });
        else execute(filename, bindings);
        if (!this.#child.listenerCount('message')) queueMicrotask(() => this.exit(0));
      } catch (error) {
        try {
          this.emit('error', error);
        } finally {
          this.exit(1);
        }
      }
    });
  }
  private exit(code: number) {
    if (this.#exited) return;
    this.#exited = true;
    this.#child.close();
    this.emit('exit', code);
    super.close();
  }
  async terminate(callback?: (err: null, code: number) => void) {
    const status = this.#exited ? 0 : 1;
    this.exit(status);
    if (callback) queueMicrotask(() => callback(null, status));
    return status;
  }
}

export const bthreads = {
  Worker,
  MessageChannel,
  MessagePort: Port,
  isMainThread: true,
  parentPort: null,
};
