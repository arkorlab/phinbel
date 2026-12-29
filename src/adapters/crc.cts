import ieee = require('crc-32');
import castagnoli = require('crc-32/crc32c.js');

const encoder = new TextEncoder();

function checksum(implementation: typeof ieee) {
  return (input: string | Uint8Array, initialState?: number | null) => {
    const bytes = typeof input === 'string' ? encoder.encode(input) : input;
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a string or Uint8Array');
    if (initialState != null && typeof initialState !== 'number') {
      throw new TypeError('Expected a numeric initial state');
    }
    // crc-32 returns a signed integer. Both native APIs expose an unsigned
    // result that can be passed back as the seed for the next chunk.
    return implementation.buf(bytes, initialState ?? 0) >>> 0;
  };
}

const crc32 = checksum(ieee);
const crc32c = checksum(castagnoli);

export = { crc32, crc32c };
