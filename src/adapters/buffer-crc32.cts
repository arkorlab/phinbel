import ieee = require('crc-32');

import Bytes = require('./buffer.cjs');

function signed(input: string | Buffer | number, previous?: number | Buffer) {
  if (typeof input === 'number') input = Bytes.alloc(input);
  if (typeof input === 'string') input = Bytes.from(input);
  if (!Bytes.isBuffer(input)) throw new Error('input must be buffer, number, or string');
  const seed = Bytes.isBuffer(previous) ? previous.readUInt32BE(0) : previous;
  return ieee.buf(input, seed);
}

function crc32(...args: Parameters<typeof signed>) {
  const result = Bytes.alloc(4);
  result.writeInt32BE(signed(...args), 0);
  return result;
}
crc32.signed = signed;
crc32.unsigned = (...args: Parameters<typeof signed>) => signed(...args) >>> 0;

export = crc32;
