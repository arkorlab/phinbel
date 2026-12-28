import Bytes = require('./buffer.cjs');
import fill = require('./random.cjs');

function random(length: number) {
  if (typeof length !== 'number') throw new TypeError('Expected a byte count');
  if (!Number.isFinite(length) || length < 0 || length > 0x7fffffff)
    throw new RangeError('Invalid byte count');
  const bytes = Bytes.alloc(Math.trunc(length));
  fill(bytes);
  return bytes;
}

export = { random };
