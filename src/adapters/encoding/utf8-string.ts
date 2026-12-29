import { toUtf8 as decode } from './utf8-array.js';

export { fromUtf8, toUint8Array } from './utf8-array.js';

export function toUtf8(input: string | Uint8Array) {
  return typeof input === 'string' ? input : decode(input);
}
