import shim from 'phinbel-buffer';

import { invalid } from '../validation.js';
import { builtin } from './builtin.js';

function bytes(input: ArrayBufferLike | NodeJS.TypedArray) {
  if (ArrayBuffer.isView(input) && !(input instanceof DataView))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (
    input instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)
  )
    return new Uint8Array(input);
  throw invalid('input must be an ArrayBuffer or TypedArray');
}

const kStringMaxLength = 0x1fffffe8;
export default builtin('node:buffer') ?? {
  ...shim,
  Buffer: globalThis.Buffer ?? shim.Buffer,
  atob: globalThis.atob,
  btoa: globalThis.btoa,
  Blob: globalThis.Blob,
  File: globalThis.File,
  kStringMaxLength,
  constants: {
    MAX_LENGTH: (shim as typeof shim & { kMaxLength: number }).kMaxLength,
    MAX_STRING_LENGTH: kStringMaxLength,
  },
  isAscii: (input: ArrayBufferLike | NodeJS.TypedArray) =>
    bytes(input).every((value) => value < 128),
  isUtf8(input: ArrayBufferLike | NodeJS.TypedArray) {
    const view = bytes(input);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(view);
      return true;
    } catch {
      return false;
    }
  },
};
