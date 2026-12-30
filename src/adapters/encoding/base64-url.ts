import base64url from '../base64url.cjs';

export const { fromBase64: escape, toBase64: unescape, encode } = base64url;

function check(input: string) {
  if (typeof input !== 'string') throw new TypeError('Expected a string');
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function isCanonical(input: string) {
  if (typeof input !== 'string' || /[^A-Za-z0-9_-]/.test(input)) return false;
  // A partial group leaves either four or two unused bits in the last
  // digit. Check them directly without allocating a decoded copy.
  const remainder = input.length % 4;
  if (remainder < 2) return remainder === 0;
  const last = alphabet.indexOf(input.charAt(input.length - 1));
  return last % (remainder === 2 ? 16 : 4) === 0;
}

export function decode(input: string, encoding?: BufferEncoding) {
  check(input);
  return base64url.decode(input, encoding || 'utf8');
}

export function decodeStrict(input: string, encoding?: BufferEncoding) {
  check(input);
  if (!isCanonical(input)) throw new SyntaxError('Expected canonical unpadded Base64url');
  return decode(input, encoding);
}

export function decodeBytes(input: string) {
  check(input);
  return new Uint8Array(base64url.toBuffer(input));
}

export default { escape, unescape, encode, decode, decodeStrict, decodeBytes, isCanonical };
