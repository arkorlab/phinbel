import { toByteArray } from 'base64-js';

export { toBase64 } from './base64.js';

// Before 3.32.0, the Node helper delegated decoding directly to Buffer.
// It accepts the URL alphabet and ignores missing padding and stray bytes.
export function fromBase64(input: string) {
  if (typeof input !== 'string') throw new TypeError('Expected a base64 string');
  let data = input.split('=', 1)[0].replace(/[^A-Za-z0-9+/_-]/g, '');
  if (data.length % 4 === 1) data = data.slice(0, -1);
  return toByteArray(data.padEnd(Math.ceil(data.length / 4) * 4, '='));
}
