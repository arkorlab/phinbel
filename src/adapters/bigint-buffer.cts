import bytes = require('./bigint-bytes.cjs');
import Bytes = require('./buffer.cjs');

// bigint-buffer and the Truffle fork use the magnitude words returned by
// Node-API, ignoring the sign bit. Both APIs return a Buffer of exactly width bytes.
function convert(value: bigint, width: number, little: boolean) {
  const out = Bytes.alloc(width);
  bytes.write(value < 0n ? -value : value, out, little);
  return out;
}

const { toBigIntLE, toBigIntBE } = bytes;
const toBufferLE = (value: bigint, width: number) => convert(value, width, true);
const toBufferBE = (value: bigint, width: number) => convert(value, width, false);

export = { toBigIntLE, toBigIntBE, toBufferLE, toBufferBE };
