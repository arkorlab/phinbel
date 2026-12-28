import codec = require('./codec.cjs');
import create = require('./generate.cjs');

const BufferClass = globalThis.Buffer ?? Array;
export = Object.assign(
  create(() => globalThis.Buffer?.alloc(16) ?? []),
  codec,
  { BufferClass },
);
