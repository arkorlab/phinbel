import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fromString } from '../modules/load.js';
import { copy } from './queue.js';

export type File = string | URL;
type Factory = (
  module: { exports: any },
  exports: any,
  require: (id: string) => any,
  filename: string,
  dirname: string,
  url: string,
) => void;

const linked = new Map<string, Factory>();
function filename(file: File) {
  if (!file) throw new TypeError('A task filename is required');
  return file instanceof URL || file.startsWith('file:') ? fileURLToPath(file) : resolve(file);
}

// Store only immutable factories from the bundle. Always create the module
// state, messages and task bindings inside the current request.
export function link(id: string, base: string, factory: Factory) {
  linked.set(id, factory);
  linked.set(filename(new URL(id, base)), factory);
}

export function execute(file: File, bindings: Record<string, unknown> = {}): any {
  const path = filename(file);
  const run = linked.get(path) ?? (typeof file === 'string' ? linked.get(file) : undefined);
  if (!run) {
    if (!path.startsWith('/tmp/')) throw new Error('Task was not statically bundled: ' + path);
    return fromString(readFileSync(path, 'utf8'), path, { bindings, typescript: true });
  }
  const module = { exports: {} };
  run(
    module,
    module.exports,
    (id) => {
      if (Object.hasOwn(bindings, id)) return bindings[id];
      const builtin = process.getBuiltinModule(id);
      if (builtin !== undefined) return builtin;
      throw new Error('Task module is not bundled: ' + id);
    },
    path,
    dirname(path),
    pathToFileURL(path).href,
  );
  return module.exports;
}

export function taskModule(
  file: File,
  workerData?: unknown,
  context: Record<string, unknown> = {},
) {
  const scope = { workerData: copy(workerData), parentPort: null, isMainThread: false, ...context };
  const api = execute(file, {
    'node:worker_threads': scope,
    worker_threads: scope,
    bthreads: scope,
  });
  return api;
}
export function callable(api: any, name = 'default'): (...args: any[]) => any {
  const fn =
    name === 'default' && typeof api === 'function'
      ? api
      : Object.hasOwn(api, name)
        ? api[name]
        : undefined;
  if (typeof fn !== 'function')
    throw new TypeError('Task does not export a function named ' + name);
  return fn;
}
