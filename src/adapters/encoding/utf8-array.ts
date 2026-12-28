import { fromUtf8 } from './utf8.js';

export { fromUtf8 };
export { toUtf8 } from './decoder.js';

export function toUint8Array(input: string | ArrayBufferView | ArrayBuffer) {
  if (typeof input === 'string') return fromUtf8(input);
  if (ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(input);
}
