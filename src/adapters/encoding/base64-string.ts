import { toBase64 as encode } from './base64.js';
import { fromUtf8 } from './utf8.js';

export { fromBase64 } from './base64.js';

export function toBase64(input: Uint8Array | string) {
  return encode(typeof input === 'string' ? fromUtf8(input) : input);
}
