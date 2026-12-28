import buffer = require('./bigint-buffer.cjs');

export = {
  LEToBigInt: buffer.toBigIntLE,
  BEToBigInt: buffer.toBigIntBE,
  ToLEBuffer: buffer.toBufferLE,
  ToBEBuffer: buffer.toBufferBE,
};
