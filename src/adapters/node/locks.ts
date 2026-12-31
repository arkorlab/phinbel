import fs, { type PathLike } from 'node:fs';

import hooks from '../modules/hooks.cjs';

const SH = 1,
  EX = 2,
  NB = 4,
  UN = 8;
export const constants = { LOCK_SH: SH, LOCK_EX: EX, LOCK_NB: NB, LOCK_UN: UN };
type Done = (error: Error | null) => void;
interface Lock {
  held: Map<number, number>;
  waiting: { fd: number; mode: number; done: Done }[];
  open: number;
}
interface State {
  files: Map<string, Lock>;
  descriptors: Map<number, string>;
}
const requests = new WeakMap<object, State>();

function error(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}
function invalid() {
  return error('EBADF', 'Invalid or closed file descriptor');
}
function notify(done: Done, e: Error | null = null) {
  queueMicrotask(() => done(e));
}
function available(lock: Lock, mode: number) {
  return !lock.held.size || (mode === SH && ![...lock.held.values()].includes(EX));
}
function wake(lock: Lock) {
  while (lock.waiting.length && available(lock, lock.waiting[0].mode)) {
    const { fd, mode, done } = lock.waiting.shift()!;
    lock.held.set(fd, mode);
    notify(done);
  }
}

export function closed(fd: number, key = hooks.current()) {
  const state = key && requests.get(key);
  const path = state?.descriptors.get(fd);
  if (!state || path === undefined) return;
  state.descriptors.delete(fd);
  const lock = state.files.get(path)!;
  lock.held.delete(fd);
  lock.waiting = lock.waiting.filter((pending) => {
    if (pending.fd !== fd) return true;
    notify(pending.done, invalid());
    return false;
  });
  if (--lock.open === 0) state.files.delete(path);
  else wake(lock);
}

// Workerd reports dev=ino=0 for all files. Store no contents and never
// share the descriptor table across requests or mutate the native fs object.
export function opened(fd: number, path: PathLike, key = hooks.current()) {
  if (!key) return;
  const state: State = requests.get(key) ?? { files: new Map(), descriptors: new Map() };
  closed(fd, key);
  let real: string;
  try {
    real = fs.realpathSync(path);
  } catch {
    return;
  }
  requests.set(key, state);
  const file = state.files.get(real) ?? { held: new Map(), waiting: [], open: 0 };
  ++file.open;
  state.files.set(real, file);
  state.descriptors.set(fd, real);
}

function request(fd: number, flags: number, done?: Done) {
  if (!Number.isInteger(flags) || ![SH, EX, SH | NB, EX | NB, UN, UN | NB].includes(flags))
    throw error('EINVAL', 'Invalid flock flags');
  fs.fstatSync(fd);
  const key = hooks.current();
  const state = key && requests.get(key);
  const path = state?.descriptors.get(fd);
  if (!state || path === undefined)
    throw error(
      'ENOTSUP',
      'Open the file in a module importing fs-ext in the current Worker request',
    );
  const lock = state.files.get(path)!;
  const mode = flags & ~NB;
  if (lock.waiting.some((p) => p.fd === fd))
    throw error('EBUSY', 'A lock request is already pending for this descriptor');
  if (lock.held.get(fd) !== mode) {
    // Conversions can release the previous lock before granting the new one.
    lock.held.delete(fd);
    wake(lock);
    if (mode !== UN) {
      if (!available(lock, mode) || lock.waiting.length) {
        // A synchronous wait would deadlock the isolate.
        if (!done || flags & NB) throw error('EAGAIN', 'The file is locked');
        lock.waiting.push({ fd, mode, done });
        return;
      }
      lock.held.set(fd, mode);
    }
  }
  if (done) notify(done);
}

export function flock(fd: number, flags: number, done?: Done) {
  if (!done) return request(fd, flags);
  try {
    request(fd, flags, done);
  } catch (e) {
    notify(done, e as Error);
  }
}
function unsupported(...args: unknown[]) {
  const e = error('ENOTSUP', 'Only advisory flock is available in a Worker');
  const callback = args.at(-1);
  if (typeof callback === 'function') return notify(callback as Done, e);
  throw e;
}
export { unsupported as fcntl, unsupported as seek, unsupported as statVFS };
