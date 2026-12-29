import type crc from 'crc-32';
import castagnoli from 'crc-32/crc32c.js';

import { invalid, range } from './validation.js';

export function checksum(fn: typeof crc.buf, data: string | ArrayBufferView, value: number) {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data))
    throw invalid('Expected a string or ArrayBuffer view');
  const input =
    typeof data === 'string'
      ? new TextEncoder().encode(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return fn(input, range('value', value, 0, 0xffffffff)) >>> 0;
}

export function crc32c(data: string | ArrayBufferView, value = 0) {
  return checksum(castagnoli.buf, data, value);
}
