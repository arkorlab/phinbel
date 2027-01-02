import fromString from '../from-string.cjs';

export { toBase64 } from './base64.js';

// Before 3.32.0, the Node helper delegated decoding directly to Buffer.
// It accepts the URL alphabet and ignores missing padding and stray bytes.
export function fromBase64(input: string) {
  if (typeof input !== 'string') throw new TypeError('Expected a base64 string');
  const bytes = fromString(input, 'base64');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
