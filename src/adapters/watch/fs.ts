import { EventEmitter } from 'node:events';
import fs, { type Stats, type PathLike } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { poll, snapshot } from './snapshot.js';

export { realpathSync } from 'node:fs';

interface Options {
  encoding?: BufferEncoding | 'buffer';
  interval?: number;
  recursive?: boolean;
  persistent?: boolean;
  signal?: AbortSignal;
}
type Listener = (event: 'rename' | 'change', name: string | Buffer) => void;
type FileListener = (curr: Stats, prev: Stats) => void;

const filename = (file: PathLike) =>
  resolve(file instanceof URL ? fileURLToPath(file) : String(file));
class Handle extends EventEmitter {
  timer?: ReturnType<typeof setInterval>;
  closed = false;
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.emit('close');
  }
  stop() {
    this.close();
  }
  ref() {
    this.timer?.ref?.();
    return this;
  }
  unref() {
    this.timer?.unref?.();
    return this;
  }
  fail(error: unknown) {
    this.close();
    this.emit('error', error);
  }
  listen(opts: Options) {
    if (opts.persistent === false) this.unref();
    if (opts.signal) {
      const signal = opts.signal;
      const stop = () => this.close();
      if (signal.aborted) queueMicrotask(stop);
      else {
        signal.addEventListener('abort', stop, { once: true });
        this.once('close', () => signal.removeEventListener('abort', stop));
      }
    }
    return this;
  }
}

export function watch(
  file: PathLike,
  options?: Options | Listener | BufferEncoding,
  listener?: Listener,
) {
  const path = filename(file);
  fs.statSync(path); // Match fs.watch's synchronous ENOENT.
  const opts =
    typeof options === 'string'
      ? { encoding: options }
      : typeof options === 'function'
        ? {}
        : (options ?? {});
  const handle = new Handle();
  const callback = typeof options === 'function' ? options : listener;
  if (callback) handle.on('change', callback);
  handle.timer = poll(
    () => snapshot(path, opts.recursive),
    opts.interval ?? 80,
    (events) => {
      for (const item of events) {
        if (handle.closed) break;
        const name = relative(path, item.path) || basename(path);
        const arg =
          opts.encoding === 'buffer'
            ? Buffer.from(name)
            : opts.encoding
              ? Buffer.from(name).toString(opts.encoding)
              : name;
        handle.emit('change', item.type === 'update' ? 'change' : 'rename', arg);
      }
    },
    (e) => handle.fail(e),
  );
  return handle.listen(opts);
}

// watchFile allows a missing path and reports nlink=0 on removal. Workerd
// does not always assign a timestamp on write. Supply an observation time
// to watchFile listeners only, without writing metadata to the file.
function observed(path: string, previous?: Stats): Stats {
  const stats = fs.statSync(path, { throwIfNoEntry: false });
  if (!stats) {
    const missing = Object.create(null);
    Object.assign(missing, {
      size: 0,
      mtimeMs: 0,
      mtime: new Date(0),
      nlink: 0,
      isDirectory: () => false,
      isFile: () => false,
    });
    return missing;
  }
  if (previous && stats.mtimeMs <= previous.mtimeMs) {
    const time = Math.max(Date.now(), previous.mtimeMs + 1);
    Object.defineProperties(stats, { mtime: { value: new Date(time) }, mtimeMs: { value: time } });
  }
  return stats;
}

// A package such as Gaze may own multiple listeners for the same path.
// Weak handles keep completed requests and closed subscriptions collectible.
const handles = new Set<WeakRef<FileHandle>>();
const collected = new FinalizationRegistry<WeakRef<FileHandle>>((ref) => handles.delete(ref));
class FileHandle extends Handle {
  constructor(
    readonly path: string,
    readonly listener: FileListener,
  ) {
    super();
    const ref = new WeakRef(this);
    handles.add(ref);
    collected.register(this, ref, ref);
    this.once('close', () => {
      collected.unregister(ref);
      handles.delete(ref);
    });
  }
}

export function watchFile(
  file: PathLike,
  options: Options | FileListener,
  listener?: FileListener,
) {
  const opts = typeof options === 'function' ? {} : options;
  const callback = typeof options === 'function' ? options : listener;
  if (!callback) throw new TypeError('Expected watchFile listener');
  const path = filename(file);
  const handle = new FileHandle(path, callback);
  let last = observed(path);
  handle.on('change', callback);
  handle.timer = poll(
    () => snapshot(path),
    opts.interval ?? 120,
    () => {
      const before = last;
      last = observed(path, before);
      handle.emit('change', last, before);
    },
    (e) => handle.fail(e),
  );
  return handle.listen(opts);
}
export function unwatchFile(file: PathLike, listener?: FileListener) {
  const path = filename(file);
  for (const ref of handles) {
    const item = ref.deref();
    if (!item) handles.delete(ref);
    else if (item.path === path && (typeof listener !== 'function' || listener === item.listener))
      item.close();
  }
}

// Only the exact watcher entries import this view. Preserve all other
// methods, including stream constructors, without patching the global fs.
export default Object.assign(Object.create(fs), { watch, watchFile, unwatchFile });
