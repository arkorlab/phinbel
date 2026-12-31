import { callable, execute, taskModule, type File } from './files.js';
import { copy, Queue } from './queue.js';

type Task = (...args: any[]) => any;
interface RunOptions {
  signal?: AbortSignal;
  timeout?: number;
  transfer?: Transferable[];
}
function invoke(queue: Queue, task: Task, args: any[], options: RunOptions = {}) {
  if (typeof task !== 'function') throw new TypeError('Expected a task function');
  const inputs = copy(args, options.transfer);
  return queue.submit(async () => copy(await task(...inputs)), options);
}

export class AsyncWorker {
  #queue = new Queue();
  get isRunning() {
    return !this.#queue.closed;
  }
  task = (fn: Task, ...args: any[]) => invoke(this.#queue, fn, args);
  kill = () => this.#queue.destroy();
}

interface PoolOptions {
  size: number;
  workerData?: unknown;
}
class StaticPool extends Queue {
  readonly #task: Task;
  constructor(opts: PoolOptions & { task: File | Task }) {
    super(opts.size);
    this.#task =
      typeof opts.task === 'function'
        ? opts.task.bind({ workerData: copy(opts.workerData) })
        : callable(taskModule(opts.task, opts.workerData));
  }
  exec(data: unknown) {
    return invoke(this, this.#task, [data]);
  }
  createExecutor() {
    const options: RunOptions = {};
    const task = this.#task;
    const queue = this;
    return {
      setTimeout(ms: number) {
        options.timeout = ms;
        return this;
      },
      setTransferList(list: Transferable[]) {
        options.transfer = list;
        return this;
      },
      exec(data: unknown) {
        return invoke(queue, task, [data], options);
      },
    };
  }
}
class DynamicPool extends Queue {
  constructor(size: number) {
    super(size);
  }
  exec({
    task,
    param,
    workerData,
    timeout,
    transferList,
  }: {
    task: Task;
    param?: unknown;
    workerData?: unknown;
    timeout?: number;
    transferList?: Transferable[];
  }) {
    return invoke(this, task.bind({ workerData: copy(workerData) }), [param], {
      timeout,
      transfer: transferList,
    });
  }
}
export const threadPool = {
  StaticPool,
  DynamicPool,
  isTimeoutError: (e: unknown) => e instanceof Error && e.name === 'TimeoutError',
};

interface Settings {
  maxWorkers?: number;
  maxQueueSize?: number;
  workerType?: string;
}
class WorkerPool extends Queue {
  #handlers?: Record<string, Task>;
  constructor(script: File | undefined, settings: Settings) {
    super(settings.maxWorkers ?? 1, settings.maxQueueSize);
    if (settings.workerType && settings.workerType !== 'auto')
      throw new Error('A specific worker backend is unavailable');
    if (script) {
      execute(script, {
        workerpool: {
          worker: (methods: Record<string, Task>) => {
            this.#handlers = methods;
          },
          isMainThread: false,
        },
      });
      if (!this.#handlers) throw new Error('Task script did not register any methods');
    }
  }
  exec(fn: Task | string, params: unknown[] = [], options?: RunOptions) {
    const task = typeof fn === 'string' ? callable(this.#handlers ?? {}, fn) : fn;
    return invoke(this, task, params, options);
  }
  async proxy() {
    return Object.fromEntries(
      Object.keys(this.#handlers ?? {}).map((name) => [
        name,
        (...args: any[]) => this.exec(name, args),
      ]),
    );
  }
  stats() {
    return {
      totalWorkers: this.concurrency,
      busyWorkers: this.active,
      idleWorkers: this.concurrency - this.active,
      pendingTasks: this.queueSize,
      activeTasks: this.active,
    };
  }
  terminate(force = false) {
    return this.close(force);
  }
}

export const workerpool = {
  pool(script?: File | Settings, options: Settings = {}) {
    return script && typeof script === 'object' && !(script instanceof URL)
      ? new WorkerPool(undefined, script)
      : new WorkerPool(script, options);
  },
  isMainThread: true,
};
