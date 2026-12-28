import { fromByteArray, toByteArray } from 'base64-js';

export function toBase64(input: Uint8Array) {
  if (!ArrayBuffer.isView(input)) throw new TypeError('Expected a byte array');
  return fromByteArray(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
}

export function fromBase64(input: string) {
  if (typeof input !== 'string' || input.length % 4 !== 0) {
    throw new TypeError('Incorrect padding on base64 string.');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input)) throw new TypeError('Invalid base64 string.');
  return toByteArray(input);
}
