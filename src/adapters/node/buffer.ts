import host from 'node:buffer';

import { invalid, range } from '../validation.js';
import { Blob, File } from './blob.js';

export { Blob, File };

function latin1(input: string) {
  if (typeof input !== 'string') throw invalid('input must be a string');
  return !/[^\x00-\xff]/.test(input);
}

function copyBytesFrom(view: NodeJS.TypedArray, offset?: number, length?: number) {
  if (!ArrayBuffer.isView(view) || view instanceof DataView)
    throw invalid('view must be a TypedArray');
  if (!view.length) return host.Buffer.alloc(0);
  const start = offset === undefined ? 0 : range('offset', offset, 0, Number.MAX_SAFE_INTEGER);
  if (start >= view.length) return host.Buffer.alloc(0);
  const count = Math.min(
    view.length - start,
    length === undefined ? view.length : range('length', length, 0, Number.MAX_SAFE_INTEGER),
  );
  const size = view.BYTES_PER_ELEMENT;
  return host.Buffer.from(
    new Uint8Array(view.buffer, view.byteOffset + start * size, count * size),
  );
}

// Count UTF-16 code units without allocating the decoded string. A truncated
// sequence consumes its valid prefix only, leaving the first non-continuation
// byte for the next iteration. Reject overlongs, surrogates and > U+10FFFF.
function utf8Length(bytes: Uint8Array) {
  let units = 0;
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i++];
    units++;
    if (lead < 0xc2 || lead > 0xf4) continue;
    const min = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const max = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    if (!(bytes[i] >= min && bytes[i] <= max)) continue;
    i++;
    if (lead < 0xe0 || (bytes[i] & 0xc0) !== 0x80) continue;
    i++;
    if (lead < 0xf0 || (bytes[i] & 0xc0) !== 0x80) continue;
    i++;
    units++;
  }
  return units;
}

function stringLength(input: ArrayBufferLike | NodeJS.TypedArray, encoding = 'utf8') {
  if (
    !(input instanceof ArrayBuffer) &&
    !(typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer) &&
    !(ArrayBuffer.isView(input) && !(input instanceof DataView))
  ) {
    throw invalid('input must be an ArrayBuffer or TypedArray');
  }
  if (typeof encoding !== 'string') throw invalid('encoding must be a string');
  const size = input.byteLength;
  switch (encoding.toLowerCase()) {
    case 'utf8':
    case 'utf-8':
      if (size === 0) return 0;
      return utf8Length(
        ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, size)
          : new Uint8Array(input),
      );
    case 'hex':
      return size * 2;
    case 'base64':
      return 4 * Math.ceil(size / 3);
    case 'base64url':
      return Math.ceil((size * 4) / 3);
    case 'ucs2':
    case 'ucs-2':
    case 'utf16le':
    case 'utf-16le':
      return Math.floor(size / 2);
    case 'latin1':
    case 'binary':
    case 'ascii':
      return size;
    default:
      throw Object.assign(new TypeError('Unknown encoding: ' + encoding), {
        code: 'ERR_UNKNOWN_ENCODING',
      });
  }
}

// Forward construction and all existing methods, including non-enumerable
// properties. The Worker shares the host constructor with unrelated modules.
function withStatics() {
  const ctor = host.Buffer as typeof host.Buffer & { stringLength?: typeof stringLength };
  const extra = new Map<string | symbol, typeof stringLength | typeof copyBytesFrom>();
  if (!ctor.copyBytesFrom) extra.set('copyBytesFrom', copyBytesFrom);
  if (!ctor.stringLength) extra.set('stringLength', stringLength);
  if (!extra.size) return ctor;
  return new Proxy(ctor, {
    get: (target, key, receiver) => extra.get(key) ?? Reflect.get(target, key, receiver),
    has: (target, key) => extra.has(key) || Reflect.has(target, key),
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...extra.keys()])],
    getOwnPropertyDescriptor: (target, key) =>
      extra.has(key)
        ? { value: extra.get(key), configurable: true, enumerable: true }
        : Reflect.getOwnPropertyDescriptor(target, key),
  });
}

export const Buffer = /* @__PURE__ */ withStatics();
export const isLatin1 = (host as typeof host & { isLatin1?: typeof latin1 }).isLatin1 ?? latin1;

function extend() {
  if (
    Buffer === host.Buffer &&
    Blob === host.Blob &&
    Object.is(File, host.File) &&
    'isLatin1' in host
  )
    return host;
  const api = Object.create(Object.getPrototypeOf(host), Object.getOwnPropertyDescriptors(host));
  api.Buffer = Buffer;
  api.Blob = Blob;
  api.File = File;
  api.isLatin1 = isLatin1;
  return api;
}
export default /* @__PURE__ */ extend();
export const {
  atob,
  btoa,
  isAscii,
  isUtf8,
  SlowBuffer,
  transcode,
  kMaxLength,
  kStringMaxLength,
  constants,
  INSPECT_MAX_BYTES,
  resolveObjectURL,
} = host;
