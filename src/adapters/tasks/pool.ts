import { callable, execute, taskModule, type File } from './files.js';
import { copy, Queue } from './queue.js';

interface PoolOptions {
  filename?: File;
  name?: string;
  minThreads?: number;
  maxThreads?: number;
  maxQueue?: number | 'auto';
  workerData?: unknown;
  resourceLimits?: object;
  runtime?: string;
}
interface TaskOptions {
  filename?: File;
  name?: string;
  signal?: AbortSignal;
  transferList?: Transferable[];
}
class FilePool extends Queue {
  readonly #idle: Map<string, any>[] = [];
  readonly options: PoolOptions;
  constructor(opts: PoolOptions = {}) {
    const count = opts.maxThreads ?? opts.minThreads ?? 1;
    super(count, opts.maxQueue === 'auto' ? count ** 2 : opts.maxQueue);
    if (opts.resourceLimits || opts.runtime === 'child_process')
      throw new Error('Task isolation requires a separate runtime');
    this.options = { ...opts, workerData: copy(opts.workerData) };
  }
  getModule(file: File) {
    return taskModule(file, this.options.workerData);
  }
  async run(input: unknown, options: TaskOptions = {}) {
    const file = options.filename ?? this.options.filename;
    if (!file) throw new Error('A filename must be provided');
    const args = copy(input, options.transferList);
    return this.submit(async () => {
      const slot = this.#idle.pop() ?? new Map<string, any>();
      const id = String(file);
      try {
        if (!slot.has(id)) slot.set(id, this.getModule(file));
        const name = options.name ?? this.options.name;
        const fn = callable(slot.get(id), name);
        return copy(await fn(args));
      } finally {
        if (!this.closed) this.#idle.push(slot);
      }
    }, options);
  }
  override close(force?: boolean | { force?: boolean }) {
    this.#idle.length = 0;
    return super.close(force);
  }
}
export class Piscina extends FilePool {
  static get Piscina() {
    return Piscina;
  }
  static get version() {
    return '5.4.0';
  }
  static get isWorkerThread() {
    return false;
  }
}
export class Tinypool extends FilePool {
  static get version() {
    return '2.2.0';
  }
}

type Handler = (arg: unknown) => unknown;
export class ThreadWorker {
  constructor(readonly task: Handler | Record<string, Handler>) {}
}
export class FixedThreadPool extends FilePool {
  constructor(size: number, file: File, options: PoolOptions = {}) {
    super({ ...options, filename: file, maxThreads: size });
  }
  override getModule(file: File) {
    const exported = execute(file, { poolifier: { ThreadWorker } });
    const worker = exported?.default ?? exported;
    if (!(worker instanceof ThreadWorker)) throw new TypeError('Expected an exported ThreadWorker');
    if (typeof worker.task === 'function') return worker.task;
    return { default: Object.values(worker.task)[0], ...worker.task };
  }
  execute(data: unknown, name?: string, transferList?: Transferable[]) {
    return this.run(data, { name, transferList });
  }
  mapExecute(data: Iterable<unknown>, name?: string) {
    return Promise.all(Array.from(data, (item) => this.execute(item, name)));
  }
}
export class DynamicThreadPool extends FixedThreadPool {
  constructor(min: number, max: number, file: File, options?: PoolOptions) {
    super(max, file, options);
    if (min < 0 || min > max) throw new RangeError('Invalid pool boundaries');
  }
}
export const poolifier = { FixedThreadPool, DynamicThreadPool, ThreadWorker };
