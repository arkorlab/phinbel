import Bytes = require('./buffer.cjs');
import fromString = require('./encoding/string.cjs');

function bufferFrom(
  value: ArrayBuffer | string | ArrayLike<number>,
  encodingOrOffset?: BufferEncoding | number,
  length?: number,
) {
  if (typeof value === 'number') throw new TypeError('"value" argument must not be a number');
  if (typeof value === 'string')
    return fromString(value, typeof encodingOrOffset === 'string' ? encodingOrOffset : 'utf8');
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    // Unlike the SDK helpers, buffer-from copies the selected bytes.
    const input = value as ArrayBuffer;
    const start = Number(encodingOrOffset) >>> 0;
    const remaining = input.byteLength - start;
    const count = length === undefined ? remaining : length >>> 0;
    if (remaining < 0 || count > remaining) throw new RangeError('Buffer range out of bounds');
    return Bytes.from(input.slice(start, start + count));
  }
  return Bytes.from(value as ArrayLike<number>);
}

export = bufferFrom;
