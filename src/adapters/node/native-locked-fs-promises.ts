import hooks from '../modules/hooks.cjs';
import { closed, opened } from './locks.js';
import host from './native-fs-promises.js';

export * from './native-fs-promises.js';

export const open: typeof host.open = async (path, flags, mode) => {
  const key = hooks.current();
  const handle = await host.open(path, flags, mode);
  const fd = handle.fd;
  opened(fd, path, key);
  (handle as typeof handle & { once(event: 'close', fn: () => void): void }).once('close', () =>
    closed(fd, key),
  );
  return handle;
};

export default Object.defineProperties(
  {},
  { ...Object.getOwnPropertyDescriptors(host), ...Object.getOwnPropertyDescriptors({ open }) },
) as typeof host;
