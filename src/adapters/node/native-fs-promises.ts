import host, { type FileHandle } from 'node:fs/promises';

import { unimplemented } from './common.js';
import { createInterface } from './native-readline.js';
import { template, type Options, type Prefix } from './native-temp.js';

// Keep the native handle (including its private slots and async disposal).
// Workerd currently exposes a throwing stub. Let a working implementation
// take precedence, and preserve filesystem and argument errors.
function withLines(handle: FileHandle) {
  const original = handle.readLines;
  function readLines(this: FileHandle, options?: Parameters<FileHandle['readLines']>[0]) {
    if (original) {
      try {
        return original.call(this, options);
      } catch (error) {
        if (!unimplemented(error) && (error as Error)?.message !== 'not implemented') throw error;
      }
    }
    const input = this.createReadStream(options);
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.once('close', () => {
      if (!input.readableEnded && options?.autoClose !== false) input.destroy();
    });
    return lines;
  }
  Object.defineProperty(handle, 'readLines', {
    configurable: true,
    writable: true,
    value: readLines,
  });
  return handle;
}

async function openWithLines(...args: Parameters<typeof host.open>) {
  const handle = await host.open(...args);
  try {
    return withLines(handle);
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Workerd also exports its FileHandle constructor. On Node the handle
// already supplies readLines and the original open can pass straight through.
export const open = 'FileHandle' in host ? openWithLines : host.open;

async function temporary(prefix: Prefix, options?: Options) {
  const names = template(prefix, options);
  for (;;) {
    const { name, path } = names.next();
    try {
      return { __proto__: null, path, handle: await open(name, 'wx+', 0o600) };
    } catch (error) {
      if (!names.retry(error)) throw error;
    }
  }
}

function selectTemporary() {
  return (host as typeof host & { mkstemp?: typeof temporary }).mkstemp ?? temporary;
}
export const mkstemp = /* @__PURE__ */ selectTemporary();

export default /* @__PURE__ */ Object.assign({}, host, { open, mkstemp });
