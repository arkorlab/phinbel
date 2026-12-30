import * as current from './buffer-from.js';

// The preview through gamma builds used Error for invalid inputs.
export function fromArrayBuffer(
  input: ArrayBuffer,
  offset = 0,
  length = input.byteLength - offset,
) {
  if (
    !(input instanceof ArrayBuffer) &&
    Object.prototype.toString.call(input) !== '[object ArrayBuffer]'
  )
    throw new Error('argument passed to fromArrayBuffer was not an ArrayBuffer');
  return current.fromArrayBuffer(input, offset, length);
}

export function fromString(input: string, encoding?: BufferEncoding) {
  if (typeof input !== 'string') throw new Error('argument passed to fromString was not a string');
  return current.fromString(input, encoding);
}
