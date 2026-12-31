import { callable, execute, taskModule, type File } from './files.js';
import { copy, Queue } from './queue.js';

interface JestOptions {
  exposedMethods?: string[];
  numWorkers?: number;
  setupArgs?: unknown[];
  forkOptions?: object;
}

class JestWorker {
  #queue: Queue;
  #setup: Promise<any>;
  #end?: Promise<{ forceExited: boolean }>;
  constructor(file: File, options: JestOptions = {}) {
    if (options.forkOptions) throw new Error('Fork options require separate Node.js processes');
    this.#queue = new Queue(options.numWorkers ?? 1);
    const mod = taskModule(file);
    const methods =
      options.exposedMethods ??
      (typeof mod === 'function'
        ? ['default']
        : Object.keys(mod).filter(
            (key) => typeof mod[key] === 'function' && !['setup', 'teardown'].includes(key),
          ));
    for (const key of methods) {
      if (key in this || key.startsWith('_')) throw new TypeError('Invalid exposed method ' + key);
      Object.defineProperty(this, key, {
        value: (...args: unknown[]) => {
          const input = copy(args);
          return this.#queue.submit(async () => {
            const target = await this.#setup;
            return copy(await callable(target, key)(...input));
          });
        },
      });
    }
    this.#setup = Promise.resolve(mod.setup?.(...copy(options.setupArgs ?? []))).then(() => mod);
  }
  getStdout() {
    throw new Error('Per-thread stdout is not available');
  }
  getStderr() {
    throw new Error('Per-thread stderr is not available');
  }
  end() {
    return (this.#end ??= this.#queue.close().then(async () => {
      await (await this.#setup).teardown?.();
      return { forceExited: false };
    }));
  }
}
export const jest = { Worker: JestWorker };

type FarmOptions = {
  maxConcurrentWorkers?: number;
  maxConcurrentCalls?: number;
  maxCallTime?: number;
};
const farms = new WeakMap<object, Queue>();

function startFarm(options: string | FarmOptions, file: File | string[], methods?: string[]) {
  if (typeof options === 'string') {
    methods = file as string[];
    file = options;
    options = {};
  }
  const { maxConcurrentWorkers, maxConcurrentCalls, maxCallTime } = options;
  const mod = taskModule(file as File);
  const queue = new Queue(maxConcurrentWorkers ?? 1, maxConcurrentCalls);
  const method =
    (name: string) =>
    (...params: any[]) => {
      const cb = params.pop();
      if (typeof cb !== 'function') throw new TypeError('Expected callback');
      const args = copy(params);
      queue
        .submit(
          () =>
            new Promise<any[]>((ok, fail) => {
              callable(mod, name)(...args, (e: unknown, ...values: any[]) => {
                if (e) fail(e);
                else
                  try {
                    ok(copy(values));
                  } catch (error) {
                    fail(error);
                  }
              });
            }),
          { timeout: maxCallTime },
        )
        .then(
          (values) => cb(null, ...values),
          (error) => cb(error),
        );
    };
  const api = methods
    ? Object.fromEntries(methods.map((name) => [name, method(name)]))
    : method('default');
  farms.set(api, queue);
  return api;
}

export const farm = Object.assign(startFarm, {
  end(api: object, callback?: (err?: unknown) => void) {
    const queue = farms.get(api);
    if (!queue) throw new Error('Worker farm not found');
    farms.delete(api);
    void queue.close().then(
      () => callback?.(),
      (error) => callback?.(error),
    );
  },
});

class Thread {
  constructor(readonly file: File) {}
}
const running = new WeakMap<object, Queue>();
async function spawn(worker: Thread) {
  let target: any;
  execute(worker.file, {
    'threads/worker': {
      expose(api: unknown) {
        target = api;
      },
    },
  });
  if (!target) throw new Error('Task did not expose a function or API');
  const queue = new Queue();
  const method =
    (name: string) =>
    (...params: any[]) => {
      const args = copy(params);
      return queue.submit(async () => copy(await callable(target, name)(...args)));
    };
  const api =
    typeof target === 'function'
      ? method('default')
      : Object.fromEntries(Object.keys(target).map((k) => [k, method(k)]));
  running.set(api, queue);
  return api;
}
export const threads = {
  Worker: Thread,
  spawn,
  Thread: {
    async terminate(api: object) {
      const queue = running.get(api);
      if (!queue) throw new Error('Unknown task proxy');
      running.delete(api);
      await queue.destroy();
    },
  },
};
