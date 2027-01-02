import type fs from 'node:fs';

import hooks from '../modules/hooks.cjs';
import { closed, opened } from './locks.js';
import host from './native-fs.js';
import promises from './native-locked-fs-promises.js';

export * from './native-fs.js';
export { promises };

export const openSync: typeof host.openSync = (path, flags, mode) => {
  const fd = host.openSync(path, flags, mode);
  opened(fd, path);
  return fd;
};
export const closeSync: typeof host.closeSync = (fd) => {
  host.closeSync(fd);
  closed(fd);
};

type Open = (err: NodeJS.ErrnoException | null, fd: number) => void;
export function open(
  path: fs.PathLike,
  flags: fs.OpenMode,
  mode: fs.Mode | Open | undefined | null,
  cb?: Open,
) {
  const key = hooks.current();
  const done = typeof mode === 'function' ? mode : cb;
  if (typeof done !== 'function') throw new TypeError('Expected an open callback');
  host.open(path, flags, typeof mode === 'function' ? undefined : mode, (err, fd) => {
    if (!err) opened(fd, path, key);
    done(err, fd);
  });
}
export function close(fd: number, callback?: fs.NoParamCallback) {
  const key = hooks.current();
  host.close(fd, (err) => {
    if (!err) closed(fd, key);
    callback?.(err);
  });
}

// Keep getters, enumerability and other native methods. Never patch host fs.
const wrapper = Object.defineProperties(
  {},
  {
    ...Object.getOwnPropertyDescriptors(host),
    ...Object.getOwnPropertyDescriptors({ open, openSync, close, closeSync, promises }),
  },
);
export default wrapper as typeof host;
