import host, { type PathLike } from 'node:fs';

import { invalid } from '../validation.js';
import { Blob, hasTextStream, withTextStream } from './blob.js';
import promises from './native-fs-promises.js';
import { template, type Options, type Prefix } from './native-temp.js';
import { Utf8Stream as Writer } from './native-utf8-stream.js';

export { promises };

function temporarySync(prefix: Prefix, options?: Options) {
  const names = template(prefix, options);
  for (;;) {
    const { name, path } = names.next();
    try {
      return { path, fd: host.openSync(name, 'wx+', 0o600) };
    } catch (error) {
      if (!names.retry(error)) throw error;
    }
  }
}

type Callback = (
  error: NodeJS.ErrnoException | null,
  result?: ReturnType<typeof temporarySync>,
) => void;

function temporary(prefix: Prefix, options: Options | Callback, callback?: Callback) {
  const done = typeof options === 'function' ? options : callback;
  if (typeof done !== 'function') throw invalid('callback must be a function');
  const names = template(prefix, typeof options === 'function' ? undefined : options);

  function attempt() {
    const { name, path } = names.next();
    host.open(name, 'wx+', 0o600, (error, fd) => {
      if (!error) return done!(null, { path, fd });
      if (!names.retry(error)) return done!(error);
      attempt();
    });
  }
  attempt();
}

type BlobOptions = { type?: string };

function snapshot(path: PathLike, options: BlobOptions = {}) {
  // Workerd's openAsBlob already returns a synchronous snapshot. Node
  // releases with only the promise API can snapshot the same bytes.
  if (globalThis.navigator?.userAgent === 'Cloudflare-Workers' && host.openAsBlob) {
    const result = host.openAsBlob(path, options) as Blob | Promise<Blob>;
    if (result instanceof globalThis.Blob) return withTextStream(result);
    void result.catch(() => {});
  }
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalid('options must be an object');
  if (options.type !== undefined && typeof options.type !== 'string')
    throw invalid('options.type must be a string');
  return new Blob([host.readFileSync(path)], options);
}

// Node validates and opens synchronously even though success yields a
// promise. Preserve a host throw before normalizing workerd's return value.
function asBlob(path: PathLike, options?: BlobOptions) {
  if (!host.openAsBlob) return Promise.resolve(snapshot(path, options));
  return Promise.resolve(host.openAsBlob(path, options)).then(withTextStream);
}

function supplement<T>(name: string, fallback: T) {
  return (host as unknown as Record<string, T>)[name] ?? fallback;
}

function selectBlob() {
  return hasTextStream(globalThis.Blob.prototype) && host.openAsBlob ? host.openAsBlob : asBlob;
}

export const Utf8Stream = /* @__PURE__ */ supplement('Utf8Stream', Writer);
export const mkstemp = /* @__PURE__ */ supplement('mkstemp', temporary);
export const mkstempSync = /* @__PURE__ */ supplement('mkstempSync', temporarySync);
export const openAsBlobSync = /* @__PURE__ */ supplement('openAsBlobSync', snapshot);
export const openAsBlob = /* @__PURE__ */ selectBlob();

function extend() {
  // Some host exports (notably promises and Utf8Stream) are getter-only.
  const additions = { promises, Utf8Stream, mkstemp, mkstempSync, openAsBlob, openAsBlobSync };
  return Object.create(Object.getPrototypeOf(host), {
    ...Object.getOwnPropertyDescriptors(host),
    ...Object.getOwnPropertyDescriptors(additions),
  });
}

export default /* @__PURE__ */ extend();
