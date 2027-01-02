import Bytes from '../buffer.cjs';
import decode from '../from-string.cjs';

// The SDK exposes a view, including when a caller supplies a nonzero offset.
export function fromArrayBuffer(
  input: ArrayBuffer,
  offset = 0,
  length = input.byteLength - offset,
) {
  if (
    !(input instanceof ArrayBuffer) &&
    Object.prototype.toString.call(input) !== '[object ArrayBuffer]'
  )
    throw new TypeError('The "input" argument must be ArrayBuffer.');
  return Bytes.from(input, offset, length);
}

export function fromString(input: string, encoding?: BufferEncoding) {
  if (typeof input !== 'string')
    throw new TypeError('The "input" argument must be of type string.');
  return decode(input, encoding);
}
