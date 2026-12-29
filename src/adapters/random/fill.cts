import fill = require('../random.cjs');

type Target = ArrayBuffer | ArrayBufferView;
type Callback<T> = (error: null, target: T) => void;

function randomFillSync<T extends Target>(target: T, offset = 0, size?: number) {
  if (!(target instanceof ArrayBuffer) && !ArrayBuffer.isView(target))
    throw new TypeError('Expected an ArrayBuffer or view');
  // Node counts elements on typed arrays, bytes on ArrayBuffer and DataView.
  const width = 'BYTES_PER_ELEMENT' in target ? Number(target.BYTES_PER_ELEMENT) : 1;
  if (typeof offset !== 'number' || (size !== undefined && typeof size !== 'number'))
    throw new TypeError('Expected a numeric offset and size');
  offset *= width;
  if (!Number.isFinite(offset) || offset < 0 || offset > target.byteLength)
    throw new RangeError('Random fill offset is outside the buffer');
  // Node truncates the byte offset before calculating the remaining size.
  offset = Math.trunc(offset);
  const remaining = target.byteLength - offset;
  const count = size === undefined ? remaining : size * width;
  if (!Number.isFinite(count) || count < 0 || count > remaining)
    throw new RangeError('Random fill range is outside the buffer');
  const view = ArrayBuffer.isView(target);
  const buffer = view ? target.buffer : target;
  const start = (view ? target.byteOffset : 0) + offset;
  fill(new Uint8Array(buffer, start, count));
  return target;
}

function randomFill<T extends Target>(
  target: T,
  offset: number | Callback<T>,
  size?: number | Callback<T>,
  callback?: Callback<T>,
) {
  if (typeof offset === 'function') {
    callback = offset;
    offset = 0;
    size = undefined;
  } else if (typeof size === 'function') {
    callback = size;
    size = undefined;
  }
  if (typeof callback !== 'function') throw new TypeError('Expected a callback function');
  randomFillSync(target, offset, size);
  queueMicrotask(() => callback(null, target));
}

export = { randomFill, randomFillSync };
