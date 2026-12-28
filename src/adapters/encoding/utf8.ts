const encoder = new TextEncoder();
// Buffer.toString('utf8') includes a leading U+FEFF in the result.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export function fromUtf8(input: string) {
  if (typeof input !== 'string') throw new TypeError('Expected a string');
  return encoder.encode(input);
}

export function toUtf8(input: Uint8Array) {
  if (!ArrayBuffer.isView(input)) throw new TypeError('Expected a byte array');
  return decoder.decode(input);
}
